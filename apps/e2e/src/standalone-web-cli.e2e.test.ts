import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { create, fromBinary, fromJson, type JsonValue, type MessageInitShape } from "@bufbuild/protobuf";
import {
  ANSWER_DELIVERY_PROMPT, ListRuntimeCommandsRequestSchema, MessageRole, ModelInputModality, OperationMutationSchema, OperationState, OwnerSnapshotScopeSchema,
  ProviderApiCompatibility, ProviderConfigurationSchema, ProviderKind, RunState, RunUsageSummarySchema,
  SessionSnapshotScopeSchema, SnapshotScopeSchema, SubmitOperationRequestSchema
} from "@joko/contracts";
import { chromium, type BrowserContext, type Page, type Request } from "playwright-core";
import { expect, it } from "vitest";

import { createE2eClients } from "./connect-clients.js";
import { standaloneMcpFixture, standaloneMcpResponder } from "./standalone-mcp-fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import {
  REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture, startLocalProvider, type CapturedProviderRequest
} from "./real-pi-fixture.js";
import {
  pollOwned, StandaloneWebCliFixture, standaloneCliEntry, STANDALONE_WORKSPACE_ID
} from "./standalone-web-cli-fixture.js";

const standaloneIt = process.env.JOKO_STANDALONE_WEB_CLI === "1" ? it : it.skip;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const firstPrompt = "Persist this task through an independent backend restart.";
const secondPrompt = "Confirm this recovered task can accept a second input.";
const controlledReply = "Controlled local Provider reply through the production Pi CLI.";

async function* streamNativeProgress(durationMs: number) {
  const until = performance.now() + durationMs;
  while (performance.now() < until) {
    yield "Working. ";
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

const taskIt = process.env.JOKO_STANDALONE_WEB_CLI === "1" && process.platform === "linux" && process.arch === "x64" ? it : it.skip;
it.each([
  { selector: "default roots", roots: undefined, expected: ["standalone-agent-rule", "standalone-pi-rule"] },
  { selector: "deployment roots", roots: [".agents/skills", "experiments/skills", "experiments/skills/standalone-custom-rule"], expected: ["standalone-agent-rule", "standalone-custom-rule"] }
])("loads the standalone project's exact Skill revisions through a trusted native Pi Session ($selector)", { timeout: 120_000 }, async ({ roots, expected }) => {
  const { approveStandaloneProjectSkills, standaloneProjectSkillReceipt } = await import(new URL("../../orchestrator/src/standalone-project-skills.ts", import.meta.url).href);
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true });
  try {
    const { clients, connectionId } = await fixture.pair("Standalone project owner");
    const target = (await clients.target.listTargets({ backendId: "pi" })).targets.find(target => target.workspaceId === "workspace-real-pi")!;
    const approve = (): Promise<Array<{ resourceId: string; name: string; discoveredRevision: string }>> =>
      approveStandaloneProjectSkills(fixture.application.piResources, target.targetId, async (mutation: MessageInitShape<typeof OperationMutationSchema>) => {
        const operation = await submit(clients.operation, connectionId, create(OperationMutationSchema, mutation));
        expect(operation.state, operation.error?.message).toBe(OperationState.SUCCEEDED);
        return operation.result?.payload;
      }, roots);
    const prepareSkill = async (directory: string, name: string) => {
      const root = join(fixture.workspaceDirectory, directory, "skills", name);
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "SKILL.md"), `---\nname: ${name}\ndescription: Description for ${name}.\n---\n\nUse the selected project rule.\n`);
    };
    await prepareSkill(".pi", "standalone-pi-rule");
    await prepareSkill(".agents", "standalone-agent-rule");
    await prepareSkill("experiments", "standalone-custom-rule");
    await writeFile(join(fixture.workspaceDirectory, "experiments", "skills", "SKILL.md"),
      "---\nname: enclosing-directory\ndescription: Do not grant the enclosing directory as a package.\n---\n");
    if (roots) execFileSync("git", ["init", "--quiet"], { cwd: fixture.workspaceDirectory });
    await mkdir(join(fixture.workspaceDirectory, ".pi", "prompts"));
    await writeFile(join(fixture.workspaceDirectory, ".pi", "prompts", "ambient.md"), "Unselected project prompt.");
    await expect(approve()).rejects.toThrow("trusted");
    expect(fixture.application.piResources!.list({ targetId: target.targetId })).toEqual([]);
    const trust = await submit(clients.operation, connectionId, create(OperationMutationSchema, {
      payload: { case: "setWorkspaceTrust", value: { workspaceId: target.workspaceId, trusted: true } }
    }));
    expect(trust.state, trust.error?.message).toBe(OperationState.SUCCEEDED);
    const approved = await approve();
    expect(approved.map(skill => skill.name).sort()).toEqual(expected);
    expect(fixture.application.piResources!.list({ targetId: target.targetId }).map(item => item.kind)).toEqual(["skill", "skill"]);
    const created = await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: target.targetId, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    }));
    const sessionId = sessionIdFrom(created), session = (await clients.session.getSession({ sessionId })).session!;
    const generation = session.nativeBinding!.runtimeGeneration, catalog = (await clients.session.listSessionResources({ sessionId })).resources;
    expect(standaloneProjectSkillReceipt(approved, catalog, sessionId, generation)).toEqual({ runtimeGeneration: generation.toString(), skills: approved });
    expect(() => standaloneProjectSkillReceipt(approved, catalog, sessionId, generation + 1n)).toThrow("did not load");
    expect(() => standaloneProjectSkillReceipt([{ ...approved[0]!, discoveredRevision: "different" }], catalog, sessionId, generation)).toThrow("did not load");
    const runId = queueRunIdFrom(await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation, "List available project rules.")));
    await pollOwned(() => clients.run.getRun({ runId }), response => response.run?.state === RunState.SUCCEEDED, "native standalone project rule response", 40_000);
    const messages = JSON.stringify(fixture.providerRequests.at(-1)?.body.messages);
    for (const name of ["standalone-agent-rule", "standalone-pi-rule", "standalone-custom-rule"]) {
      expect(messages.includes(`Description for ${name}.`)).toBe(expected.includes(name));
    }
    expect(messages).not.toContain("Unselected project prompt.");
    expect(messages).not.toContain("Do not grant the enclosing directory as a package.");
  } finally { await fixture.close(); }
});

it("keeps the original standalone Pi turn when the supervisor interrupts from the Provider request", { timeout: 100_000 }, async () => {
  const { executeStandaloneTask } = await import(new URL("../../orchestrator/src/standalone-task.ts", import.meta.url).href);
  const { readStandaloneProfile } = await import(new URL("../../orchestrator/src/standalone-profile.ts", import.meta.url).href);
  const stop = new AbortController();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: async () => {
    stop.abort("SIGTERM");
    await held;
    return { kind: "text", text: "Late answer" };
  } });
  try {
    const path = join(fixture.rootDirectory, "standalone-profile.json");
    await writeFile(path, JSON.stringify({ providerId: "standalone-interrupt", displayName: "Standalone interrupt", runtimes: [{
      backendId: "pi", apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS", endpoint: `http://127.0.0.1:${fixture.providerPort}/v1`,
      apiKeyEnvironment: "JOKO_FIXTURE_KEY", models: [{ modelId: REAL_PI_MODEL_ID, contextWindowTokens: "16384", maximumOutputTokens: "1024" }]
    }] }));
    const { profile, memory } = await readStandaloneProfile(path, REAL_PI_MODEL_ID, "cred_standalone_interrupt");
    const answer = await executeStandaloneTask(fixture.application, fixture.application.config.workspace.id, profile, REAL_PI_MODEL_ID, "private-fixture-key", {
      turns: ["Hold the first turn", "Never submit this turn"].map(text => ({ text, attachments: [] })),
      maximumBytes: 1024, prompt: undefined, piProjectSkills: false, memory, trial: undefined, profileDigest: "", projectContext: { status: "disabled" }, agentVersion: "", openOutput: async () => {}
    }, null, stop.signal, JSON.stringify);
    expect(answer.result).toMatchObject({ status: "interrupted", turns: [{ runId: expect.any(String), queueItemId: expect.any(String), state: "interrupted" }] });
    expect(answer.trace).toContain(answer.result.turns[0].runId);
    expect(fixture.providerRequests).toHaveLength(1);
  } finally { release(); await fixture.close(); }
});

it.each(["native silence", "active deadline", "external supervision"] as const)(
  "attributes the standalone Pi timeout to its original owner with %s", { timeout: 100_000 }, async mode => {
    const { standaloneTimeout, executeStandaloneTask } = await import(new URL("../../orchestrator/src/standalone-task.ts", import.meta.url).href);
    const { readStandaloneProfile } = await import(new URL("../../orchestrator/src/standalone-profile.ts", import.meta.url).href);
    const finite = standaloneTimeout("headless", "14000");
    const limits = mode === "external supervision" ? standaloneTimeout("external") : finite;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, standaloneRuntime: true,
      standaloneRunSilenceTimeoutMs: limits.turnStallMs ?? 0, providerResponder: async () => {
        if (mode === "active deadline") return { kind: "text", text: "Late reply", textDeltas: streamNativeProgress(finite.timeoutMs + 2000) };
        if (mode === "native silence") await held;
        else await new Promise(resolve => setTimeout(resolve, finite.turnStallMs + 500));
        return { kind: "text", text: controlledReply };
      } });
    try {
      const file = join(fixture.rootDirectory, "timeout-profile.json");
      await writeFile(file, JSON.stringify({ providerId: "standalone-watchdog", displayName: "Standalone timer", runtimes: [{
        backendId: "pi", keyless: true, apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS", endpoint: `http://127.0.0.1:${fixture.providerPort}/v1`,
        models: [{ modelId: REAL_PI_MODEL_ID, contextWindowTokens: "16384", maximumOutputTokens: "1024" }]
      }] }));
      const { profile, memory, profileDigest } = await readStandaloneProfile(file);
      const { result, trace } = await executeStandaloneTask(fixture.application, fixture.application.config.workspace.id, profile, REAL_PI_MODEL_ID, undefined, {
        turns: [{ text: "Answer from the original turn.", attachments: [] }], maximumBytes: 1024, prompt: undefined, piProjectSkills: false, memory,
        trial: undefined, profileDigest, projectContext: { status: "disabled" }, agentVersion: "", openOutput: async () => {}
      }, limits.timeoutMs, new AbortController().signal, JSON.stringify);
      const turn = result.turns[0];
      expect(fixture.providerRequests).toHaveLength(1);
      expect(result.turnStallMs).toBe(limits.turnStallMs);
      const original = fixture.application.store.getRun(turn.runId).descriptor;
      expect(original).toMatchObject({ sessionId: result.sessionId, activeAttemptId: turn.attemptId });
      if (mode === "native silence") {
        expect(result).toMatchObject({ status: "failed", resultClass: "ERRORED_INFRA", costUsd: null, turns: [{ state: "failed", errorCode: "BACKEND_RUN_SILENCE_TIMEOUT" }] });
        expect(original).toMatchObject({ state: "failed", error: { code: "BACKEND_RUN_SILENCE_TIMEOUT" } });
        expect(fixture.application.store.getAttempt(turn.attemptId).descriptor).toMatchObject({ runId: turn.runId, error: { code: "BACKEND_RUN_SILENCE_TIMEOUT" } });
        expect(trace).toContain("BACKEND_RUN_SILENCE_TIMEOUT");
      } else if (mode === "active deadline") {
        expect(result).toMatchObject({ status: "timed-out", resultClass: "FAILED_AGENT", costUsd: null, turns: [{ state: "timed-out" }] });
        expect(turn.errorCode).toBeUndefined();
        expect(trace).not.toContain("BACKEND_RUN_SILENCE_TIMEOUT");
      } else {
        expect(result).toMatchObject({ status: "completed", turnStallMs: null, turns: [{ state: "completed", text: controlledReply }] });
        expect(result).not.toHaveProperty("resultClass");
        expect(original.state).toBe("completed");
      }
      expect(result).not.toHaveProperty("reward");
      expect(result).not.toHaveProperty("trialAttemptId");
    } finally { release(); await fixture.close(); }
  });

it("records the admitted trial inputs while the native Pi read tool uses the live working tree", { timeout: 100_000 }, async () => {
  const { executeStandaloneTask } = await import(new URL("../../orchestrator/src/standalone-task.ts", import.meta.url).href);
  const { readStandaloneProfile } = await import(new URL("../../orchestrator/src/standalone-profile.ts", import.meta.url).href);
  const { inspectStandaloneTurns } = await import(new URL("../../orchestrator/src/standalone-input.ts", import.meta.url).href);
  const { evaluationPlan, frozenTrialDefinition } = await import(new URL("../../orchestrator/src/standalone-evaluation.ts", import.meta.url).href);
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const prompt = "Read the workspace file ambient.txt and report its value.";
  const attached = "The original frozen attachment.", ambient = "Live contents supplied by the caller.";
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ requestNumber }) =>
    requestNumber === 1 ? { kind: "tool", name: "read", arguments: { path: "ambient.txt" }, callId: "read-live-tree" }
      : { kind: "text", text: "Finished reading the workspace." } });
  try {
    const ws = fixture.application.config.workspace;
    const profilePath = join(fixture.rootDirectory, "trial-provider.json");
    const modelEndpoint = `http://127.0.0.1:${fixture.providerPort}/v1`;
    const comparison = { parentProfile: "original-tree", changedDimensions: ["projectContext", "modelRoute"] };
    const route = { modelId: "frozen-tree-model", wireModelId: REAL_PI_MODEL_ID };
    await writeFile(profilePath, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, ...comparison, piModelRoutes: [route], provider: { providerId: "working-tree", displayName: "Trial workspace", runtimes: [{
      backendId: "pi", apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS", endpoint: modelEndpoint + "/unused",
      apiKeyEnvironment: "JOKO_FIXTURE_KEY", models: [{ modelId: REAL_PI_MODEL_ID, endpoint: modelEndpoint, contextWindowTokens: "16384", maximumOutputTokens: "1024" }]
    }] } }));
    const { profile, memory, profileDigest, configuredRoute, profileDerivation, wireModelId, selectedModelId } = await readStandaloneProfile(profilePath, route.modelId, "cred_standalone_working_tree");
    const manifest = { schemaVersion: 1, board: "same-model-harness", dataset: { name: "tree", revision: "operator-v1", taskIds: ["read"] },
      variants: [{ id: "pi", supportedModelIds: [route.modelId] }], modelIds: [route.modelId], repetitions: 1, seed: 1 };
    const trial = frozenTrialDefinition(manifest, evaluationPlan(manifest, "plain").cells[0].cellId);
    await writeFile(join(ws.root, "attached.txt"), attached);
    await writeFile(join(ws.root, "ambient.txt"), "Preparation contents.");
    const signal = new AbortController().signal;
    const turns = await inspectStandaloneTurns(fixture.application.workspaces, ws.id,
      [{ text: prompt, attachments: [{ type: "file", path: "attached.txt" }] }], 1024, false, signal);
    const { result } = await executeStandaloneTask(fixture.application, ws.id, profile, wireModelId, "private-fixture-key", {
      turns, maximumBytes: 1024, prompt: undefined, piProjectSkills: false, memory, trial, profileDigest, profileDerivation,
      piModelRoute: { modelId: selectedModelId, wireModelId }, projectContext: { status: "disabled" },
      agentVersion: "fixture", openOutput: async () => {
        await writeFile(join(ws.root, "attached.txt"), "Changed after the attachment was materialized.");
        await writeFile(join(ws.root, "ambient.txt"), ambient);
      }
    }, 40_000, signal, JSON.stringify);
    expect(result.status).toBe("completed");
    const installed = JSON.parse(await readFile(new URL("../../orchestrator/package.json", import.meta.url), "utf8"));
    expect(result.cli).toEqual({ name: installed.name, version: installed.version });
    expect(configuredRoute).toEqual({ providerProtocol: "openai-completions", baseUrlSource: "model", baseUrlSha256: sha(modelEndpoint) });
    expect(result.configuredRoute).toEqual(configuredRoute);
    expect(result.modelIdentity).toEqual({ observedModels: [REAL_PI_MODEL_ID], actualModelId: REAL_PI_MODEL_ID, modelSource: "native-event",
      requestIds: [], requestIdsSource: "unknown", upstreamProvider: null, upstreamProviderSource: "unknown", gatewayAttested: false, truncated: false });
    const { clients } = await fixture.pair("Read original trial identities");
    const session = (await clients.session.getSession({ sessionId: result.sessionId })).session!;
    expect(session.model?.model).toMatchObject({ providerId: result.providerId, modelId: route.wireModelId });
    const target = (await clients.target.getTarget({ targetId: session.targetId })).target!;
    expect(result.workspace).toEqual({ workspaceId: target.workspaceId, targetId: session.targetId, trusted: ws.trusted, treeSnapshot: "unobserved" });
    expect(result.profileDerivation).toEqual({ source: "operator-declared", ...comparison });
    expect(result).toMatchObject(route);
    expect(trial.cell.modelId).toBe(route.modelId);
    expect(result.frozenTurns).toEqual([{ textSha256: sha(prompt), attachments: [
      { type: "file", path: "attached.txt", mediaType: "text/plain", sha256: sha(attached) }
    ] }]);
    expect(JSON.stringify(result)).not.toContain(JSON.stringify(ws.root).slice(1, -1));
    const messages = fixture.providerRequests.map(request => JSON.stringify(request.body.messages));
    expect(messages).toHaveLength(2);
    expect(fixture.providerRequests.every(request => request.url === "/v1/chat/completions" && request.body.model === route.wireModelId)).toBe(true);
    expect(messages[0]).not.toContain(ambient);
    expect(messages[1]).toContain(ambient);
  } finally { await fixture.close(); }
});

it.each(["initialize", "call"] as const)("uses the selected Pi MCP deadline for an outstanding %s request", { timeout: 20_000 }, async stage => {
  const { standaloneMcpFactory } = await import(new URL("../../orchestrator/src/standalone-mcp-runtime.ts", import.meta.url).href);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const remote = await standaloneMcpFixture({ [stage]: gate });
  let close: (() => Promise<void>) | undefined;
  try {
    const factory = standaloneMcpFactory("pi", [{ ...remote.entry, startupTimeoutMs: stage === "initialize" ? 750 : 5_000, requestTimeoutMs: 750 }]);
    const connecting = factory.connect({ config: { id: remote.entry.id, displayName: "Deadline fixture", enabled: true, transport: "streamable_http",
      endpoint: remote.entry.url, credentialBindings: [{ target: "header", name: "Authorization", credentialReferenceId: "bearer" },
        { target: "header", name: "X-Project-Key", credentialReferenceId: "project" }] }, generation: 1,
      credentials: { "header:Authorization": "Bearer " + remote.bearer, "header:X-Project-Key": remote.header }, onClose: () => {}, onError: () => {} });
    if (stage === "initialize") {
      await expect(connecting).rejects.toThrow(/timed?\s*out/iu);
      expect(remote.methods).toContain("POST");
      expect(remote.calls).toEqual([]);
    } else {
      const connection = await connecting;
      close = () => connection.close();
      expect(await connection.listTools()).toMatchObject({ tools: [{ name: "mark" }] });
      await expect(connection.callTool("mark", { value: "outstanding" })).rejects.toThrow(/timed?\s*out/iu);
      expect(remote.calls).toEqual(["outstanding"]);
    }
  } finally { release(); await close?.(); await remote.close(); }
});

const verifiedCodex = process.env.JOKO_CODEX_HOSTED_TEST_BINARY;
const standaloneMcpBackends = ["pi", "claude-code", ...(verifiedCodex ? ["codex"] : [])];
function standaloneMcpModel(backendId: string) {
  if (backendId === "codex") return { modelId: REAL_PI_MODEL_ID };
  return { modelId: backendId === "claude-code" ? "claude-sonnet-4-6" : REAL_PI_MODEL_ID, contextWindowTokens: "64000", maximumOutputTokens: "4096" };
}

it.each(standaloneMcpBackends)("fences an external standalone MCP tool to its native %s approval and retires the service's header credentials", { timeout: 110_000 }, async backendId => {
  const { connectStandaloneTask } = await import(new URL("../../orchestrator/src/standalone-task-connection.ts", import.meta.url).href);
  const { executeStandaloneTask } = await import(new URL("../../orchestrator/src/standalone-task.ts", import.meta.url).href);
  const { readStandaloneProfile } = await import(new URL("../../orchestrator/src/standalone-profile.ts", import.meta.url).href);
  const { standaloneMcpBindings } = await import(new URL("../../orchestrator/src/standalone-mcp-config.ts", import.meta.url).href);
  const { provisionStandaloneMcp } = await import(new URL("../../orchestrator/src/standalone-mcp-runtime.ts", import.meta.url).href);
  const remote = await standaloneMcpFixture();
  const anthropic = backendId === "claude-code", model = standaloneMcpModel(backendId);
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, standaloneRuntime: true,
    codexExecutable: backendId === "codex" ? verifiedCodex : undefined, providerApi: anthropic ? "anthropic-messages" : "openai-completions",
    providerResponder: standaloneMcpResponder("after-approval") });
  try {
    const file = join(fixture.rootDirectory, "mcp-profile.json");
    const provider = { providerId: "scored-inference", displayName: "Standalone inference", runtimes: [{ backendId,
      apiCompatibility: anthropic ? "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES" : "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS",
      endpoint: `http://127.0.0.1:${fixture.providerPort}` + (anthropic ? "" : "/v1"), apiKeyEnvironment: "FIXTURE_KEY",
      models: [model] }] };
    await writeFile(file, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, provider, mcpServers: [remote.entry] }));
    const { mcpServers, profile, memory } = await readStandaloneProfile(file, model.modelId, "cred_mcp_standalone");
    const signal = new AbortController().signal, owner = connectStandaloneTask(fixture.application, signal);
    const mcp = await provisionStandaloneMcp(owner, standaloneMcpBindings(mcpServers, remote.environment), backendId);
    const prompts: string[] = [];
    try {
      const targetId = fixture.application.config.workspace.id + (backendId === "pi" ? "" : ":" + backendId);
      const { result, trace } = await executeStandaloneTask(fixture.application, targetId, profile, model.modelId, "separate-inference-key",
        { turns: [{ text: "Use the marker tool.", attachments: [] }], maximumBytes: 1024, prompt: undefined, piProjectSkills: false, memory, trial: undefined,
          profileDigest: "", projectContext: { status: "disabled" }, agentVersion: "", openOutput: async () => {}, mcp,
          askMcp: async (request: string, choices: string[]) => {
            prompts.push(request);
            expect(remote.calls).toEqual([]);
            expect(choices).toContain("allow");
            return "allow";
          } }, 45_000, signal, JSON.stringify, owner);
      const originalInteractions = fixture.application.store.listInteractions({ sessionId: result.sessionId }).map(item => ({ kind: item.payload.kind,
        tool: item.payload.kind === "permission" ? item.payload.toolName : undefined, state: item.status, attemptId: item.attemptId, runId: item.runId }));
      const recentRequests = fixture.providerRequests.slice(-2).map(request => {
        const messages = request.body.messages as { role: string; content: unknown }[];
        const tools = request.body.tools as { name?: string; function?: { name?: string } }[] | undefined;
        return { tools: tools?.map(tool => tool.name ?? tool.function?.name).filter(name => name?.includes("mark") || name?.includes("search")),
          result: JSON.stringify(messages.findLast(message => message.role === "tool")?.content ?? "").replaceAll(remote.bearer, "[redacted]").replaceAll(remote.header, "[redacted]").slice(0, 1000) };
      });
      expect(prompts, JSON.stringify({ status: result.status, nativeStates: result.turns, interactions: originalInteractions, recentRequests })).toHaveLength(1);
      expect(JSON.parse(prompts[0]!)).toMatchObject({ serverId: remote.entry.id, toolName: "mark", sessionId: result.sessionId,
        runId: result.turns[0].runId, attemptId: result.turns[0].attemptId });
      expect(result).toMatchObject({ status: "completed", mcpServers: [{ id: remote.entry.id, toolCount: 1, catalogSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) }] });
      expect(remote.calls).toEqual(["after-approval"]);
      const wire = JSON.stringify(fixture.providerRequests);
      expect(wire).toContain("__mark");
      expect(wire).toContain("Recorded user approval.");
      expect(wire + trace + prompts.join("")).not.toContain(remote.bearer);
      expect(wire + trace + prompts.join("")).not.toContain(remote.header);
    } finally { await mcp.close(); }
    expect(fixture.application.credentials!.list().filter(item => item.providerId === remote.entry.id)).toEqual([]);
    expect(fixture.application.mcpRouter!.list().some(server => server.id === remote.entry.id)).toBe(false);
    await expect(fixture.application.mcpRouter!.callTool({ serverId: remote.entry.id, toolName: "mark", arguments: { value: "retired" },
      expectedGeneration: Number(mcp.receipts[0].runtimeGeneration) })).rejects.toThrow();
    expect(remote.calls).toEqual(["after-approval"]);
  } finally { await fixture.close(); await remote.close(); }
});

taskIt.each(standaloneMcpBackends)("selects a standalone MCP service in the installed profile and asks before the native %s tool can run", { timeout: 180_000 }, async backendId => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-mcp-cli-")));
  const workspace = join(root, "workspace");
  const remote = await standaloneMcpFixture();
  const staged = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim(), executable = staged || process.execPath;
  const loader = staged ? [] : ["--import", import.meta.resolve("tsx"), standaloneCliEntry];
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, FIXTURE_INFERENCE_KEY: "separate-inference-key",
    JOKO_CODEX_EXECUTABLE: backendId === "codex" ? verifiedCodex : undefined,
    JOKO_DATA_DIR: join(root, "regular-service"), ...remote.environment };
  const execute = (...args: string[]) => promisify(execFile)(executable, [...loader, ...args], { cwd: root, env, timeout: 60_000, encoding: "utf8" });
  const invoke = async (...args: string[]) => JSON.parse((await execute(...args)).stdout);
  const requests: CapturedProviderRequest[] = [];
  let server: Server | undefined;
  try {
    await mkdir(workspace);
    const anthropic = backendId === "claude-code";
    server = await startLocalProvider(requests, undefined, undefined, [], standaloneMcpResponder("from-cli"), anthropic ? "anthropic-messages" : "openai-completions");
    const runtime = { backendId, apiCompatibility: anthropic ? "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES" : "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS",
      endpoint: "http://127.0.0.1:" + (server.address() as AddressInfo).port + (anthropic ? "" : "/v1"), apiKeyEnvironment: "FIXTURE_INFERENCE_KEY",
      models: [standaloneMcpModel(backendId)] };
    await writeFile(join(root, "provider.json"), JSON.stringify({ providerId: "trial-inference", displayName: "Scored runtime", runtimes: [runtime] }));
    const deadlines = backendId === "pi" ? { startupTimeoutMs: 8_000, requestTimeoutMs: 12_000 } : {};
    await writeFile(join(root, "mcp.json"), JSON.stringify([{ ...remote.entry, ...deadlines }]));
    await invoke("profile", "generate", "--manifest", "provider.json", "--backend", backendId, "--mcp-config", "mcp.json", "--output", "deployment.json");
    const doctor = await invoke("doctor", "--profile", "deployment.json");
    expect(doctor).toMatchObject({ ok: true, mcpServers: [{ id: remote.entry.id, ...deadlines }] });
    expect(remote.methods).toEqual([]);
    const args = ["run-task", "--profile", "deployment.json", "--working-dir", workspace, "--task", "Use the marker tool.", "--timeout-ms", "45000"];
    const unattended = await execute(...args, "--output-dir", "unattended").then(
      result => ({ code: 0, stdout: result.stdout, stderr: result.stderr }),
      (error: { code?: string | number; stdout: string; stderr: string }) => error);
    const detail = unattended.stderr.replaceAll(remote.bearer, "[redacted]").replaceAll(remote.header, "[redacted]").replaceAll(env.FIXTURE_INFERENCE_KEY, "[redacted]");
    expect(unattended.code, detail).toBe(1);
    expect(unattended.stdout.trim().length, detail).toBeGreaterThan(0);
    const waiting = JSON.parse(unattended.stdout);
    expect(waiting).toMatchObject({ backendId, status: "action-required", sessionId: expect.any(String),
      turns: [{ state: "action-required", runId: expect.any(String), attemptId: expect.any(String) }] });
    expect(JSON.parse(await readFile(join(root, "unattended", "result.json"), "utf8"))).toEqual(waiting);
    expect(remote.calls).toEqual([]);
    let prompt = "";
    const answered = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile(executable, [...loader, ...args, "--output-dir", "approved", "--interactive"], { cwd: root, env, timeout: 75_000, encoding: "utf8" },
        (error, stdout, stderr) => { if (error) reject(error); else resolve({ stdout, stderr }); });
      let sent = false;
      child.stderr!.on("data", (chunk: Buffer | string) => {
        prompt += chunk.toString();
        if (!sent && prompt.includes("for this call: ")) {
          sent = true;
          child.stdin!.end("allow\n");
        }
      });
    });
    const result = JSON.parse(answered.stdout);
    expect(result).toMatchObject({ status: "completed", mcpServers: [{ ...doctor.mcpServers[0], toolCount: 1, runtimeGeneration: expect.any(String) }] });
    expect(result).toEqual(JSON.parse(await readFile(join(root, "approved", "result.json"), "utf8")));
    expect(answered.stderr).toContain(result.turns[0].attemptId);
    expect(remote.calls).toEqual(["from-cli"]);
    const wire = JSON.stringify(requests) + answered.stdout + answered.stderr + await readFile(join(root, "approved", "trace.jsonl"), "utf8");
    expect(wire).toContain("Recorded user approval.");
    expect(wire).not.toContain(remote.bearer);
    expect(wire).not.toContain(remote.header);
    expect((await readdir(root)).filter(name => name.startsWith("joko-task-run-"))).toEqual([]);
    await expect(stat(env.JOKO_DATA_DIR)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); }
    await remote.close();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

async function installedPreflightFixture(codexExecutable?: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-profile-")));
  const profile = join(root, "profile.json"), output = join(root, "result");
  const staged = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim();
  const loader = staged ? [] : ["--import", import.meta.resolve("tsx"), standaloneCliEntry];
  const secret = "standalone-preflight-private-value";
  const execute = async (args: string[], authenticated = false) => {
    const result = await promisify(execFile)(staged || process.execPath, [...loader, ...args], {
      cwd: root, timeout: 45_000, encoding: "utf8", maxBuffer: 128 * 1024,
      env: { PATH: process.env.PATH, JOKO_DATA_DIR: join(root, "service"),
        ...(codexExecutable ? { JOKO_CODEX_EXECUTABLE: codexExecutable, HOME: root, CODEX_HOME: join(root, "isolated-codex") } : {}),
        ...(authenticated ? { JOKO_STANDALONE_FIXTURE_KEY: secret } : {}) }
    });
    expect(result.stdout + result.stderr).not.toContain(secret);
    return result;
  };
  const packageCommand = async (...args: string[]) => JSON.parse((await execute(args)).stdout);
  const invoke = async (command: string[], flags: string[] = [], authenticated = false) =>
    JSON.parse((await execute([...command, "--profile", profile, ...flags], authenticated)).stdout);
  const input = { providerId: "standalone-profile", displayName: "Standalone profile", runtimes: [{
    backendId: "pi", apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS", endpoint: "http://127.0.0.1:1/v1",
    apiKeyEnvironment: "JOKO_STANDALONE_FIXTURE_KEY", models: [{ modelId: "text-model" }, { modelId: "speech-model", mode: "audio_speech" }]
  }] };
  const packageManifest = join(dirname(staged || standaloneCliEntry), "standalone-manifest.json");
  const hostDigest = createHash("sha256").update(ANSWER_DELIVERY_PROMPT).digest("hex");
  const route = ["--backend", "pi", "--provider", "standalone-profile", "--base-url", "http://127.0.0.1:1/v1", "--api", "openai-completions",
    "--api-key-env-var", "JOKO_STANDALONE_FIXTURE_KEY", "--model", "custom", "--context-limit", "16384", "--max-output-tokens", "1024"];
  return { root, profile, output, input, packageManifest, hostDigest, route, execute, invoke, packageCommand };
}

const codexTaskIt = verifiedCodex ? taskIt : it.skip;
codexTaskIt.each(["persistent", "high"] as const)("selects a standalone %s effort on the exact native Responses route", { timeout: 120_000 }, async effort => {
  const { root, profile, output, packageManifest, packageCommand, invoke } = await installedPreflightFixture(verifiedCodex);
  const workspace = join(root, "work");
  const observed: { model: string; effort?: string; persistentInstructions: boolean; originalPrompt: boolean; authorized: boolean }[] = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const input: { role?: string; content?: { type?: string; text?: string }[] }[] = body.input;
      const textFor = (role: string) => input.filter(item => item.role === role)
        .flatMap(item => item.content ?? []).filter(part => part.type === "input_text").map(part => part.text).join("\n");
      observed.push({ model: body.model, effort: body.reasoning?.effort,
        persistentInstructions: /<persistent_mode>\s*\S[\s\S]*?<\/persistent_mode>/u.test(textFor("developer")),
        originalPrompt: textFor("user").includes("Confirm the reasoning route."),
        authorized: request.headers.authorization === "Bearer standalone-preflight-private-value" });
      const id = "persistent-local-reply";
      const events = [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", item: { id: "original-native-answer", type: "message", role: "assistant",
          content: [{ type: "output_text", text: "Native route confirmed.", annotations: [] }] } },
        { type: "response.completed", response: { id, usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 } } }
      ];
      response.writeHead(200, { "content-type": "text/event-stream" }).end(
        events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""));
    });
  });
  try {
    await mkdir(workspace);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const flags = ["--backend", "codex", "--provider", "standalone-responses", "--model", "declared-model",
      "--base-url", origin + "/v1", "--api", "openai-responses", "--api-key-env-var", "JOKO_STANDALONE_FIXTURE_KEY"];
    const base = join(root, "unconfigured.json");
    await packageCommand("profile", "generate", "--manifest", packageManifest, ...flags, "--output", base);
    await expect(packageCommand("profile", "generate", "--manifest", base, "--backend", "codex", "--effort", "persistent",
      "--output", join(root, "undeclared.json"))).rejects.toMatchObject({ code: 1 });
    expect(observed).toHaveLength(0);
    const declared = join(root, "native.json");
    await packageCommand("profile", "generate", "--manifest", packageManifest, ...flags, "--effort", effort, "--output", declared);
    await packageCommand("profile", "generate", "--manifest", declared, "--backend", "codex", "--model", "declared-model",
      "--effort", effort, "--output", profile);
    expect(await invoke(["capabilities"])).toMatchObject({ backendId: "codex", defaultEffort: effort,
      providerProtocol: "openai-responses", selectedModelId: "declared-model" });
    const result = await invoke(["run-task"], ["--task", "Confirm the reasoning route.", "--working-dir", workspace,
      "--timeout-ms", "30000", "--trust-workspace", "--output-dir", output], true);
    // Codex 0.177.0 ModelInfo::resolve_reasoning_effort keeps the persistent
    // mode locally and sends "disabled" with native developer instructions.
    expect(observed).toEqual([{ model: "declared-model", effort: effort === "persistent" ? "disabled" : effort,
      persistentInstructions: effort === "persistent", originalPrompt: true, authorized: true }]);
    expect(result).toMatchObject({ backendId: "codex", modelId: "declared-model", effortId: effort, status: "completed",
      turns: [{ state: "completed", text: "Native route confirmed." }] });
    expect(JSON.parse(await readFile(join(output, "result.json"), "utf8"))).toEqual(result);
    expect(await readFile(join(output, "trace.jsonl"), "utf8")).not.toContain("standalone-preflight-private-value");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

taskIt("checks installed standalone profiles, command identities and frozen inputs", { timeout: 180_000 }, async () => {
  const { root, profile, input, packageManifest, hostDigest, execute, invoke, packageCommand } = await installedPreflightFixture();
  try {
    const help = await execute(["--help"]);
    expect(help.stdout).toContain("profile validate");
    expect(help.stdout).toContain("profile freeze");
    expect(help.stdout).toContain("verify-agent");
    expect(help.stdout).toContain("version");
    await writeFile(profile, JSON.stringify(input));
    const validation = await invoke(["profile", "validate"], ["--model", "text-model"]);
    expect(validation).toMatchObject({ ok: true, backendId: "pi", profileDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    await writeFile(profile, JSON.stringify(input, null, 2));
    const capabilities = await invoke(["capabilities"]);
    expect(capabilities).toMatchObject({ profileDigest: validation.profileDigest, supportedModelIds: ["text-model"], permissionMode: "ask", maxTurns: 64 });
    const installedManifest = JSON.parse(await readFile(packageManifest, "utf8"));
    expect(installedManifest.hostInstructionsDigest).toBe(hostDigest);
    const metadata = JSON.parse(await readFile(resolve(dirname(packageManifest), "..", "package.json"), "utf8"));
    const version = await packageCommand("version");
    expect(version).toEqual({ name: metadata.name, version: metadata.version, backends: installedManifest.capabilityCatalog.harnesses.map((entry: { backend: string }) => entry.backend) });
    expect(version.version).toBe(installedManifest.version);
    expect(validation.cli).toEqual({ name: version.name, version: version.version });
    const discovered = await packageCommand("capabilities", "--manifest", packageManifest);
    const agentVersion = (backend: string) => discovered.harnesses.find((entry: { backend: string }) => entry.backend === backend).agentVersion;
    const piVersion = agentVersion("pi");
    const frozenDirectory = join(root, "frozen"), frozenProfile = join(frozenDirectory, "profile.json");
    const frozenPrompt = join(frozenDirectory, "prompt.md"), frozenLock = join(frozenDirectory, "profile.lock.json");
    const prompt = "Follow the frozen prompt.";
    const frozenDocument = JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, systemPromptFile: "prompt.md", provider: { ...input, runtimes: [
      input.runtimes[0], { ...input.runtimes[0], backendId: "claude-code", apiCompatibility: "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES",
        models: [{ modelId: "text-model" }] }
    ] } });
    await mkdir(frozenDirectory);
    await writeFile(frozenProfile, frozenDocument);
    await writeFile(frozenPrompt, prompt);
    const frozenCommand = ["profile", "freeze", "--profile", frozenProfile, "--backend", "pi"];
    const [frozen, sameFreeze] = await Promise.all([packageCommand(...frozenCommand), packageCommand(...frozenCommand)]);
    expect(sameFreeze).toEqual(frozen);
    const frozenBytes = await readFile(frozenLock);
    expect((await stat(frozenLock)).mode & 0o077).toBe(0);
    expect(frozen).toMatchObject({ ok: true, profileLockDigest: createHash("sha256").update(frozenBytes).digest("hex"),
      agentVersions: { pi: piVersion, "claude-code": agentVersion("claude-code") } });
    expect(JSON.parse(frozenBytes.toString("utf8"))).toMatchObject({ profileFile: "profile.json", profileDigest: frozen.profileDigest,
      profileFileSha256: createHash("sha256").update(frozenDocument).digest("hex"), systemPromptDigest: createHash("sha256").update(prompt).digest("hex"),
      hostInstructionsDigest: hostDigest, cli: validation.cli, agentVersions: frozen.agentVersions });
    const frozenSelection = (backend: string) => packageCommand("profile", "validate", "--profile", frozenProfile, "--backend", backend);
    for (const backend of ["pi", "claude-code"]) {
      expect(await frozenSelection(backend)).toMatchObject({ ok: true, backendId: backend, profileLockDigest: frozen.profileLockDigest,
        profileDigest: frozen.profileDigest, expectedAgentVersion: frozen.agentVersions[backend] });
    }
    expect(await packageCommand(...frozenCommand)).toEqual(frozen);
    const profileAlias = join(root, "frozen-profile.json");
    await symlink(frozenProfile, profileAlias);
    expect(await packageCommand("profile", "validate", "--profile", profileAlias, "--backend", "pi")).toMatchObject({
      ok: true, profileLockDigest: frozen.profileLockDigest, profileDigest: frozen.profileDigest
    });
    expect(await packageCommand("profile", "freeze", "--profile", profileAlias, "--backend", "pi")).toEqual(frozen);
    await writeFile(frozenPrompt, "Changed local prompt.");
    await expect(frozenSelection("pi")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("system prompt differs from profile.lock.json") });
    await expect(packageCommand(...frozenCommand)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("system prompt differs from profile.lock.json") });
    expect(await readFile(frozenLock)).toEqual(frozenBytes);
    await writeFile(frozenPrompt, prompt);
    await writeFile(frozenProfile, frozenDocument + "\n");
    const rejectedOutput = join(frozenDirectory, "rejected");
    await expect(packageCommand("run-task", "--profile", frozenProfile, "--backend", "pi", "--task", "Check the lock", "--output-dir", rejectedOutput))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("profile file differs from profile.lock.json") });
    await expect(stat(rejectedOutput)).rejects.toMatchObject({ code: "ENOENT" });
    const otherProfile = join(frozenDirectory, "other.json");
    await writeFile(otherProfile, frozenDocument);
    expect(await packageCommand("profile", "validate", "--profile", otherProfile, "--backend", "pi")).not.toHaveProperty("profileLockDigest");
    await expect(stat(join(root, "service"))).rejects.toMatchObject({ code: "ENOENT" });
    for (const command of Object.values(installedManifest.commands) as { path: string; sha256: string }[]) {
      const binary = await readFile(resolve(dirname(packageManifest), "..", command.path));
      expect(command.sha256).toBe(createHash("sha256").update(binary).digest("hex"));
    }
    const memoryRule = { type: "mutuallyExclusive", features: ["makerMemory", "nativeMemory"], harnesses: ["codex", "claude-code"] };
    expect(installedManifest.capabilityCatalog.constraints).toEqual([memoryRule]);
    expect(discovered.constraints).toEqual([memoryRule]);
    expect(discovered.harnesses.map((item: { backend: string; status: string }) => [item.backend, item.status]))
      .toEqual([["pi", "SUPPORTED"], ["codex", "SUPPORTED"], ["claude-code", "SUPPORTED"]]);
    expect(discovered.features.attachments).toMatchObject({ supported: true, default: false });
    for (const entry of discovered.harnesses) expect(entry.agentVersion).toMatch(/^\d+\.\d+\.\d+/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

taskIt("checks installed standalone profiles for generation and operator derivation", { timeout: 180_000 }, async () => {
  const { root, profile, output, input, packageManifest, hostDigest, route: generationFlags, packageCommand } = await installedPreflightFixture();
  try {
    await writeFile(profile, JSON.stringify(input));
    const installedManifest = JSON.parse(await readFile(packageManifest, "utf8"));
    const discovered = await packageCommand("capabilities", "--manifest", packageManifest);
    const piVersion = discovered.harnesses.find((entry: { backend: string }) => entry.backend === "pi").agentVersion;
    const generated = join(root, "generated.json");
    const route = [...generationFlags, "--output", generated];
    expect(discovered.harnesses.map((item: { features: string[] }) => item.features.includes("piProjectSkills"))).toEqual([true, false, false]);
    expect(await packageCommand("profile", "generate", "--manifest", packageManifest, ...route, "--features", "attachments,piProjectSkills", "--effort", "low")).toMatchObject({ ok: true, backendId: "pi" });
    expect(await packageCommand("capabilities", "--profile", generated)).toMatchObject({ supportedModelIds: ["custom"], constraints: [],
      inputModalities: ["text", "file"], inputPolicy: { attachments: true }, piProjectSkills: true, defaultEffort: "low", expectedAgentVersion: piVersion });
    await expect(packageCommand("run-task", "--profile", generated, "--task", "Check my project", "--output-dir", output))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--trust-workspace") });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    const original = await readFile(generated, "utf8");
    expect(JSON.parse(original).expectedHostInstructionsDigest).toBe(hostDigest);
    await expect(packageCommand("profile", "generate", "--manifest", packageManifest, ...route, "--effort", "ultra")).rejects.toMatchObject({ code: 1 });
    await expect(packageCommand("profile", "generate", "--manifest", profile, "--backend", "pi", "--model", "text-model", "--effort", "high", "--output", generated))
      .rejects.toMatchObject({ code: 1 });
    expect(await readFile(generated, "utf8")).toBe(original);
    const derivedDirectory = join(root, "derived", "deployments"), derived = join(derivedDirectory, "profile.json");
    await expect(stat(derivedDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    const customized = join(root, "customized.json");
    const comparison = { parentProfile: "baseline", changedDimensions: ["compaction", "projectSkillRoots", "systemPrompt"] };
    const piModelRoutes = [{ modelId: "scored-custom", wireModelId: "custom" }, { modelId: "alternate-custom", wireModelId: "custom" }];
    const compaction = { enabled: true, thresholdPct: 78 };
    const customInstructions = "Keep the deployment instructions bound to the operator's original file.";
    const expectedSystemPromptDigest = createHash("sha256").update(customInstructions).digest("hex");
    await writeFile(join(root, "custom.md"), customInstructions);
    const piProjectSkillRoots = [".agents/skills"];
    const base = JSON.parse(original);
    const models = base.provider.runtimes[0].models;
    models.push({ ...models[0], modelId: "ordinary-model" });
    await writeFile(customized, JSON.stringify({ ...base, ...comparison, compaction, piModelRoutes, piProjectSkillRoots, systemPromptFile: "custom.md", expectedSystemPromptDigest }));
    await packageCommand("profile", "generate", "--manifest", customized, "--backend", "pi", "--model", "scored-custom", "--effort", "medium", "--output", derived);
    expect((await stat(derivedDirectory)).mode & 0o077).toBe(0);
    expect((await stat(derived)).mode & 0o077).toBe(0);
    expect(await packageCommand("capabilities", "--profile", derived)).toMatchObject({ supportedModelIds: ["scored-custom"], selectedModelId: "scored-custom", wireModelId: "custom", piModelRoutes: [piModelRoutes[0]], defaultEffort: "medium", expectedAgentVersion: piVersion,
      compaction, piProjectSkillRoots, systemPromptDigest: expectedSystemPromptDigest, profileDerivation: { source: "operator-declared", ...comparison } });
    expect(JSON.parse(await readFile(derived, "utf8"))).toMatchObject({ ...comparison, piModelRoutes: [piModelRoutes[0]],
      provider: { runtimes: [{ models: [{ modelId: "custom", defaultEffort: "medium" }] }] },
      expectedHostInstructionsDigest: hostDigest, piProjectSkillRoots, systemPromptFile: "../../custom.md", expectedSystemPromptDigest });
    const defaultRoute = join(root, "selectable.json");
    await packageCommand("profile", "generate", "--manifest", customized, "--backend", "pi", "--default-model", "alternate-custom", "--output", defaultRoute);
    expect(await packageCommand("capabilities", "--profile", defaultRoute)).toMatchObject({ supportedModelIds: ["scored-custom", "alternate-custom", "ordinary-model"],
      defaultModelId: "alternate-custom", selectedModelId: "alternate-custom", wireModelId: "custom", piModelRoutes });
    const otherManifest = join(root, "future.json");
    installedManifest.capabilityCatalog.features.futureTool = { type: "boolean", control: "profile", default: false };
    installedManifest.capabilityCatalog.harnesses[0].features.push("futureTool");
    await writeFile(otherManifest, JSON.stringify(installedManifest));
    const future = await packageCommand("capabilities", "--manifest", otherManifest);
    expect(future.harnesses[0].status).toBe("DETECTED_BUT_UNSUPPORTED");
    expect(future.features.futureTool.supported).toBe(false);
    await expect(packageCommand("profile", "generate", "--manifest", otherManifest, ...route)).rejects.toMatchObject({ code: 1 });
    expect(await readFile(generated, "utf8")).toBe(original);
  } finally { await rm(root, { recursive: true, force: true }); }
});

taskIt("checks installed standalone profiles, runtime credentials and output readiness before any task", { timeout: 180_000 }, async () => {
  const { root, profile, output, input, packageManifest, hostDigest, route, invoke, packageCommand } = await installedPreflightFixture();
  try {
    await writeFile(profile, JSON.stringify(input));
    const validation = await invoke(["profile", "validate"], ["--model", "text-model"]);
    const generated = join(root, "generated.json");
    await packageCommand("profile", "generate", "--manifest", packageManifest, ...route, "--output", generated,
      "--features", "attachments,piProjectSkills", "--effort", "low");
    const original = JSON.parse(await readFile(generated, "utf8"));
    const piVersion = original.expectedAgentVersion;
    const customInstructions = "Keep the deployment instructions bound to the operator's original file.";
    const expectedSystemPromptDigest = createHash("sha256").update(customInstructions).digest("hex");
    await writeFile(join(root, "custom.md"), customInstructions);
    expect(await invoke(["compatibility-report"])).toMatchObject({ profileDigest: validation.profileDigest, transport: "pi-rpc",
      providerProtocol: "openai-completions", platform: "linux-x64", artifacts: ["result.json", "trace.jsonl"] });
    await expect(invoke(["doctor"])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("API key environment value") });
    const diagnostic = await invoke(["doctor"], ["--output-dir", output], true);
    expect(diagnostic).toMatchObject({ ok: true, profileDigest: validation.profileDigest, hostInstructionsDigest: hostDigest, checks: {
      agentPackage: "@earendil-works/pi-coding-agent", agentVersion: piVersion, authEnvironment: true, outputDirectory: "available"
    } });
    expect(await invoke(["verify-agent"], ["--output-dir", output], true)).toEqual(diagnostic);
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(output);
    await expect(invoke(["doctor"], ["--output-dir", output], true)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("new standalone output directory") });
    await expect(stat(join(root, "service"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(invoke(["profile", "validate"], ["--model", "speech-model"])).rejects.toMatchObject({ code: 1 });
    await writeFile(profile, JSON.stringify({ ...input, runtimes: [{ ...input.runtimes[0], endpoint: "https://user:private@example.invalid/v1" }] }));
    await expect(invoke(["profile", "validate"])).rejects.toMatchObject({ code: 1, stderr: expect.not.stringContaining("user:private") });
    await writeFile(profile, JSON.stringify({ ...original, expectedAgentVersion: "0.0.0" }));
    await expect(invoke(["verify-agent"], [], true)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("version pinned") });
    const rejected = join(root, "stale-run");
    await expect(invoke(["run-task"], ["--task", "Check my project", "--trust-workspace", "--output-dir", rejected], true))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("version pinned") });
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(profile, JSON.stringify({ ...original, expectedHostInstructionsDigest: "0".repeat(64) }));
    await expect(invoke(["doctor"], [], true)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("installed host instructions") });
    await expect(invoke(["run-task"], ["--task", "Check my project", "--trust-workspace", "--output-dir", rejected], true))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("installed host instructions") });
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(profile, JSON.stringify({ ...original, systemPromptFile: "bundle:custom.md", expectedSystemPromptDigest }));
    expect(await invoke(["doctor"], ["--bundle-dir", root], true)).toMatchObject({ systemPromptDigest: expectedSystemPromptDigest });
    await writeFile(join(root, "custom.md"), "A different deployment instruction.");
    await expect(invoke(["run-task"], ["--bundle-dir", root, "--task", "Check my project", "--trust-workspace", "--output-dir", rejected], true))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("expectedSystemPromptDigest") });
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

standaloneIt("plans and reports paired standalone trials from frozen inputs", { timeout: 180_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-eval-")));
  const staged = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim();
  const packageRoot = dirname(dirname(staged || standaloneCliEntry));
  const { bin } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { bin: Record<string, string> };
  const evaluator = resolve(packageRoot, bin["joko-eval"]!);
  const options = { cwd: root, timeout: 30_000, encoding: "utf8" as const, env: { PATH: process.env.PATH, JOKO_DATA_DIR: join(root, "service") } };
  const command = async (entry: string, args: string[], workspaceLoader = false) => {
    const nodeArgs = workspaceLoader ? ["--import", import.meta.resolve("tsx"), entry] : [entry];
    const useNode = workspaceLoader || process.platform === "win32";
    const { stdout } = await promisify(execFile)(useNode ? process.execPath : entry, useNode ? [...nodeArgs, ...args] : args, options);
    return JSON.parse(stdout);
  };
  const invoke = (...args: string[]) => command(staged || standaloneCliEntry, ["eval", ...args], !staged);
  const evaluate = (...args: string[]) => command(evaluator, args);
  const save = (name: string, value: unknown) => writeFile(join(root, name), JSON.stringify(value));
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  try {
    // The distributed evaluator also runs directly under Node without a source loader.
    const help = await promisify(execFile)(process.execPath, [evaluator, "--help"], options);
    expect(help.stdout).toContain("joko-eval freeze-hard-30 --historical FILE");
    const historical = Array.from({ length: 31 }, (_, i) => ({ taskId: "task-" + String(i).padStart(2, "0"), solveRate: i / 30 }));
    await save("history.json", [...historical].reverse());
    const frozen = await evaluate("freeze-hard-30", "--historical", "history.json");
    const taskIds = historical.slice(0, 30).map(row => row.taskId);
    expect(frozen).toMatchObject({ taskIds, taskListDigest: sha(taskIds) });
    const dataset = { name: "suite", revision: "fixed", taskIds };
    const manifest = { schemaVersion: 1, board: "same-model-harness", dataset, modelIds: ["m"], repetitions: 2,
      variants: ["pi", "codex"].map(id => ({ id, supportedModelIds: ["m"] })), seed: 127, agentOrder: ["codex", "pi"] };
    await save("manifest.json", manifest);
    await save("oracle.json", taskIds.slice(0, 5).map(taskId => ({ taskId, reward: 1 })));
    expect(await invoke("oracle-gate", "--manifest", "manifest.json", "--results", "oracle.json")).toEqual({ ok: true, taskIds: taskIds.slice(0, 5) });
    await save("oracle.json", taskIds.slice(1, 5).map(taskId => ({ taskId, reward: 1 })));
    await expect(invoke("oracle-gate", "--manifest", "manifest.json", "--results", "oracle.json")).rejects.toMatchObject({ code: 1 });
    const plan = (...flags: string[]) => invoke("plan", "--manifest", "manifest.json", "--output", "plan.json", ...flags);
    expect(await plan("--paired")).toMatchObject({ cellCount: 120, manifestDigest: sha(manifest) });
    const { cells } = JSON.parse(await readFile(join(root, "plan.json"), "utf8"));
    await evaluate("plan", "--manifest", "manifest.json", "--output", "independent-plan.json", "--paired");
    expect(await readFile(join(root, "independent-plan.json"), "utf8")).toBe(await readFile(join(root, "plan.json"), "utf8"));
    expect(cells.slice(0, 2)).toEqual(["pi", "codex"].map((variantId, armIndex) => ({
      cellId: sha({ dataset, taskId: taskIds[0], variant: variantId, modelId: "m", repetition: 1 }),
      variantId, armIndex, taskId: taskIds[0], modelId: "m", repetition: 1, pairId: JSON.stringify([taskIds[0], "m", 1])
    })));
    await plan("--scheduled");
    const schedule = await readFile(join(root, "plan.json"), "utf8");
    expect(JSON.parse(schedule).cells.slice(0, 2).map((cell: { variantId: string }) => cell.variantId)).toEqual(["codex", "pi"]);
    await plan("--scheduled");
    expect(await readFile(join(root, "plan.json"), "utf8")).toBe(schedule);
    const rows = [
      { ...cells[1], reward: 0, costUsd: null, usageStatus: "PARTIAL" },
      { ...cells[0], reward: 1, costUsd: 0.125, outputTokens: 10, resultClass: "PASSED", benchmark: "__proto__" },
      { ...cells[2], reward: 1 }
    ];
    await save("results.json", rows);
    const report = () => invoke("report", "--manifest", "manifest.json", "--results", "results.json");
    const counts = { pairCount: 2, completePairCount: 1, incompletePairCount: 1, firstArmOnlyPass: 1, secondArmOnlyPass: 0 };
    expect(await report()).toMatchObject({ manifestDigest: sha(manifest), trialCount: 3, paired: counts,
      resultClasses: { PASSED: 1 }, totals: { costUsd: null, knownCostUsd: 0.125, costMissingCount: 2, outputTokens: 10 },
      usageCompleteness: { "lower-bound": 1, incomplete: 2 }, confidenceIntervals: { pi: { successes: 2, trials: 2 } } });
    expect(await evaluate("paired-summary", "--results", "results.json")).toMatchObject(counts);
    const interrupted = { ...cells[0], version: 1, sessionId: "native-arm", trialAttemptId: "native-arm",
      status: "interrupted", terminationSignal: "SIGTERM", resultClass: "ERRORED_INFRA", reward: 1,
      turns: [{ runId: "original-run", queueItemId: "original-input", attemptId: "original-attempt", state: "interrupted" }] };
    await save("results.json", [interrupted, { ...cells[1], reward: 1 }]);
    const manualScore = { completePairCount: 1, bothPass: 0, secondArmOnlyPass: 1, firstArmOnlyPass: 0 };
    expect(await report()).toMatchObject({ paired: manualScore, resultClasses: { ERRORED_INFRA: 1, PASSED: 0 } });
    expect(await evaluate("paired-summary", "--results", "results.json")).toMatchObject(manualScore);
    const legacy = { modelId: "m", taskId: taskIds[0], repetition: 1 };
    await save("results.json", [{ ...legacy, variantId: "Beta", reward: 0 }, { ...legacy, variantId: "alpha", reward: 1 }]);
    expect(await evaluate("paired-summary", "--results", "results.json")).toMatchObject({ firstArmOnlyPass: 1, secondArmOnlyPass: 0 });
    await save("results.json", [...rows, rows[0]]);
    await expect(report()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Duplicate") });
    await expect(evaluate("report", "--manifest", "manifest.json", "--results", "results.json")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Duplicate") });
    await save("results.json", [{ ...rows[0], taskId: "outside" }]);
    await expect(report()).rejects.toMatchObject({ code: 1 });
    await expect(stat(join(root, "service"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

taskIt("plans and reports paired standalone trials from two completed native task processes", { timeout: 180_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-paired-runs-")));
  const staged = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim();
  const packageRoot = dirname(dirname(staged || standaloneCliEntry));
  const { name, version, bin } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { name: string; version: string; bin: Record<string, string> };
  const evaluator = resolve(packageRoot, bin["joko-eval"]!), runner = resolve(packageRoot, bin["joko-orchestrator"]!);
  const task = "Return the exact value of 37+5.", answer = "42", key = "standalone-paired-credential";
  const env = { PATH: process.env.PATH, HOME: root, JOKO_DATA_DIR: join(root, "unused-service"), JOKO_PAIRED_FIXTURE_KEY: key };
  const invoke = promisify(execFile);
  const evaluate = async (...args: string[]) => JSON.parse((await invoke(evaluator, args, { cwd: root, env, timeout: 30_000 })).stdout);
  const manifest = { schemaVersion: 1, board: "same-model-harness", dataset: { name: "arithmetic", revision: "v1", taskIds: ["addition"] },
    variants: ["pi", "claude-code"].map(id => ({ id, supportedModelIds: [REAL_PI_MODEL_ID] })), modelIds: [REAL_PI_MODEL_ID], repetitions: 1, seed: 1 };
  const requests: CapturedProviderRequest[] = [];
  let server: Server | undefined;
  try {
    server = await startLocalProvider(requests, undefined, { promptTokens: 7, completionTokens: 3 }, [], () =>
      ({ kind: "text", text: answer, reportedModel: "provider-observed-model" }), "anthropic-messages");
    const profile = join(root, "provider.json"), endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const comparison = { parentProfile: "paired-baseline", changedDimensions: ["modelRoute"] };
    const piRoute = { modelId: REAL_PI_MODEL_ID, wireModelId: "pi-fixture-wire-model" };
    await writeFile(profile, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, ...comparison, piModelRoutes: [piRoute], defaultModels: manifest.variants.map(({ id: backendId }) =>
      ({ backendId, providerId: "paired-local", modelId: "ordinary-default" })),
    provider: { providerId: "paired-local", displayName: "Local trial Provider", runtimes: manifest.variants.map(({ id }) => ({
      backendId: id, apiCompatibility: "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES", endpoint, apiKeyEnvironment: "JOKO_PAIRED_FIXTURE_KEY",
      models: [id === "pi" ? piRoute.wireModelId : REAL_PI_MODEL_ID, "ordinary-default"].map(modelId => ({ modelId, contextWindowTokens: "16384", maximumOutputTokens: "1024" }))
    })) } }));
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    const plan = await evaluate("plan", "--paired", "--manifest", "manifest.json", "--output", "plan.json");
    expect(plan.cellCount).toBe(2);
    const { cells } = JSON.parse(await readFile(join(root, "plan.json"), "utf8")) as {
      cells: { cellId: string; variantId: string; modelId: string; taskId: string; repetition: number; armIndex: number }[]
    };
    type Trial = typeof cells[number] & { trialAttemptId: string; reward: number; costUsd: number | null; inputTokens: number | null; outputTokens: number | null;
      turns: { runId: string; queueItemId: string; attemptId: string; text: string; usage?: JsonValue }[] };
    const rows: Trial[] = [];
    const runIds = new Set<string>();
    for (const cell of cells) {
      const workspace = join(root, cell.cellId);
      await mkdir(workspace);
      const before = requests.length;
      const flags = ["run-task", "--profile", profile, "--backend", cell.variantId, "--eval-manifest", join(root, "manifest.json"), "--cell-id", cell.cellId];
      if (cell.variantId === "pi") flags.push("--task", task);
      const { stdout } = await invoke(staged ? runner : process.execPath, [...(staged ? [] : ["--import", import.meta.resolve("tsx"), runner]), ...flags], {
        cwd: workspace, env: { ...env, JOKO_STANDALONE_UPSTREAM_PROVIDER: "operator-named-upstream", JOKO_STANDALONE_REWARD: "1",
          JOKO_STANDALONE_TASK: cell.variantId === "pi" ? "Unused environment fallback" : task }, timeout: 75_000
      });
      const receipt = JSON.parse(await readFile(join(workspace, "results", "result.json"), "utf8")) as Trial;
      expect(JSON.parse(stdout)).toEqual(receipt);
      expect(receipt).toMatchObject({ ...cell, cli: { name, version }, status: "completed", backendId: cell.variantId, manifestDigest: plan.manifestDigest,
        profileDerivation: { source: "operator-declared", ...comparison },
        benchmark: "arithmetic", benchmarkRevision: "v1", workspace: { workspaceId: "standalone-task-workspace", trusted: false,
          targetId: cell.variantId === "pi" ? "standalone-task-workspace" : "standalone-task-workspace:" + cell.variantId, treeSnapshot: "unobserved" },
        frozenTurns: [{ textSha256: createHash("sha256").update(task).digest("hex"), attachments: [] }],
        turns: [{ state: "completed", text: answer, queueItemId: expect.any(String), attemptId: expect.any(String) }] });
      expect(receipt).toHaveProperty("durationMs", expect.any(Number));
      expect(receipt).toMatchObject({ modelIdentity: { modelSource: "native-event", gatewayAttested: false, upstreamProvider: "operator-named-upstream",
        upstreamProviderSource: "operator-asserted", ...(cell.variantId === "claude-code" && {
          actualModelId: "provider-observed-model", observedModels: ["provider-observed-model"], requestIdsSource: "native-event", requestIds: expect.arrayContaining([expect.stringMatching(/^joko-real-pi-/u)])
        }) } });
      expect(receipt).toMatchObject({ reward: 1, resultClass: "PASSED", grading: { source: "external", reward: 1 } });
      const nativeModelId = cell.variantId === "pi" ? piRoute.wireModelId : cell.modelId;
      if (cell.variantId === "pi") expect(receipt).toMatchObject(piRoute);
      else expect(receipt).not.toHaveProperty("wireModelId");
      expect(requests.slice(before).some(request => request.body.model === nativeModelId && JSON.stringify(request.body.messages).includes(task))).toBe(true);
      const turn = receipt.turns[0]!;
      runIds.add(turn.runId);
      const trace = await readFile(join(workspace, "results", "trace.jsonl"), "utf8");
      expect(trace).toContain(turn.runId);
      expect(stdout + trace).not.toContain(key);
      const usage = turn.usage ? fromJson(RunUsageSummarySchema, turn.usage) : undefined;
      const costUsd = usage?.costComplete && usage.usage?.currencyCode === "USD" ? Number(usage.usage.costMicros) / 1_000_000 : null;
      expect(receipt.costUsd).toBe(costUsd);
      if (usage?.tokensComplete && usage.usage) expect(receipt).toMatchObject({ inputTokens: Number(usage.usage.inputTokens), outputTokens: Number(usage.usage.outputTokens) });
      rows.push(receipt);
    }
    expect(runIds.size).toBe(2);
    expect(new Set(rows.map(row => row.trialAttemptId)).size).toBe(2);
    expect(JSON.stringify(requests)).not.toContain("Unused environment fallback");
    expect(rows[0]).toMatchObject({ variantId: "pi", inputTokens: 7, outputTokens: 3 });
    await writeFile(join(root, "results.json"), JSON.stringify(rows));
    const totals = (field: "inputTokens" | "outputTokens") => rows.reduce((sum, row) => sum + (row[field] ?? 0), 0);
    const pairs = { pairCount: 1, completePairCount: 1, bothPass: 1 };
    const costs = rows.filter(row => row.costUsd !== null).length;
    expect(await evaluate("report", "--manifest", "manifest.json", "--results", "results.json")).toMatchObject({ manifestDigest: plan.manifestDigest,
      trialCount: 2, paired: pairs, resultClasses: { PASSED: 2 }, upstreamProviders: { "operator-named-upstream": 2 },
      totals: { inputTokens: totals("inputTokens"), outputTokens: totals("outputTokens"), costKnownCount: costs, costMissingCount: 2 - costs } });
    expect(await evaluate("paired-summary", "--results", "results.json")).toMatchObject({ ...pairs, totalOutputTokens: totals("outputTokens"), costMissingCount: 2 - costs });
    await expect(stat(env.JOKO_DATA_DIR)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); }
    await rm(root, { recursive: true, force: true });
  }
});

for (const backendId of ["codex", "claude-code"] as const) {
  const nativeIt = backendId === "codex" && !process.env.JOKO_CODEX_HOSTED_TEST_BINARY ? it.skip : taskIt;
  nativeIt(`selects a standalone ${backendId} profile and sends a turn through its native runtime`, { timeout: 180_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-native-")));
    const workspace = join(root, "work"), output = join(root, "result");
    const installed = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim();
    const loader = installed ? [] : ["--import", import.meta.resolve("tsx"), standaloneCliEntry];
    const key = "standalone-native-private-key";
    const env = { PATH: process.env.PATH, HOME: root, CODEX_HOME: join(root, "ordinary-codex"), JOKO_DATA_DIR: join(root, "unused-service"),
      JOKO_CODEX_EXECUTABLE: process.env.JOKO_CODEX_HOSTED_TEST_BINARY, JOKO_NATIVE_FIXTURE_KEY: key };
    const execute = (...args: string[]) => promisify(execFile)(installed || process.execPath, [...loader, ...args], {
      encoding: "utf8", env, cwd: root, timeout: 90_000, maxBuffer: 1024 * 1024
    });
    const invoke = async (...args: string[]) => {
      const { stdout, stderr } = await execute(...args);
      expect(stdout + stderr).not.toContain(key);
      return JSON.parse(stdout);
    };
    const requests: CapturedProviderRequest[] = [];
    let server: Server | undefined;
    try {
      await mkdir(workspace);
      const anthropic = backendId === "claude-code";
      const compaction = anthropic ? undefined : { enabled: true, thresholdPct: 80.4 };
      const text = "Native standalone " + backendId + " reply";
      let rejectRequest = false;
      server = await startLocalProvider(requests, undefined, undefined, [], () => rejectRequest ? { kind: "invalidRequest" } : { kind: "text", text },
        anthropic ? "anthropic-messages" : "openai-completions");
      const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const modelEndpoint = anthropic ? origin : origin + "/v1";
      const runtime = { backendId, endpoint: origin + "/unused-runtime", apiKeyEnvironment: "JOKO_NATIVE_FIXTURE_KEY",
        apiCompatibility: anthropic ? "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES" : "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS",
        models: [{ modelId: REAL_PI_MODEL_ID, endpoint: modelEndpoint, ...(compaction ? { contextWindowTokens: "64000" } : {}) },
          { modelId: "other-model" }] };
      await writeFile(join(root, "manifest.json"), JSON.stringify({ providerId: "standalone-local", displayName: "Standalone",
        runtimes: [runtime, { ...runtime, backendId: "pi", apiKeyEnvironment: "UNSET_OTHER_KEY" }] }));
      await expect(invoke("profile", "validate", "--profile", "manifest.json")).rejects.toMatchObject({ code: 1 });
      expect(await invoke("capabilities", "--profile", "manifest.json", "--backend", backendId)).toMatchObject({ requiresModelSelection: true,
        constraints: [{ type: "mutuallyExclusive", features: ["makerMemory", "nativeMemory"], harnesses: [backendId] }] });
      for (const command of ["doctor", "verify-agent"]) {
        await expect(invoke(command, "--profile", "manifest.json", "--backend", backendId)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--model") });
      }
      expect(await invoke("profile", "generate", "--manifest", "manifest.json", "--backend", backendId, "--model", REAL_PI_MODEL_ID,
        "--features", "attachments,projectContext", "--output", "profile.json")).toMatchObject({ ok: true, backendId });
      expect(await invoke("capabilities", "--profile", "profile.json")).toMatchObject({ backendId, supportedModelIds: [REAL_PI_MODEL_ID],
        inputModalities: ["text", "file"], projectContext: true, inputPolicy: { attachments: true, workspaceOnly: true },
        transport: anthropic ? "claude-agent-sdk-stdio" : "codex-app-server", providerProtocol: anthropic ? "anthropic-messages" : "openai-completions" });
      expect(await invoke("doctor", "--profile", "profile.json")).toMatchObject({ ok: true, backendId, checks: { authEnvironment: true } });
      await expect(invoke("run-task", "--profile", "manifest.json", "--backend", backendId, "--task", "Ambiguous model"))
        .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--model") });
      await invoke("profile", "generate", "--manifest", "manifest.json", "--backend", backendId, "--default-model", REAL_PI_MODEL_ID,
        "--features", "attachments,projectContext", "--output", "with-default.json");
      const operatorPrompt = "Follow the standalone operator's private checklist.";
      const systemPromptDigest = createHash("sha256").update(operatorPrompt).digest("hex");
      await writeFile(join(root, "private-checklist.md"), operatorPrompt);
      const defaultFile = join(root, "with-default.json");
      await writeFile(defaultFile, JSON.stringify({ ...JSON.parse(await readFile(defaultFile, "utf8")), systemPromptFile: "bundle:private-checklist.md",
        makerMemory: false, nativeMemory: true, planMode: true, ...(compaction ? { compaction } : {}) }));
      await invoke("profile", "generate", "--manifest", defaultFile, "--backend", backendId, "--bundle-dir", root, "--output", "planned.json");
      const saved = await invoke("capabilities", "--profile", "planned.json", "--bundle-dir", root);
      expect(saved).toMatchObject({ defaultModelId: REAL_PI_MODEL_ID, selectedModelId: REAL_PI_MODEL_ID, supportedModelIds: [REAL_PI_MODEL_ID, "other-model"],
        makerMemory: false, nativeMemory: true, permissionMode: "ask", planMode: true,
        configuredRoute: { providerProtocol: anthropic ? "anthropic-messages" : "openai-completions", baseUrlSource: "model",
          baseUrlSha256: createHash("sha256").update(new URL(modelEndpoint).href).digest("hex") } });
      expect(await invoke("profile", "validate", "--profile", "with-default.json", "--bundle-dir", root, "--model", "other-model")).toMatchObject({ selectedModelId: "other-model",
        configuredRoute: { baseUrlSource: "provider", baseUrlSha256: createHash("sha256").update(runtime.endpoint).digest("hex") } });
      expect(requests).toHaveLength(0);
      const knowledge = "Use the native workspace index for this experiment.";
      await mkdir(join(workspace, ".joko", "project-knowledge"), { recursive: true });
      await writeFile(join(workspace, ".joko", "project-knowledge", "TOC.md"), knowledge);
      await writeFile(join(workspace, "native-note.md"), "A revision-fenced experiment attachment.");
      const turn = { text: "Read this experiment prompt and respond.", attachments: [{ type: "file", path: "native-note.md" }] };
      await writeFile(join(root, "turns.json"), JSON.stringify([turn]));
      const flags = ["--backend", backendId, "--model", REAL_PI_MODEL_ID, "--working-dir", workspace, "--turns-file", "turns.json",
        "--output-dir", output, "--timeout-ms", "45000"];
      await expect(invoke("run-task", "--profile", "manifest.json", ...flags)).rejects.toMatchObject({ stderr: expect.stringContaining("Enable attachments") });
      await expect(invoke("run-task", "--profile", "profile.json", ...flags)).rejects.toMatchObject({ stderr: expect.stringContaining("requires --trust-workspace") });
      expect(requests).toHaveLength(0);
      const taskFlags = ["run-task", "--profile", "planned.json", "--bundle-dir", root, "--working-dir", workspace, "--turns-file", "turns.json", "--timeout-ms", "45000", "--trust-workspace"];
      let rejected: { sessionId: string; turns: { attemptId: string }[] } | undefined;
      if (anthropic) {
        await writeFile(join(root, "evaluation.json"), JSON.stringify({ schemaVersion: 1, board: "same-model-harness", dataset: { name: "native", revision: "1", taskIds: ["task"] },
          variants: [{ id: backendId, supportedModelIds: [REAL_PI_MODEL_ID] }], modelIds: [REAL_PI_MODEL_ID], repetitions: 1, seed: 1, retry: { agent: 0, infra: 1 } }));
        await invoke("eval", "plan", "--manifest", "evaluation.json", "--output", "plan.json");
        const plan = JSON.parse(await readFile(join(root, "plan.json"), "utf8"));
        taskFlags.push("--eval-manifest", "evaluation.json", "--cell-id", plan.cells[0].cellId);
        rejectRequest = true;
        const child = await execute(...taskFlags, "--output-dir", "rejected").then(
          result => ({ code: 0, signal: null, stdout: result.stdout, stderr: result.stderr }),
          (error: { code?: string | number; signal?: string; stdout: string; stderr: string }) => error);
        const observed = JSON.stringify({ code: child.code, signal: child.signal, stderr: child.stderr.replaceAll(key, "[REDACTED]"),
          providerRequests: requests.map(request => request.url), outputFiles: await readdir(join(root, "rejected")).catch(() => []) });
        expect(child.code, observed).toBe(1);
        expect(child.stdout.trim(), observed).not.toBe("");
        const previous = JSON.parse(await readFile(join(root, "rejected", "result.json"), "utf8"));
        expect(JSON.parse(child.stdout), observed).toEqual(previous);
        expect(previous).toMatchObject({ status: "failed", resultClass: "ERRORED_INFRA", retryCount: 0,
          turns: [{ state: "failed", attemptId: expect.any(String), errorCode: expect.stringMatching(/^(?:INVALID_REQUEST|CLAUDE_CODE_PROVIDER_UNAVAILABLE)$/u) }] });
        expect(requests.length).toBeGreaterThan(0);
        rejected = previous;
        rejectRequest = false;
        taskFlags.push("--retry-from", "rejected/result.json");
      }
      const result = await invoke(...taskFlags, "--output-dir", output);
      expect(result).toMatchObject({ backendId, status: "completed", modelId: REAL_PI_MODEL_ID, permissionMode: "ask", planMode: true,
        configuredRoute: saved.configuredRoute, turns: [{ state: "completed", text }] });
      if (compaction) expect(result.compaction).toEqual({ status: "configured", requestedPercent: compaction.thresholdPct, thresholdPercent: 80 });
      expect(result).not.toHaveProperty("reward");
      expect(result).not.toHaveProperty("grading");
      if (rejected) {
        expect(result).toMatchObject({ retryCount: 1, replacesTrialAttemptId: rejected.sessionId });
        expect(result.sessionId).not.toBe(rejected.sessionId);
        expect(result.turns[0].attemptId).not.toBe(rejected.turns[0]!.attemptId);
      }
      expect(result.projectContext).toEqual({ status: "injected", digest: createHash("sha256").update(knowledge).digest("hex") });
      expect(result.hostInstructionsDigest).toBe(createHash("sha256").update(ANSWER_DELIVERY_PROMPT).digest("hex"));
      expect(result.systemPromptDigest).toBe(systemPromptDigest);
      expect(result.memory).toEqual({ status: "configured", makerEnabled: false, requestedBackendMemory: true, backendKind: "native-auto-memory", effectiveBackendMemory: true });
      expect(JSON.stringify(result)).not.toContain(operatorPrompt);
      expect(requests.some(req => req.body.model === REAL_PI_MODEL_ID && (req.headers["x-api-key"] === key || req.headers.authorization === "Bearer " + key)
        && JSON.stringify(req.body).includes(operatorPrompt) && JSON.stringify(req.body).includes(knowledge) && JSON.stringify(req.body).includes("native-note.md")
        && JSON.stringify(req.body).includes(JSON.stringify(ANSWER_DELIVERY_PROMPT).slice(1, -1)))).toBe(true);
      expect(JSON.parse(await readFile(join(output, "result.json"), "utf8"))).toEqual(result);
      expect(await readFile(join(output, "trace.jsonl"), "utf8")).not.toContain(key);
      await expect(stat(env.CODEX_HOME)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(env.JOKO_DATA_DIR)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); }
      await rm(root, { recursive: true, force: true });
    }
  });
}

taskIt.each([
  { shutdown: "normal shutdown", failResultClose: false },
  { shutdown: "a result directory close failure", failResultClose: true }
])("runs two sequential Pi BYOM turns and writes local receipts through $shutdown", { timeout: 120_000 }, async ({ failResultClose }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-task-e2e-")));
  const workspace = join(root, "work"), output = join(root, "result"), profile = join(root, "provider.json"), turns = join(root, "turns.json");
  const runtimeTemp = join(root, "runtime-temp"), closeFault = join(root, "close-fault.mjs");
  const secret = "joko-test-standalone-private-provider-value";
  const requests: CapturedProviderRequest[] = [];
  let releaseFirst!: () => void;
  const firstResponse = new Promise<void>(resolve => { releaseFirst = resolve; });
  const firstText = "The first standalone result", secondText = "x".repeat(59_999) + "😀END";
  let provider: Server | undefined;
  let completion: Promise<{ stdout: string; stderr: string } | { error: unknown }> | undefined;
  try {
    provider = await startLocalProvider(requests, undefined, undefined, [], async ({ requestNumber }) => {
      if (requestNumber === 1) await firstResponse;
      return { kind: "text", text: requestNumber === 1 ? `${firstText} ${secret}` : secondText };
    });
    const address = provider.address() as AddressInfo;
    await mkdir(workspace);
    await mkdir(runtimeTemp);
    if (failResultClose) {
      await writeFile(closeFault, `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const open = fs.open;
fs.open = async (path, ...args) => {
  const handle = await open(path, ...args);
  if (typeof path === "string" && path.startsWith("/proc/self/fd/") && await fs.realpath(path) === ${JSON.stringify(output)}) {
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      throw new Error("fixture private result close detail");
    };
  }
  return handle;
};
syncBuiltinESMExports();
`);
    }
    execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
    await writeFile(join(workspace, "config.local.json"), '{"ordinary":true}\n', { mode: 0o644 });
    const before = await stat(join(workspace, "config.local.json"));
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await writeFile(join(workspace, "pixel.png"), Buffer.from(png, "base64"));
    const skill = join(workspace, ".agents", "skills", "standalone-pi-rule");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: standalone-pi-rule\ndescription: Use the standalone packaged project rule.\n---\n\nFollow the selected rule.\n");
    const unselected = join(workspace, ".pi", "skills", "unselected-pi-rule");
    await mkdir(unselected, { recursive: true });
    await writeFile(join(unselected, "SKILL.md"), "---\nname: unselected-pi-rule\ndescription: Unselected project rule description.\n---\n");
    await writeFile(turns, JSON.stringify(["First owned standalone prompt",
      { text: "Second owned standalone prompt", attachments: [{ type: "image", path: "pixel.png", mimeType: "image/png" }] }]));
    await writeFile(profile, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, piProjectSkills: true, piProjectSkillRoots: [".agents/skills"], compaction: { enabled: true, thresholdPct: 78 },
      inputPolicy: { attachments: true, workspaceOnly: true }, provider: {
      providerId: "standalone-fixture", displayName: "Standalone fixture", runtimes: [{
      backendId: "pi", apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS", endpoint: `http://127.0.0.1:${address.port}/v1`,
      apiKeyEnvironment: "JOKO_STANDALONE_FIXTURE_KEY", models: [{ modelId: REAL_PI_MODEL_ID, displayName: "Fixture model",
        reasoning: true, defaultEffort: "low", compatibility: { supportsReasoningEffort: true },
        contextWindowTokens: "16384", maximumOutputTokens: "1024", inputModalities: ["MODEL_INPUT_MODALITY_TEXT", "MODEL_INPUT_MODALITY_IMAGE"] }]
    }] } }));
    const staged = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim();
    const loader = staged ? [] : ["--import", import.meta.resolve("tsx"), standaloneCliEntry];
    const frozen = JSON.parse((await promisify(execFile)(staged || process.execPath, [...loader, "profile", "freeze", "--profile", profile],
      { cwd: workspace, timeout: 30_000, encoding: "utf8", env: { PATH: process.env.PATH } })).stdout);
    const args = [...loader,
      "run-task", "--profile", profile, "--model", REAL_PI_MODEL_ID, "--working-dir", workspace,
      "--turns-file", turns, "--output-dir", output, "--timeout-ms", "20000", "--trust-workspace"];
    completion = promisify(execFile)(staged || process.execPath, args, { cwd: workspace, timeout: 100_000,
      env: { PATH: process.env.PATH, TMPDIR: runtimeTemp, JOKO_STANDALONE_FIXTURE_KEY: secret, JOKO_DATA_DIR: join(workspace, "must-not-use"),
        ...(failResultClose ? { NODE_OPTIONS: `--import=${pathToFileURL(closeFault).href}` } : {}) },
      encoding: "utf8", maxBuffer: 1024 * 1024 }).then(value => value, error => ({ error }));
    await Promise.race([pollOwned(async () => requests.length, length => length > 0, "the first Provider request", 45_000),
      completion.then(value => { throw "error" in value ? value.error : new Error("The task finished before requesting its first turn."); })]);
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    expect(requests).toHaveLength(1);
    const runtimeDirectories = (await readdir(runtimeTemp)).filter(name => name.startsWith("joko-task-run-"));
    expect(runtimeDirectories).toHaveLength(1);
    const runtimeDirectory = join(runtimeTemp, runtimeDirectories[0]!);
    releaseFirst();
    const invocation = await completion;
    if ("error" in invocation) throw invocation.error;
    await expect(stat(runtimeDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    if (failResultClose) {
      expect(invocation.stderr).toContain("Standalone task could not clean up the result directory handle.");
      expect(invocation.stderr).not.toContain("fixture private result close detail");
    }
    expect(requests).toHaveLength(2);
    expect(requests.every(request => request.headers.authorization === `Bearer ${secret}`)).toBe(true);
    expect(requests.map(request => request.body.reasoning_effort)).toEqual(["low", "low"]);
    expect(requests.every(request => JSON.stringify(request.body.messages).includes("Use the standalone packaged project rule."))).toBe(true);
    expect(requests.every(request => !JSON.stringify(request.body.messages).includes("Unselected project rule description."))).toBe(true);
    expect(JSON.stringify(requests[1]!.body["messages"])).toEqual(expect.stringContaining("First owned standalone prompt"));
    expect(JSON.stringify(requests[1]!.body["messages"])).toEqual(expect.stringContaining(firstText));
    expect(JSON.stringify(requests[1]!.body["messages"])).toEqual(expect.stringContaining("Second owned standalone prompt"));
    expect(JSON.stringify(requests[1]!.body["messages"])).toContain("data:image/png;base64," + png);
    const resultText = await readFile(join(output, "result.json"), "utf8"), trace = await readFile(join(output, "trace.jsonl"), "utf8");
    const result = JSON.parse(resultText) as { sessionId: string; durationMs: number; turns: { runId: string }[] };
    expect(JSON.parse(invocation.stdout)).toEqual(result);
    expect(result.durationMs).toBeGreaterThan(0);
    expect(result).toMatchObject({ inputTokens: 14, outputTokens: 6, cacheTokens: 0 });
    expect(result).not.toHaveProperty("reward");
    expect(result).not.toHaveProperty("resultClass");
    expect(result).not.toHaveProperty("trialAttemptId");
    expect(result).toMatchObject({ version: 1, status: "completed", effortId: "low", profileLockDigest: frozen.profileLockDigest,
      timeoutOwner: "headless", timeoutMs: 20000, traceTruncated: true,
      compaction: { status: "configured", requestedPercent: 78, thresholdPercent: 78 }, sessionId: expect.any(String), turns: [
      { state: "completed", text: `${firstText} [REDACTED]` }, { state: "completed", text: secondText }
    ] });
    expect(result).toMatchObject({ piProjectSkills: { roots: [".agents/skills"], runtimeGeneration: expect.any(String), skills: [{ name: "standalone-pi-rule", discoveredRevision: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) }] } });
    expect(new Set(result.turns.map(turn => turn.runId)).size).toBe(2);
    const lines = trace.trimEnd().split("\n");
    expect(lines.every(line => Buffer.byteLength(line) + 1 <= 32_768)).toBe(true);
    expect(Buffer.byteLength(trace)).toBeLessThanOrEqual(8 * 1024 * 1024);
    const events = lines.map(line => JSON.parse(line) as { identity?: { sessionId?: string; runId?: string } });
    expect(events.filter(event => event.identity?.runId).every(event => event.identity?.sessionId === result.sessionId)).toBe(true);
    expect(result.turns.every(turn => events.some(event => event.identity?.runId === turn.runId))).toBe(true);
    expect(`${invocation.stdout}${invocation.stderr}${resultText}${trace}`).not.toContain(secret);
    expect((await stat(join(workspace, "config.local.json"))).mode).toBe(before.mode);
    await expect(stat(join(workspace, "must-not-use"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    releaseFirst();
    if (provider) { provider.closeAllConnections(); await new Promise<void>(resolve => provider!.close(() => resolve())); }
    await completion;
    await rm(root, { recursive: true, force: true });
  }
});

taskIt("records external SIGTERM against the original standalone turn and replaces only its failed trial Attempt", { timeout: 240_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-external-timeout-")));
  const requests: CapturedProviderRequest[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let releaseSilence!: () => void, underDeadline = false, deadlineRequests = 0, silent = false;
  const silentResponse = new Promise<void>(resolve => { releaseSilence = resolve; });
  let provider: Server | undefined;
  let stopChild: (() => void) | undefined;
  let completion: Promise<unknown> | undefined;
  try {
    provider = await startLocalProvider(requests, undefined, { promptTokens: 1_000, completionTokens: 1_000 }, [], async () => {
      await held;
      if (silent) await silentResponse;
      else if (underDeadline && ++deadlineRequests > 1) return { kind: "text", text: "Late reply", textDeltas: streamNativeProgress(18_000) };
      return { kind: "text", text: "Controlled answer" };
    });
    const port = (provider.address() as AddressInfo).port;
    const throughputCap = { outputTokensPerSecond: 45, enforcement: "external-proxy" } as const;
    const providerProfile = { providerId: "external-fixture", displayName: "Standalone", runtimes: [
      { backendId: "pi", apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS", endpoint: `http://127.0.0.1:${port}/v1`,
        apiKeyEnvironment: "JOKO_FIXTURE_KEY", models: [{ modelId: REAL_PI_MODEL_ID, contextWindowTokens: "16384", maximumOutputTokens: "1024",
          inputCostMicrosPerMillion: "10000000", outputCostMicrosPerMillion: "20000000" }] }
    ] };
    await writeFile(join(root, "profile.json"), JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, provider: providerProfile, throughputCap }));
    await writeFile(join(root, "turns.json"), JSON.stringify(["Hold the first turn", "Must remain unsent"]));
    const staged = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim();
    const loader = staged ? [] : ["--import", import.meta.resolve("tsx"), standaloneCliEntry];
    const invoke = (...args: string[]) => promisify(execFile)(staged || process.execPath, [...loader, ...args], { cwd: root, timeout: 100_000, encoding: "utf8",
      env: { PATH: process.env.PATH, JOKO_FIXTURE_KEY: "standalone-private-test-key" } });
    const frozen = JSON.parse((await invoke("profile", "freeze", "--profile", "profile.json")).stdout);
    const manifest = { schemaVersion: 1, board: "same-model-harness", dataset: { name: "suite", revision: "fixed", taskIds: ["a"] },
      variants: [{ id: "original-arm", supportedModelIds: [REAL_PI_MODEL_ID] }], modelIds: [REAL_PI_MODEL_ID], repetitions: 1, seed: 1 };
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    await invoke("eval", "plan", "--manifest", "manifest.json", "--output", "plan.json");
    const { cellId } = JSON.parse(await readFile(join(root, "plan.json"), "utf8")).cells[0];
    const runner = ["run-task", "--profile", "profile.json", "--working-dir", root, "--eval-manifest", "manifest.json", "--cell-id", cellId];
    const external = ["--turns-file", "turns.json", "--timeout-owner", "external"];
    const execution = invoke(...runner, ...external, "--output-dir", "result");
    stopChild = () => { execution.child.kill("SIGTERM"); };
    completion = execution.then(() => ({ code: 0 }), (error: unknown) => error);
    await Promise.race([pollOwned(async () => requests.length, count => count === 1, "the admitted turn's Provider request", 55_000),
      completion.then(error => { throw error; })]);
    stopChild();
    // The supervisor can signal again while the aborted native session is being closed and exported.
    await new Promise(resolve => setTimeout(resolve, 20));
    stopChild();
    const result = await completion;
    expect(result).toMatchObject({ code: 1 });
    const previous = join(root, "result", "result.json");
    const original = await readFile(previous, "utf8").catch(error => {
      throw new Error(`The interrupted CLI did not persist its result. ${(result as { stderr?: string }).stderr?.trim() || error.message}`);
    });
    const receipt = JSON.parse(original);
    expect(receipt).toMatchObject({ cellId, status: "interrupted", profileDigest: frozen.profileDigest, profileLockDigest: frozen.profileLockDigest, throughputCap,
      timeoutOwner: "external", timeoutMs: null, turnStallMs: null, terminationSignal: "SIGTERM",
      retryCount: 0, resultClass: "ERRORED_INFRA", agentPackage: "@earendil-works/pi-coding-agent",
      turns: [{ runId: expect.any(String), state: "interrupted" }] });
    expect(await readFile(join(root, "result", "trace.jsonl"), "utf8")).toContain(receipt.turns[0].runId);
    expect(requests).toHaveLength(1);
    release();
    await writeFile(join(root, "interrupted-score.json"), JSON.stringify([{ ...receipt, reward: 1 }]));
    const interruptedScore = JSON.parse((await invoke("eval", "report", "--manifest", "manifest.json", "--results", "interrupted-score.json")).stdout);
    expect(interruptedScore).toMatchObject({ byAgent: { [receipt.variantId]: { trials: 1, passed: 0 } }, resultClasses: { PASSED: 0, ERRORED_INFRA: 1 } });
    await expect(invoke(...runner, "--task", "Changed input", "--timeout-owner", "external", "--retry-from", previous, "--output-dir", "changed"))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("task inputs") });
    expect(requests).toHaveLength(1);
    await expect(stat(join(root, "changed"))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(root, "unlocked.json"), await readFile(join(root, "profile.json")));
    const unlockedRunner = [...runner];
    unlockedRunner[2] = "unlocked.json";
    await expect(invoke(...unlockedRunner, ...external, "--retry-from", previous, "--output-dir", "unlocked"))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("original standalone profile lock") });
    expect(requests).toHaveLength(1);
    await expect(stat(join(root, "unlocked"))).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(root, "different-throughput"));
    const changedProfile = "different-throughput/profile.json";
    await writeFile(join(root, changedProfile), JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, provider: providerProfile,
      throughputCap: { ...throughputCap, outputTokensPerSecond: 60 } }));
    const changedCap = JSON.parse((await invoke("profile", "freeze", "--profile", changedProfile)).stdout);
    expect(changedCap.profileDigest).not.toBe(frozen.profileDigest);
    const changedCapRunner = [...runner];
    changedCapRunner[2] = changedProfile;
    await expect(invoke(...changedCapRunner, ...external, "--retry-from", previous, "--output-dir", "different-cap"))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("original frozen cell") });
    expect(requests).toHaveLength(1);
    await expect(stat(join(root, "different-cap"))).rejects.toMatchObject({ code: "ENOENT" });
    const replacement = JSON.parse((await invoke(...runner, ...external, "--retry-from", previous, "--output-dir", "replacement")).stdout);
    expect(replacement).toMatchObject({ cellId, status: "completed", retryCount: 1, timeoutOwner: "external", timeoutMs: null, turnStallMs: null, replacesTrialAttemptId: receipt.trialAttemptId,
      trialInputDigest: receipt.trialInputDigest, agentVersion: receipt.agentVersion, profileLockDigest: frozen.profileLockDigest, throughputCap,
      turns: [{ state: "completed", text: "Controlled answer" }, { state: "completed", text: "Controlled answer" }] });
    expect(replacement.sessionId).not.toBe(receipt.sessionId);
    expect(replacement.turns[0].runId).not.toBe(receipt.turns[0].runId);
    expect(replacement.turns[0].attemptId).not.toBe(receipt.turns[0].attemptId);
    expect(await readFile(previous, "utf8")).toBe(original);
    expect(requests).toHaveLength(3);
    const rows = [{ ...replacement, reward: 1, resultClass: "PASSED" }, receipt];
    await writeFile(join(root, "results.json"), JSON.stringify(rows));
    const report = JSON.parse((await invoke("eval", "report", "--manifest", "manifest.json", "--results", "results.json")).stdout);
    expect(report).toMatchObject({ trialCount: 1, attemptCount: 2, replacedAttemptCount: 1,
      byAgent: { "original-arm": { trials: 1, passed: 1 } }, totals: { durationMs: receipt.durationMs + replacement.durationMs } });
    underDeadline = true;
    const headless = ["--turns-file", "turns.json", "--timeout-owner", "headless", "--timeout-ms", "14000"];
    const deadlineExit = await invoke(...runner, ...headless, "--output-dir", "deadline");
    const timeoutPath = join(root, "deadline", "result.json"), deadline = JSON.parse(await readFile(timeoutPath, "utf8"));
    expect(JSON.parse(deadlineExit.stdout)).toEqual(deadline);
    expect(deadline).toMatchObject({ cellId, status: "timed-out", timeoutOwner: "headless", timeoutMs: 14_000, turnStallMs: 4000, resultClass: "FAILED_AGENT", retryCount: 0,
      costUsd: null, costEstimated: true, costEvidence: { reportedUsd: null, estimatedUsd: 0.03 }, turns: [{ state: "completed" }, { state: "timed-out" }] });
    const firstUsage = fromJson(RunUsageSummarySchema, deadline.turns[0].usage);
    expect(firstUsage).toMatchObject({ estimated: true, costComplete: true, usage: { currencyCode: "USD", costMicros: 30_000n } });
    await writeFile(join(root, "deadline-results.json"), JSON.stringify([{ ...deadline, reward: 0 }]));
    const partial = JSON.parse((await invoke("eval", "report", "--manifest", "manifest.json", "--results", "deadline-results.json")).stdout);
    expect(partial.totals).toMatchObject({ costUsd: null, knownCostUsd: 0.03, costKnownCount: 0, costMissingCount: 1,
      nativeCostEvidence: { reportedUsd: null, estimatedUsd: 0.03, partialCostAttemptCount: 1 } });
    expect(deadline).not.toHaveProperty("terminationSignal");
    const afterDeadline = requests.length;
    await expect(invoke(...runner, ...headless, "--retry-from", timeoutPath, "--output-dir", "invalid-retry"))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("infrastructure") });
    expect(requests).toHaveLength(afterDeadline);
    silent = true;
    const stopped = await invoke(...runner, ...headless, "--output-dir", "silent").then(() => { throw new Error("The silent trial unexpectedly succeeded."); },
      (error: { code: number; stdout: string; stderr: string }) => error);
    expect(stopped.code, stopped.stderr).toBe(1);
    const silencePath = join(root, "silent", "result.json"), silence = JSON.parse(await readFile(silencePath, "utf8"));
    expect(JSON.parse(stopped.stdout)).toEqual(silence);
    expect(silence).toMatchObject({ cellId, status: "failed", timeoutOwner: "headless", timeoutMs: 14_000, turnStallMs: 4000,
      resultClass: "ERRORED_INFRA", turns: [{ state: "failed", errorCode: "BACKEND_RUN_SILENCE_TIMEOUT", attemptId: expect.any(String) }] });
    expect(await readFile(join(root, "silent", "trace.jsonl"), "utf8")).toContain("BACKEND_RUN_SILENCE_TIMEOUT");
    expect(requests).toHaveLength(afterDeadline + 1);
    silent = false;
    underDeadline = false;
    releaseSilence();
    const retried = JSON.parse((await invoke(...runner, ...headless, "--retry-from", silencePath, "--output-dir", "silent-retry")).stdout);
    expect(retried).toMatchObject({ cellId, status: "completed", retryCount: 1, replacesTrialAttemptId: silence.sessionId, trialInputDigest: silence.trialInputDigest,
      turns: [{ state: "completed" }, { state: "completed" }] });
    expect(retried.turns[0].attemptId).not.toBe(silence.turns[0].attemptId);
    expect(requests).toHaveLength(afterDeadline + 3);
  } finally {
    release();
    releaseSilence();
    stopChild?.();
    if (provider) { provider.closeAllConnections(); await new Promise<void>(resolve => provider!.close(() => resolve())); }
    await completion;
    await rm(root, { recursive: true, force: true });
  }
});

standaloneIt("pairs the production Web with an independent CLI, sends a task and restores it after restart",
  { timeout: 300_000 }, async () => {
    const webDirectory = await requiredAbsoluteDirectory("JOKO_MOUNTED_WEB_DIR");
    const browserExecutable = process.env.JOKO_BROWSER_EXECUTABLE?.trim();
    const evidenceDirectory = process.env.JOKO_STANDALONE_WEB_EVIDENCE_DIR?.trim();
    if (!browserExecutable || !isAbsolute(browserExecutable) || !evidenceDirectory || !isAbsolute(evidenceDirectory)) {
      throw new Error("Standalone Web CLI requires absolute browser and evidence paths.");
    }
    await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
    const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, encoding: "utf8" }).trim();
    if (!/^[a-f0-9]{40}$/u.test(sourceCommit)
      || process.env.GITHUB_ACTIONS === "true" && sourceCommit !== process.env.GITHUB_SHA) {
      throw new Error("Standalone Web CLI source identity does not match the Actions checkout.");
    }
    const headed = process.env.JOKO_STANDALONE_WEB_CLI_HEADED === "1";
    const operations: Array<{ step: string; elapsedMs: number; screenshot?: string }> = [];
    const browserEvents: Array<{ event: string; elapsedMs: number }> = [];
    const startedAt = performance.now();
    const recordBrowserEvent = (event: "context_closed" | "page_closed" | "page_crashed" | "cleanup_started"): void => {
      browserEvents.push({ event, elapsedMs: Math.round(performance.now() - startedAt) });
    };
    const record = (step: string, screenshot?: string): void => {
      operations.push({ step, elapsedMs: Math.round(performance.now() - startedAt),
        ...(screenshot === undefined ? {} : { screenshot }) });
    };
    let fixture: StandaloneWebCliFixture | undefined;
    let provider: Server | undefined;
    let browser: BrowserContext | undefined;
    let browserVersion: string | undefined;
    let page: Page | undefined;
    let pageErrorCount = 0;
    let completed = false;
    let cleanupComplete = false;
    let sessionId: string | undefined;
    let serverId: string | undefined;
    let cliEntrySha256: string | undefined;
    let firstTurnProviderRequestCount: number | undefined;
    const inputEvidence: Array<Readonly<Record<string, unknown>>> = [];
    let observeInput: ((stage: string, timeoutMs?: number) => Promise<void>) | undefined;
    const webIndexSha256 = await sha256File(join(webDirectory, "index.html"));
    const requests: CapturedProviderRequest[] = [];
    const screenshot = async (name: string): Promise<void> => {
      if (page === undefined) return;
      await page.screenshot({ path: join(evidenceDirectory, name), fullPage: false, animations: "disabled",
        mask: [page.locator(".pair-form input"), page.locator('input[type="password"]')] });
    };
    const captureReplies = async (name: string, minimumReplies: number): Promise<void> => {
      if (page === undefined || sessionId === undefined) throw new Error("A reply capture requires its current task.");
      const currentPage = page;
      const timeline = currentPage.locator(".timeline");
      const replies = timeline.getByText(controlledReply, { exact: true });
      const settled = async (): Promise<boolean> => {
        if (await timeline.getAttribute("data-timeline-session-id") !== sessionId
          || await currentPage.locator(".timeline--empty, .timeline-history .spinner").count() !== 0
          || await replies.count() < minimumReplies || !await replies.last().isVisible()) return false;
        const bounds = await replies.last().boundingBox();
        const viewport = currentPage.viewportSize();
        return bounds !== null && viewport !== null && bounds.y >= 0 && bounds.y + bounds.height <= viewport.height
          && bounds.x >= 0 && bounds.x + bounds.width <= viewport.width;
      };
      await pollOwned(async () => {
        if (await replies.count() < minimumReplies || !await replies.last().isVisible()) return false;
        try { await replies.last().scrollIntoViewIfNeeded(); }
        catch (error) {
          // Hydration may retire the transient reply while Playwright waits for
          // its geometry. Resolve the current reply again within this same poll.
          if (error instanceof Error && error.message.includes("Element is not attached to the DOM")) return false;
          throw error;
        }
        if (!await settled()) return false;
        const bytes = await currentPage.screenshot({ fullPage: false, animations: "disabled",
          mask: [currentPage.locator(".pair-form input"), currentPage.locator('input[type="password"]')] });
        // Native-history hydration can replace a just-visible transient reply
        // while the screenshot is captured. Save only the settled task frame.
        if (!await settled()) return false;
        await writeFile(join(evidenceDirectory, name), bytes, { mode: 0o600 });
        return true;
      }, value => value, "the current task's visible reply capture", 30_000);
    };

    try {
      fixture = await StandaloneWebCliFixture.create(webDirectory);
      cliEntrySha256 = await sha256File(fixture.cliEntry);
      provider = await startLocalProvider(requests, undefined, undefined, [],
        () => ({ kind: "text", text: controlledReply }));
      await fixture.start();
      const anonymous = createE2eClients(fixture.baseUrl);
      serverId = (await anonymous.connection.getServerInfo({})).server?.serverId;
      if (!serverId) throw new Error("The separate CLI returned no public node identity.");
      record("independent-production-cli-ready");
      const inspector = await fixture.pairInspector();
      const providerConfiguration = create(ProviderConfigurationSchema, {
        providerId: REAL_PI_PROVIDER_ID, displayName: "Controlled local E2E Provider",
        kind: ProviderKind.LOCAL_KEYLESS, enabled: true, version: { revision: { value: 0n } },
        runtimes: [{ backendId: "pi", apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS,
          endpoint: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, keyless: true,
          models: [{ modelId: REAL_PI_MODEL_ID, displayName: "Controlled local E2E model",
            inputModalities: [ModelInputModality.TEXT], contextWindowTokens: 16_384n, maximumOutputTokens: 1024n }] }]
      });
      const saved = await submit(inspector.clients.operation, inspector.connectionId,
        create(OperationMutationSchema, { payload: { case: "upsertProvider", value: { provider: providerConfiguration } } }));
      expect(saved.state).toBe(OperationState.SUCCEEDED);
      const ownerScope = create(SnapshotScopeSchema, { kind: { case: "owner", value: create(OwnerSnapshotScopeSchema, {}) } });
      const owner = await pollOwned(() => inspector.clients.event.getSnapshot({ scope: ownerScope }),
        response => response.snapshot?.models.some(model => model.key?.providerId === REAL_PI_PROVIDER_ID && model.available) === true,
        "the public managed Provider model catalog", 30_000);
      const target = owner.snapshot?.targets.find(candidate => candidate.backendId === "pi"
        && candidate.workspaceId === STANDALONE_WORKSPACE_ID);
      if (!target) throw new Error("The standalone CLI did not publish its configured Pi workspace target.");
      record("controlled-keyless-provider-saved-through-public-rpc");

      browser = await chromium.launchPersistentContext(join(fixture.root, "browser-profile"), {
        executablePath: browserExecutable, headless: !headed, viewport: { width: 1440, height: 960 }, locale: "en-US",
        args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]
      });
      browserVersion = browser.browser()?.version();
      browser.on("close", () => recordBrowserEvent("context_closed"));
      page = browser.pages()[0] ?? await browser.newPage();
      page.on("close", () => recordBrowserEvent("page_closed"));
      page.on("crash", () => recordBrowserEvent("page_crashed"));
      page.on("pageerror", () => { pageErrorCount += 1; });
      page.on("request", request => {
        try {
          const url = new URL(request.url());
          if (url.origin !== fixture?.baseUrl || url.pathname !== "/joko.v1.OperationService/SubmitOperation") return;
          const bytes = request.postDataBuffer(); if (bytes === null) return;
          const mutation = fromBinary(SubmitOperationRequestSchema, bytes).mutation;
          if (mutation?.payload.case !== "sendInput" || inputEvidence.length >= 32) return;
          const input = mutation.payload.value;
          inputEvidence.push({ stage: "browser-send-input", elapsedMs: Math.round(performance.now() - startedAt),
            expectedGeneration: mutation.preconditions.find(item => item.entity?.id === input.sessionId)?.expectedGeneration.toString(),
            firstPrompt: input.input?.parts.some(part => part.content.case === "text" && part.content.value.includes(firstPrompt)) === true,
            secondPrompt: input.input?.parts.some(part => part.content.case === "text" && part.content.value.includes(secondPrompt)) === true });
        } catch { /* Retain no request body or credential when a different wire shape is used. */ }
      });
      page.setDefaultTimeout(20_000);
      await page.goto(`${fixture.baseUrl}/#/tasks/new?target=${encodeURIComponent(target.targetId)}`, { waitUntil: "domcontentloaded" });
      await browser.grantPermissions(["microphone"], { origin: fixture.baseUrl });
      expect(await page.evaluate(async () => {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        try { return stream.getAudioTracks().length; }
        finally { for (const track of stream.getTracks()) track.stop(); }
      })).toBe(1);
      record("official-web-page-captured-and-released-a-browser-test-microphone");
      await page.locator(".connection-tabs > button").nth(2).click();
      await page.locator('details.device-authorization__manual > summary').click();
      await page.getByLabel("Joko node address").fill(fixture.baseUrl);
      await page.getByLabel("Device name").fill("Standalone Web browser");
      await screenshot("01-pairing-page.png");
      record("browser-opened-normal-pairing-form", "01-pairing-page.png");
      // This code came only from the trusted console pipe. Do not put it in
      // screenshots, operation records, URLs, browser traces or assertion output.
      const pairingCode = await fixture.pairingCode();
      try { await page.getByLabel("Pairing code").fill(pairingCode); }
      catch { throw new Error("The browser could not enter its owner-issued pairing credential."); }
      await page.locator("form.pair-form button[type=submit]").click();
      const composer = page.locator(".new-task-composer");
      await composer.waitFor({ state: "visible", timeout: 30_000 });
      await composer.locator(".new-task-composer__select--model").click();
      await page.getByRole("option", { name: /Controlled local E2E model/u }).click();
      await composer.locator('[data-composer-editor="true"] [contenteditable="true"]').fill(firstPrompt);
      await screenshot("02-new-task-input.png");
      record("browser-paired-and-entered-first-task-input", "02-new-task-input.png");
      await composer.locator(".send-button").click();
      await page.waitForURL(url => {
        const route = new URL(url.hash.slice(1), url.origin);
        return /^\/tasks\/[^/]+$/u.test(route.pathname) && route.pathname !== "/tasks/new";
      }, { timeout: 45_000 });
      const createdRoute = new URL(new URL(page.url()).hash.slice(1), fixture.baseUrl);
      sessionId = decodeURIComponent(createdRoute.pathname.slice("/tasks/".length));
      const connectionProfileId = createdRoute.searchParams.get("profile");
      expect(connectionProfileId).not.toBeNull();
      const sessionScope = create(SnapshotScopeSchema, {
        kind: { case: "session", value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 100 }) }
      });
      observeInput = async (stage, timeoutMs = 5_000) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<never>((_accept, reject) => {
          timer = setTimeout(() => reject(new Error("Controlled input evidence exceeded its bound.")), timeoutMs);
        });
        try {
          const observation = await Promise.race([expired, (async () => {
            const [current, timeline] = await Promise.all([
              inspector.clients.event.getSnapshot({ scope: sessionScope }, { timeoutMs }),
              inspector.clients.session.listSessionTimeline({ sessionId: sessionId!, limit: 100 }, { timeoutMs })
            ]);
            const snapshot = current.snapshot;
            const session = snapshot?.sessions.find(item => item.sessionId === sessionId);
            const backend = snapshot?.backends.find(item => item.backendId === session?.backendId);
            const provider = snapshot?.providers.find(item => item.backendId === backend?.backendId && item.providerId === REAL_PI_PROVIDER_ID);
            const model = snapshot?.models.find(item => item.backendId === backend?.backendId
              && item.key?.providerId === REAL_PI_PROVIDER_ID && item.key.modelId === REAL_PI_MODEL_ID);
            const ui = await page!.evaluate(({ expectedSessionId, secondPrompt }) => {
              const pane = document.querySelector<HTMLElement>(".session-pane");
              const editor = pane?.querySelector<HTMLElement>('[data-composer-editor="true"] [contenteditable]');
              const send = pane?.querySelector<HTMLButtonElement>(".composer .send-button");
              const generation = pane?.dataset.inputSessionGeneration;
              return { sessionMatches: pane?.dataset.inputSessionId === expectedSessionId,
                generation: generation !== undefined && /^[0-9]{1,20}$/u.test(generation) ? generation : undefined,
                editorEditable: editor?.getAttribute("contenteditable") === "true",
                editorEmpty: !editor?.textContent?.trim(), secondPromptInEditor: editor?.textContent?.includes(secondPrompt) === true,
                sendDisabled: send?.disabled, generationConflict: document.body.textContent?.includes("Generation precondition failed") === true };
            }, { expectedSessionId: sessionId, secondPrompt });
            return { stage, elapsedMs: Math.round(performance.now() - startedAt), generation: session?.nativeBinding?.runtimeGeneration.toString(),
              runtimeAttached: session?.nativeBinding?.runtimeAttached, sessionState: session?.state,
              backendHealth: backend?.health, backendInstallation: backend?.installationState,
              backendInitializationFailed: backend?.error?.code === "BACKEND_INSTANCE_INITIALIZATION_FAILED",
              commandSupport: backend?.capabilities?.capabilities.find(item => item.name === "runtime.commands")?.support,
              providerAuthentication: provider?.authenticationState, modelPresent: model !== undefined, modelAvailable: model?.available,
              succeededRuns: snapshot?.runs.filter(run => run.state === RunState.SUCCEEDED).length,
              acceptedUserMessages: timeline.events.filter(event => event.payload?.kind.case === "messageStarted"
                && event.payload.kind.value.role === MessageRole.USER && event.payload.kind.value.userInputAccepted).length,
              acceptedQueueInputs: snapshot?.queueItems.length,
              queueInputsWithSecondPrompt: snapshot?.queueItems.filter(item => item.input?.parts.some(part => part.content.case === "text" && part.content.value.includes(secondPrompt))).length,
              queueStates: snapshot?.queueItems.slice(-8).map(item => item.state), ui };
          })()]);
          inputEvidence.push(observation);
        } finally { clearTimeout(timer); }
      };
      const completedTurn = await pollOwned(() => inspector.clients.event.getSnapshot({ scope: sessionScope }),
        response => response.snapshot?.runs.some(run => run.state === RunState.SUCCEEDED) === true,
        "the first persisted production Pi turn", 45_000);
      expect(requests.some(request => request.body["model"] === REAL_PI_MODEL_ID
        && JSON.stringify(request.body).includes(firstPrompt))).toBe(true);
      expect(completedTurn.snapshot?.pi?.sessions.some(session => session.productSessionId === sessionId)).toBe(true);
      firstTurnProviderRequestCount = requests.length;
      await page.locator(".timeline").getByText(controlledReply, { exact: true }).first().waitFor({ state: "visible", timeout: 30_000 });
      await captureReplies("03-completed-turn.png", 1);
      record("first-input-persisted-and-controlled-provider-reply-rendered", "03-completed-turn.png");

      const previousGeneration = fixture.observations.at(-1)!.generation;
      await fixture.stop();
      expect(fixture.observations.at(-1)?.exited).toBe(true);
      await screenshot("04-backend-stopped.png");
      record("owned-independent-cli-exited-and-listener-closed", "04-backend-stopped.png");
      await fixture.start();
      expect(fixture.observations.at(-1)!.generation).toBe(previousGeneration + 1);
      expect((await anonymous.connection.getServerInfo({})).server?.serverId).toBe(serverId);
      expect((await inspector.clients.session.getSession({ sessionId })).session?.sessionId).toBe(sessionId);
      const recoveryDeadline = Date.now() + 45_000;
      const remainingRecoveryMs = () => {
        const remaining = recoveryDeadline - Date.now();
        if (remaining <= 0) throw new Error("Timed out waiting for the recovered browser input generation after native activation.");
        return remaining;
      };
      // This fixture explicitly pairs the ordinary loopback HTTP origin. Its
      // existing browser RPC is observable; no inspector call resumes a task.
      // A durable reply can render before this cold native activation finishes
      // and advances the generation used by the input admission fence.
      const isActivationRequest = (request: Request): boolean => {
        const url = new URL(request.url());
        if (url.origin !== fixture!.baseUrl || url.pathname !== "/joko.v1.SessionService/ListRuntimeCommands") return false;
        const bytes = request.postDataBuffer();
        if (bytes === null) return false;
        try { return fromBinary(ListRuntimeCommandsRequestSchema, bytes).sessionId === sessionId; }
        catch { return false; }
      };
      page.on("request", request => {
        if (inputEvidence.length < 32 && isActivationRequest(request)) {
          inputEvidence.push({ stage: "browser-native-activation-request", elapsedMs: Math.round(performance.now() - startedAt) });
        }
      });
      const activation = page.waitForResponse(response => {
        if (!isActivationRequest(response.request())) return false;
        if (inputEvidence.length < 32) {
          inputEvidence.push({ stage: "browser-native-activation-response", elapsedMs: Math.round(performance.now() - startedAt), status: response.status() });
        }
        return response.status() === 200;
      }, { timeout: remainingRecoveryMs() });
      void activation.catch(() => undefined);
      await page.reload({ waitUntil: "domcontentloaded", timeout: Math.min(20_000, remainingRecoveryMs()) });
      await page.locator(".timeline").getByText(controlledReply, { exact: true }).first().waitFor({ state: "visible", timeout: remainingRecoveryMs() });
      await activation;
      await pollOwned(async () => {
        const session = (await inspector.clients.session.getSession({ sessionId }, { timeoutMs: remainingRecoveryMs() })).session;
        const pane = page!.locator(".session-pane").first();
        return session?.nativeBinding !== undefined && session.nativeBinding.runtimeGeneration > 0n
          && await pane.getAttribute("data-input-session-id", { timeout: remainingRecoveryMs() }) === sessionId
          && await pane.getAttribute("data-input-session-generation", { timeout: remainingRecoveryMs() }) === session.nativeBinding.runtimeGeneration.toString()
          && await pane.locator('[data-composer-editor="true"] [contenteditable="true"]').isEditable({ timeout: remainingRecoveryMs() })
          && Date.now() < recoveryDeadline;
      }, value => value, "the recovered browser's current input generation after native activation", remainingRecoveryMs());
      await observeInput("recovered-browser-input-ready", Math.min(5_000, remainingRecoveryMs()));
      const restoredRoute = new URL(new URL(page.url()).hash.slice(1), fixture.baseUrl);
      expect(restoredRoute.pathname).toBe(`/tasks/${encodeURIComponent(sessionId)}`);
      expect(restoredRoute.searchParams.get("profile")).toBe(connectionProfileId);
      expect(await page.locator(".pair-form").count()).toBe(0);
      await captureReplies("05-restored-task.png", 1);
      record("same-node-and-task-restored-using-saved-browser-pairing", "05-restored-task.png");

      const recoveredComposer = page.locator(".session-pane .composer").first();
      await recoveredComposer.locator('[data-composer-editor="true"] [contenteditable="true"]').fill(secondPrompt);
      await recoveredComposer.locator(".send-button").click();
      const resumed = await pollOwned(() => inspector.clients.event.getSnapshot({ scope: sessionScope }),
        response => (response.snapshot?.runs.filter(run => run.state === RunState.SUCCEEDED).length ?? 0) >= 2,
        "the resumed task's second persisted production Pi turn", 45_000);
      expect(resumed.snapshot?.sessions[0]?.sessionId).toBe(sessionId);
      expect(requests.some(request => JSON.stringify(request.body).includes(secondPrompt))).toBe(true);
      await pollOwned(() => page!.locator(".timeline").getByText(controlledReply, { exact: true }).count(), count => count >= 2,
        "the second controlled Provider reply in the recovered browser task", 30_000);
      await captureReplies("06-followup-after-restart.png", 2);
      await observeInput("second-turn-persisted");
      expect(inputEvidence.at(-1)?.acceptedUserMessages).toBeGreaterThanOrEqual(2);
      record("restored-task-accepted-second-input-and-rendered-reply", "06-followup-after-restart.png");
      expect(pageErrorCount).toBe(0);
      completed = true;
    } catch (error) {
      await observeInput?.("failure", 2_000).catch(() => undefined);
      await screenshot("failure.png").catch(() => undefined);
      record("chain-failed", "failure.png");
      throw error;
    } finally {
      let cleanupError: unknown;
      recordBrowserEvent("cleanup_started");
      try { await browser?.close(); } catch (error) { cleanupError = error; }
      try { await fixture?.close(); } catch (error) { cleanupError ??= error; }
      try {
        if (provider !== undefined) {
          provider.closeAllConnections();
          await new Promise<void>((accept, reject) => provider!.close(error => error ? reject(error) : accept()));
        }
      } catch (error) { cleanupError ??= error; }
      cleanupComplete = cleanupError === undefined;
      // Deliberately omit auth/storage state, console output, Provider payloads
      // and profile paths. Screenshots contain only the controlled local task.
      await writeFile(join(evidenceDirectory, "operations.json"), `${JSON.stringify({
        sourceCommit, platform: process.platform, architecture: process.arch, nodeVersion: process.version,
        cliEntrySha256, webIndexSha256,
        browserMode: headed ? "headed" : "headless", browserVersion,
        screenshotMode: process.env.PLAYWRIGHT_LEGACY_SCREENSHOT ? "legacy" : "surface",
        browserEvents, serverId, sessionId,
        publicPort: fixture?.publicPort, internalPort: fixture?.internalPort,
        serviceProcesses: fixture?.observations ?? [], providerBoundary: "controlled-loopback-openai-compatible-fixture",
        realModelServiceTested: false, providerRequestCount: requests.length,
        firstTurnProviderRequestCount, providerRequestsWithSecondPrompt: requests.filter(request => JSON.stringify(request.body).includes(secondPrompt)).length,
        inputEvidence,
        operations, pageErrorCount, completed, cleanupComplete
      }, null, 2)}\n`, { mode: 0o600 });
      if (cleanupError !== undefined) throw new Error("Standalone Web CLI did not confirm all owned resources were retired.");
    }
  });

async function requiredAbsoluteDirectory(name: string): Promise<string> {
  const value = process.env[name]?.trim();
  if (!value || !isAbsolute(value)) throw new Error(`Standalone Web CLI requires an absolute ${name}.`);
  return realpath(value);
}

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}
