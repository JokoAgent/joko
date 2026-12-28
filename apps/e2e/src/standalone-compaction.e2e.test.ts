import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ANSWER_DELIVERY_PROMPT } from "@joko/contracts";
import type { ClaudeSdkQuery, ClaudeSdkQueryParams } from "@joko/adapter-claude-code";
import { expect, it, vi } from "vitest";
import { REAL_PI_MODEL_ID, REAL_PI_RESPONSE_TEXT, RealPiSystemFixture } from "./real-pi-fixture.js";

it.each(["pi", "claude-code"])("adopts the standalone profile threshold in the actual %s task runtime", { timeout: 100_000 }, async backendId => {
  const { readStandaloneProfile } = await import(new URL("../../orchestrator/src/standalone-profile.ts", import.meta.url).href);
  const { executeStandaloneTask } = await import(new URL("../../orchestrator/src/standalone-task.ts", import.meta.url).href);
  const { standaloneSessionInstructions } = await import(new URL("../../orchestrator/src/standalone-profile-prompt.ts", import.meta.url).href);
  const pi = await import(new URL("../../../packages/adapter-pi/src/working-context.ts", import.meta.url).href);
  const claude = await import(new URL("../../../packages/adapter-claude-code/src/sdk-runtime.ts", import.meta.url).href);
  const piWrite = vi.spyOn(pi, "writePiWorkingContext");
  const confirmedModes: string[] = [];
  const originalQuery = claude.DefaultClaudeSdkRuntime.prototype.query;
  const claudeQuery = vi.spyOn(claude.DefaultClaudeSdkRuntime.prototype, "query").mockImplementation(async function (this: unknown, params: unknown) {
    const query: ClaudeSdkQuery = await originalQuery.call(this, params as ClaudeSdkQueryParams);
    const setMode = query.setPermissionMode.bind(query);
    query.setPermissionMode = async mode => {
      await setMode(mode);
      confirmedModes.push(mode);
    };
    return query;
  });
  const isPi = backendId === "pi";
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, standaloneRuntime: true,
    providerApi: isPi ? "openai-completions" : "anthropic-messages", providerResponder: ({ request, requestNumber }) => {
      if (isPi && requestNumber === 1) {
        const tools = request.body.tools as { function?: { name?: string } }[];
        const name = tools.find(tool => tool.function?.name?.endsWith("memory_list"))?.function?.name;
        if (name) return { kind: "tool", name, arguments: {}, callId: "private-profile-memory-list" };
      }
      return { kind: "text", text: REAL_PI_RESPONSE_TEXT };
    } });
  try {
    const providerId = "standalone-pct", capacity = 32768, percent = isPi ? 73 : 73.6;
    const provider = { providerId, displayName: "Standalone model threshold", runtimes: [{ backendId,
      endpoint: `http://127.0.0.1:${fixture.providerPort}/v1`, apiKeyEnvironment: "FIXTURE_INFERENCE_KEY",
      apiCompatibility: isPi ? "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS" : "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES",
      models: [{ modelId: REAL_PI_MODEL_ID, contextWindowTokens: String(capacity), maximumOutputTokens: "1024" }] }] };
    const file = join(fixture.rootDirectory, "threshold.json");
    const operatorPrompt = "Apply the operator's standalone prompt before the workspace instructions.";
    const systemPromptDigest = createHash("sha256").update(operatorPrompt).digest("hex");
    await writeFile(join(fixture.rootDirectory, "instructions.md"), operatorPrompt);
    const read = async (compaction?: object) => {
      await writeFile(file, JSON.stringify({ schemaVersion: 1, provider, compaction, ...(isPi ? {} : { planMode: true }), makerMemory: isPi, nativeMemory: true,
        systemPromptFile: "instructions.md", expectedSystemPromptDigest: systemPromptDigest }));
      return readStandaloneProfile(file, REAL_PI_MODEL_ID, "cred_standalone_threshold");
    };
    const unconfigured = await read(), disabled = await read({ enabled: false });
    expect(unconfigured.compaction).toBeUndefined();
    expect(disabled.compaction).toEqual({ enabled: false });
    for (const thresholdPct of [49, 96, ...(isPi ? [62.5] : [])]) await expect(read({ enabled: true, thresholdPct })).rejects.toThrow();
    if (isPi) {
      const codex = { ...provider, runtimes: [{ ...provider.runtimes[0], backendId: "codex", models: [{ modelId: REAL_PI_MODEL_ID }] }] };
      await writeFile(file, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, provider: codex, compaction: { enabled: true, thresholdPct: 80 } }));
      expect((await readStandaloneProfile(file)).compaction).toEqual({ enabled: true, thresholdPct: 80 });
      await writeFile(file, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, provider: codex, compaction: { enabled: true, thresholdPct: 62.5 } }));
      expect((await readStandaloneProfile(file)).compaction).toEqual({ enabled: true, thresholdPct: 62.5 });
      await writeFile(file, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, provider: codex, compaction: { enabled: true, thresholdPct: 95.1 } }));
      await expect(readStandaloneProfile(file)).rejects.toThrow();
      await writeFile(file, JSON.stringify({ schemaVersion: 1, makerMemory: false, nativeMemory: false, provider: codex, compaction: { enabled: false } }));
      expect((await readStandaloneProfile(file)).backendId).toBe("codex");
    }
    const selected = await read({ enabled: true, thresholdPct: percent });
    expect(selected.profileDigest).not.toBe(unconfigured.profileDigest);
    expect(selected.profileDigest).not.toBe(disabled.profileDigest);
    const workspace = fixture.application.config.workspace;
    const approvals: { sessionId: string; runId: string; attemptId: string; serverId: string; toolName: string }[] = [];
    const { result } = await executeStandaloneTask(fixture.application, workspace.id + (isPi ? "" : ":" + backendId),
      selected.profile, REAL_PI_MODEL_ID, "private-standalone-key", { turns: [{ text: "Report the marker.", attachments: [] }],
        maximumBytes: 1024, ...standaloneSessionInstructions(selected.systemPrompt), piProjectSkills: false, trial: undefined, profileDigest: selected.profileDigest,
        projectContext: { status: "disabled" }, compaction: selected.compaction, memory: selected.memory, planMode: selected.planMode, agentVersion: "", openOutput: async () => {},
        askMcp: async (display: string, choices: readonly string[]) => {
          const item = JSON.parse(display);
          expect(item).toMatchObject({ serverId: "joko_memory", toolName: "memory_list" });
          expect(choices).toContain("allow");
          approvals.push(item);
          return "allow";
        }
      }, 45_000, new AbortController().signal, JSON.stringify);
    expect(result).toMatchObject({ status: "completed", backendId, providerId, compaction: { status: "configured", requestedPercent: percent,
      thresholdPercent: Math.round(percent) }, turns: [{ state: "completed", text: REAL_PI_RESPONSE_TEXT }] });
    const expectedHostDigest = createHash("sha256").update(ANSWER_DELIVERY_PROMPT).digest("hex");
    expect(result.hostInstructionsDigest).toBe(expectedHostDigest);
    expect(result.memory).toEqual({ status: "configured", makerEnabled: isPi, requestedBackendMemory: true, backendKind: isPi ? "compaction-digest" : "native-auto-memory",
      effectiveBackendMemory: true });
    expect(result.systemPromptDigest).toBe(systemPromptDigest);
    expect(JSON.stringify(result)).not.toContain(operatorPrompt);
    const sent = fixture.providerRequests.filter(request => request.body.model === REAL_PI_MODEL_ID).map(request => JSON.stringify(request.body));
    const serializedHost = JSON.stringify(ANSWER_DELIVERY_PROMPT).slice(1, -1);
    expect(sent.map(body => ({ operator: body.includes(operatorPrompt), host: body.includes(serializedHost) })))
      .toContainEqual({ operator: true, host: true });
    expect(sent.some(body => body.includes("# Maker Memory"))).toBe(isPi);
    expect(sent.some(body => body.includes("memory_list"))).toBe(isPi);
    if (isPi) {
      expect(approvals).toMatchObject([{ sessionId: result.sessionId, runId: result.turns[0].runId, attemptId: result.turns[0].attemptId }]);
      const responses = fixture.providerRequests.flatMap(request => request.body.messages as { role: string; tool_call_id?: string; content?: string }[]);
      const tool = responses.find(message => message.role === "tool" && message.tool_call_id === "private-profile-memory-list");
      expect(tool?.content).toContain('"entries"');
      const observed = piWrite.mock.calls.find(([, route]) => {
        const model = route as { providerId: string; modelId: string };
        return model.providerId === providerId && model.modelId === REAL_PI_MODEL_ID;
      });
      expect(observed).toEqual([expect.any(String), { providerId, modelId: REAL_PI_MODEL_ID }, capacity, capacity, percent]);
      const settings = JSON.parse(await readFile(join(observed![0] as string, "settings.json"), "utf8"));
      expect(settings.compaction.reserveTokens).toBe(capacity - Math.floor(capacity * percent / 100));
    } else {
      expect(confirmedModes).toContain("plan");
      expect(result).toMatchObject({ permissionMode: "ask", planMode: true });
      const queries = claudeQuery.mock.calls.map(([query]) => (query as { options: { model?: string; env: Record<string, string>; systemPrompt: { append?: string };
        settings?: { autoMemoryEnabled?: boolean; autoDreamEnabled?: boolean } } }).options);
      const observed = queries.find(options => options.model === REAL_PI_MODEL_ID);
      expect(Number(observed?.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE)).toBeCloseTo(Math.round(percent) * capacity / 100_000);
      expect(observed?.systemPrompt.append).toContain(operatorPrompt);
      expect(observed?.systemPrompt.append).toContain(ANSWER_DELIVERY_PROMPT);
      expect(observed?.settings).toMatchObject({ autoMemoryEnabled: true, autoDreamEnabled: true });
    }
  } finally { piWrite.mockRestore(); claudeQuery.mockRestore(); await fixture.close(); }
});
