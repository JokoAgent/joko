import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ProviderKind } from "@joko/contracts";
import { expect, it } from "vitest";
import { REAL_PI_MODEL_ID, REAL_PI_RESPONSE_TEXT, RealPiSystemFixture, startLocalProvider, type CapturedProviderRequest } from "./real-pi-fixture.js";
import { standaloneCliEntry } from "./standalone-web-cli-fixture.js";

const providerId = "standalone-keyless-pi";
const text = "Answer this request using the chosen local model.";

function expectPrivatePiTools(request: CapturedProviderRequest, makerMemory: boolean) {
  const tools = request.body.tools as { function: { name: string } }[];
  const names = tools.map(tool => tool.function.name);
  expect(names).toContain("read");
  expect(names.includes("mcp__joko_memory__memory_list")).toBe(makerMemory);
  expect(names.filter(name => name.startsWith("mcp__") && !name.startsWith("mcp__joko_memory__"))).toEqual([]);
  expect(names).not.toContain("schedule_create");
  expect(names).not.toContain("interactive_card");
}

it("runs the explicit standalone keyless Pi Provider through its original owner without uploading an inference credential", { timeout: 100_000 }, async () => {
  const { readStandaloneProfile, standaloneApiKey } = await import(new URL("../../orchestrator/src/standalone-profile.ts", import.meta.url).href);
  const { executeStandaloneTask } = await import(new URL("../../orchestrator/src/standalone-task.ts", import.meta.url).href);
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, standaloneRuntime: true,
    providerUsage: { promptTokens: 1000, completionTokens: 250 } });
  try {
    const file = join(fixture.rootDirectory, "local-provider.json");
    const runtime = { backendId: "pi", keyless: true, apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS",
      endpoint: `http://127.0.0.1:${fixture.providerPort}/v1`, models: [{ modelId: REAL_PI_MODEL_ID, contextWindowTokens: "16384", maximumOutputTokens: "1024",
        inputCostMicrosPerMillion: "10000000", outputCostMicrosPerMillion: "20000000" }] };
    const profile = async (changes: object = {}) => {
      await writeFile(file, JSON.stringify({ providerId, displayName: "Local model", runtimes: [{ ...runtime, ...changes }] }));
      return readStandaloneProfile(file, REAL_PI_MODEL_ID, "cred_unused_by_keyless");
    };
    for (const changes of [{ backendId: "codex" }, { backendId: "claude-code" }, { apiKeyEnvironment: "AMBIENT_PROVIDER_KEY" },
      { credentialReferenceId: "cred_someone_else" }, { authHeader: true }, { credentialOrigin: new URL(runtime.endpoint).origin },
      { headers: [{ headerName: "X-Access-Key", environmentName: "ACCESS_KEY", credentialReferenceId: "cred_other" }] },
      { endpoint: "http://insecure.example/v1" }, { models: [{ ...runtime.models[0], endpoint: "https://different.example/v1" }] }]) {
      await expect(profile(changes)).rejects.toThrow();
    }
    const selected = await profile();
    expect(selected.profile).toMatchObject({ kind: ProviderKind.LOCAL_KEYLESS, runtimes: [{ keyless: true, apiKeyEnvironment: "", credentialReferenceId: "" }] });
    expect(standaloneApiKey(selected.profile)).toBeUndefined();
    const workspace = fixture.application.config.workspace;
    const { result } = await executeStandaloneTask(fixture.application, workspace.id, selected.profile, REAL_PI_MODEL_ID, undefined, {
      turns: [text, "Confirm the same local route is still selected."].map(text => ({ text, attachments: [] })), maximumBytes: 1024, prompt: undefined, piProjectSkills: false, memory: selected.memory, trial: undefined,
      profileDigest: selected.profileDigest, projectContext: { status: "disabled" }, agentVersion: "", openOutput: async () => {}
    }, 40_000, new AbortController().signal, JSON.stringify);
    expect(result).toMatchObject({ backendId: "pi", status: "completed", inputTokens: 2000, outputTokens: 500, cacheTokens: 0,
      costUsd: 0.03, costEstimated: true, costEvidence: { reportedUsd: null, estimatedUsd: 0.03 }, usageStatus: "PARTIAL" });
    expect(result.turns).toHaveLength(2);
    for (const turn of result.turns) expect(turn).toMatchObject({ text: REAL_PI_RESPONSE_TEXT, attemptId: expect.any(String) });
    expect(result.turns[0].attemptId).not.toBe(result.turns[1].attemptId);
    expect(result).not.toHaveProperty("trialAttemptId");
    expect(result).not.toHaveProperty("reward");
    expect(result).not.toHaveProperty("resultClass");
    expect(result.memory).toEqual({ status: "configured", makerEnabled: false, requestedBackendMemory: false,
      backendKind: "compaction-digest", effectiveBackendMemory: false });
    expect(fixture.application.credentials?.list({ providerId })).toEqual([]);
    expect(fixture.providerRequests).toHaveLength(2);
    for (const request of fixture.providerRequests) {
      expectPrivatePiTools(request, false);
      expect(request).toMatchObject({ url: "/v1/chat/completions", body: { model: REAL_PI_MODEL_ID } });
      expect(request.headers.authorization).toBe("Bearer joko-local-provider");
      expect(request.headers["x-api-key"]).toBeUndefined();
    }
  } finally { await fixture.close(); }
});

it.skipIf(process.env.JOKO_STANDALONE_WEB_CLI !== "1" || process.platform !== "linux" || process.arch !== "x64")(
  "selects a keyless Pi profile with the installed command and runs its native HTTP request", { timeout: 120_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-keyless-")));
    const requests: CapturedProviderRequest[] = [];
    const server = await startLocalProvider(requests, undefined, undefined, [], () => ({ kind: "text", text: REAL_PI_RESPONSE_TEXT }));
    try {
      const staged = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim();
      const entry = staged || standaloneCliEntry;
      const loader = staged ? [] : ["--import", import.meta.resolve("tsx"), entry];
      const ambient = "ambient-key-must-never-be-sent";
      const invoke = async (...args: string[]) => JSON.parse((await promisify(execFile)(staged || process.execPath, [...loader, ...args], {
        cwd: root, timeout: 60_000, encoding: "utf8", env: { PATH: process.env.PATH, OPENAI_API_KEY: ambient, JOKO_DATA_DIR: join(root, "service") }
      })).stdout);
      const route = ["profile", "generate", "--manifest", join(dirname(entry), "standalone-manifest.json"), "--backend", "pi", "--provider", providerId,
        "--model", REAL_PI_MODEL_ID, "--base-url", `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, "--api", "openai-completions",
        "--context-limit", "16384", "--max-output-tokens", "1024", "--output", "profile.json"];
      await expect(invoke(...route)).rejects.toMatchObject({ code: 1 });
      await expect(invoke(...route, "--keyless", "--api-key-env-var", "OPENAI_API_KEY")).rejects.toMatchObject({ code: 1 });
      await expect(stat(join(root, "profile.json"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await invoke(...route, "--keyless")).toMatchObject({ ok: true, backendId: "pi" });
      expect(await invoke("doctor", "--profile", "profile.json")).toMatchObject({ ok: true, requiredCredentialSource: "none", checks: { authEnvironment: false } });
      expect(await invoke("compatibility-report", "--profile", "profile.json")).toMatchObject({ requiredCredentialSource: "none", makerMemory: false, nativeMemory: false });
      const result = await invoke("run-task", "--profile", "profile.json", "--task", text, "--output-dir", "result", "--timeout-ms", "40000");
      expect(JSON.parse(await readFile(join(root, "result", "result.json"), "utf8"))).toEqual(result);
      expect(result.durationMs).toBeGreaterThan(0);
      expect(result).toMatchObject({ inputTokens: 7, outputTokens: 3, cacheTokens: 0 });
      expect(result).not.toHaveProperty("resultClass");
      expect(result).not.toHaveProperty("trialAttemptId");
      expect(result).toMatchObject({ status: "completed", backendId: "pi", turns: [{ state: "completed", text: REAL_PI_RESPONSE_TEXT }],
        memory: { status: "configured", makerEnabled: false, requestedBackendMemory: false, backendKind: "compaction-digest", effectiveBackendMemory: false } });
      expect(JSON.stringify(requests[0]!.body)).not.toContain("memory_list");
      expect(requests).toHaveLength(1);
      expect(requests[0]!.headers.authorization).toBe("Bearer joko-local-provider");
      expect(JSON.stringify({ requests, result })).not.toContain(ambient);
      await expect(stat(join(root, "service"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
  });

it.skipIf(process.env.JOKO_STANDALONE_WEB_CLI !== "1" || process.platform !== "linux" || process.arch !== "x64")(
  "confirms the original private Maker Memory request in the installed Pi terminal", { timeout: 150_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-standalone-memory-cli-")));
    const requests: CapturedProviderRequest[] = [];
    const server = await startLocalProvider(requests, undefined, undefined, [], ({ request }) => {
      const messages = request.body.messages as { role: string }[];
      if (messages.some(message => message.role === "tool")) return { kind: "text", text: REAL_PI_RESPONSE_TEXT };
      return { kind: "tool", name: "mcp__joko_memory__memory_list", arguments: {}, callId: "private-profile-memory-list" };
    });
    try {
      const staged = process.env.JOKO_STANDALONE_ORCHESTRATOR_ENTRY?.trim(), entry = staged || standaloneCliEntry;
      const loader = staged ? [] : ["--import", import.meta.resolve("tsx"), entry];
      const invoke = (...args: string[]) => promisify(execFile)(staged || process.execPath, [...loader, ...args], {
        cwd: root, timeout: 70_000, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, JOKO_DATA_DIR: join(root, "regular-service") }
      });
      await invoke("profile", "generate", "--manifest", join(dirname(entry), "standalone-manifest.json"), "--backend", "pi", "--provider", providerId,
        "--model", REAL_PI_MODEL_ID, "--base-url", `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, "--api", "openai-completions",
        "--keyless", "--context-limit", "16384", "--max-output-tokens", "1024", "--features", "makerMemory,nativeMemory", "--output", "profile.json");
      const run = ["run-task", "--profile", "profile.json", "--trust-workspace", "--task", "List this project's private memory.", "--timeout-ms", "45000"];
      await expect(invoke(...run, "--output-dir", "waiting")).rejects.toMatchObject({ code: 1 });
      const waiting = JSON.parse(await readFile(join(root, "waiting", "result.json"), "utf8"));
      expect(waiting).toMatchObject({ status: "action-required" });
      expect(requests.some(req => (req.body.messages as { role: string }[]).some(message => message.role === "tool"))).toBe(false);
      const approved = invoke(...run, "--interactive", "--output-dir", "approved");
      let prompt = "", answered = false;
      approved.child.stderr!.on("data", (chunk: string | Buffer) => {
        prompt += chunk.toString();
        if (!answered && prompt.includes("for this call: ")) {
          answered = true;
          approved.child.stdin!.end("allow\n");
        }
      });
      const result = JSON.parse((await approved).stdout);
      expect(result).toMatchObject({ status: "completed", memory: { status: "configured", makerEnabled: true, backendKind: "compaction-digest",
        effectiveBackendMemory: true }, turns: [{ state: "completed", text: REAL_PI_RESPONSE_TEXT }] });
      expect(result.sessionId).not.toBe(waiting.sessionId);
      for (const id of ["joko_memory", "memory_list", result.sessionId, result.turns[0].attemptId]) expect(prompt).toContain(id);
      expect(JSON.parse(await readFile(join(root, "approved", "result.json"), "utf8"))).toEqual(result);
      for (const request of requests) expectPrivatePiTools(request, true);
      const messages = requests.flatMap(req => req.body.messages as { role: string; content?: string }[]);
      expect(messages.find(message => message.role === "tool")?.content).toContain('"entries"');
      await expect(stat(join(root, "regular-service"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
  });
