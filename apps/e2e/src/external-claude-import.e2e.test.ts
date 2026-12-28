import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { DefaultClaudeSdkRuntime, type ClaudeSdkQuery, type ClaudeSdkUserMessage } from "@joko/adapter-claude-code/testing";
import { createDefaultManagedProcessSupervisor } from "@joko/adapter-pi";
import { DeviceKind, MessageRole, OperationMutationSchema, OperationState, ProviderApiCompatibility, ProviderConfigurationSchema, ProviderKind, RunState } from "@joko/contracts";
import { expect, it, vi } from "vitest";

import { waitFor } from "./fixture.js";
import { modelMutation, queueRunIdFrom, sendInputMutation, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

const backendId = "claude-code";
const modelId = "claude-sonnet-4-6";
const originalPrompt = "Record my original Claude handover checklist.";
const originalAnswer = "The original Claude handover uses the amber notebook.";
const nextPrompt = "Continue reviewing the handover from the original history.";

it("cold-resumes an ordinary external history import on the bundled Claude SDK", { timeout: 150_000 }, async () => {
  const home = await realpath(homedir());
  const root = await realpath(await mkdtemp(join(home, "joko-claude-external-import-")));
  if (dirname(root) !== home) throw new Error("Unexpected external Claude fixture directory.");
  const sourceHome = join(root, "upstream-claude"), receiverHome = join(root, "owned-claude");
  let fixture: RealPiSystemFixture | undefined;
  try {
    await Promise.all([mkdir(sourceHome), mkdir(receiverHome)]);
    vi.stubEnv("CLAUDE_CONFIG_DIR", receiverHome);
    const start = (port?: number) => RealPiSystemFixture.start({
      rootDirectory: root, workspaceTrusted: true, enableInternalServer: true, providerApi: "anthropic-messages",
      agentImportSources: { home: root, environment: { CLAUDE_CONFIG_DIR: sourceHome } },
      providerResponder: ({ request }) => ({ kind: "text", text: JSON.stringify(request.body["messages"] ?? []).includes(nextPrompt)
        ? "The isolated Claude continuation received the original handover." : originalAnswer }),
      ...(port === undefined ? {} : { persistedProviderPort: port })
    });
    fixture = await start();
    const loopback = fixture.application.providers!.resolveInferenceRoute("pi", REAL_PI_PROVIDER_ID, REAL_PI_MODEL_ID)!;
    expect(loopback.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    const source = await createExternalClaudeHistory(sourceHome, fixture.workspaceDirectory, loopback.baseUrl);
    const sourceBytes = await readFile(source.path);
    const requestsAfterSource = fixture.providerRequests.length;
    expect(fixture.providerRequests.filter(request => JSON.stringify(request.body["messages"] ?? []).includes(originalPrompt))).toHaveLength(1);

    const owner = await fixture.pair("External Claude history owner", DeviceKind.WEB);
    const port = fixture.providerPort;
    const providerId = "claude-external-history-fixture";
    const provider = create(ProviderConfigurationSchema, { providerId, displayName: "Isolated inference fixture", enabled: true,
      version: { revision: { value: 0n } }, kind: ProviderKind.LOCAL_KEYLESS,
      runtimes: [{ backendId, endpoint: loopback.baseUrl, keyless: true,
        apiCompatibility: ProviderApiCompatibility.ANTHROPIC_MESSAGES, models: [{ modelId,
          displayName: "Isolated inference model", contextWindowTokens: 64_000n, maximumOutputTokens: 4_096n }] }] });
    const configured = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
      payload: { case: "upsertProvider", value: { provider } }
    }));
    expect(configured.state, configured.error?.code).toBe(OperationState.SUCCEEDED);

    const imports = owner.clients.externalSessionImport;
    const key = `claude:${source.id}`;
    const scan = await imports.scanExternalSessions({ source: "claude", force: true });
    expect(scan.candidates).toMatchObject([{ key, sourceSessionId: source.id, missingDir: false }]);
    const { job: startJob } = await imports.startExternalSessionImport({ requestId: randomUUID(), keys: [key] });
    const requestId = startJob!.requestId;
    const { job } = await waitFor(() => imports.getExternalSessionImportJob({ requestId }), reply => reply.job?.status === "done",
      "the imported Claude history receipt", 35_000);
    expect(job?.items).toMatchObject([{ key, mode: "native", status: "ready", sessionId: expect.any(String) }]);
    const sessionId = job!.items[0]!.sessionId!;
    const binding = fixture.application.store.getSession(sessionId).descriptor.binding;
    expect(binding.nativeSessionId).toBeTruthy();
    expect(binding.nativeSessionId).not.toBe(source.id);
    expect(fixture.providerRequests).toHaveLength(requestsAfterSource);
    const selected = await submit(owner.clients.operation, owner.connectionId, modelMutation(sessionId, providerId, modelId, "", false));
    expect(selected.state, JSON.stringify({ code: selected.error?.code, phase: selected.error?.phase, message: selected.error?.message,
      providerRequests: fixture.providerRequests.length - requestsAfterSource })).toBe(OperationState.SUCCEEDED);
    const selectedRuntime = fixture.application.sessionHost.getSessionRuntimeControl(sessionId);
    expect(selectedRuntime.effective).toMatchObject({ providerId, modelId });
    expect(selectedRuntime.pending).toBeUndefined();
    expect(await readFile(source.path)).toEqual(sourceBytes);

    await fixture.close({ removeRoot: false });
    fixture = await start(port);
    const clients = fixture.clients(owner.authKey);
    expect((await clients.externalSessionImport.getExternalSessionImportJob({ requestId })).job).toEqual(job);
    expect(fixture.application.store.getSession(sessionId).descriptor.binding.nativeSessionId).toBe(binding.nativeSessionId);
    const generation = fixture.application.store.getSession(sessionId).descriptor.binding.generation;
    const sent = await submit(clients.operation, owner.connectionId, sendInputMutation(sessionId, BigInt(generation), nextPrompt));
    expect(sent.state, sent.error?.code).toBe(OperationState.SUCCEEDED);
    const runId = queueRunIdFrom(sent);
    const { run } = await waitFor(() => clients.run.getRun({ runId }), reply => [RunState.SUCCEEDED, RunState.FAILED, RunState.ABORTED].some(state => state === reply.run?.state),
      "the first Claude turn after the cold import restart", 45_000);
    expect(run?.state, run?.error?.code).toBe(RunState.SUCCEEDED);
    expect(fixture.application.store.getSession(sessionId).descriptor.binding.nativeSessionId).toBe(binding.nativeSessionId);
    const continued = fixture.providerRequests.map(request => JSON.stringify(request.body["messages"] ?? [])).filter(history => history.includes(nextPrompt));
    expect(continued).toHaveLength(1);
    expect(continued[0]).toContain(originalPrompt);
    expect(continued[0]).toContain(originalAnswer);
    expect(continued[0]).not.toContain("Session handoff · internal context");
    const timeline = await clients.session.listSessionTimeline({ sessionId, limit: 120 });
    expect(timeline.events.flatMap(event => event.payload?.kind.case === "externalHistoryImportBoundary" ? [event.payload.kind.value] : []))
      .toMatchObject([{ finished: false }, { finished: true, nativeSession: true }]);
    expect(timeline.events.filter(event => event.payload?.kind.case === "messageStarted"
      && event.payload.kind.value.userInput?.parts.some(part => part.content.case === "text" && part.content.value === originalPrompt))).toHaveLength(1);
    expect(timeline.events.filter(event => event.payload?.kind.case === "messageCompleted" && event.payload.kind.value.role === MessageRole.ASSISTANT
      && event.payload.kind.value.blocks.some(block => block.content.case === "text" && block.content.value === originalAnswer))).toHaveLength(1);
    expect(await readFile(source.path)).toEqual(sourceBytes);
  } finally {
    try { await fixture?.close({ removeRoot: false }); }
    finally { vi.unstubAllEnvs(); await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 }); }
  }
});

async function createExternalClaudeHistory(profile: string, workspace: string, baseUrl: string): Promise<{ id: string; path: string }> {
  const runtime = new DefaultClaudeSdkRuntime({ processOwner: { rootDirectory: join(profile, "owners"), instanceId: "external-claude-origin",
    generation: 1, recoverStale: false, supervisor: createDefaultManagedProcessSupervisor() } });
  const abortController = new AbortController();
  const deadline = setTimeout(() => abortController.abort(), 30_000);
  let query: ClaudeSdkQuery | undefined;
  try {
    async function* input(): AsyncIterable<ClaudeSdkUserMessage> {
      yield { type: "user", message: { role: "user", content: originalPrompt }, parent_tool_use_id: null, origin: { kind: "human" }, uuid: randomUUID() };
    }
    query = await runtime.query({ prompt: input(), options: { abortController, additionalDirectories: [], allowDangerouslySkipPermissions: false,
      async canUseTool() { return { behavior: "deny", message: "The source fixture only writes its native transcript." }; }, cwd: workspace,
      env: { PATH: process.env.PATH ?? "", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: profile, USERPROFILE: profile,
        CLAUDE_CONFIG_DIR: profile, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "isolated-claude-origin-fixture",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", NO_PROXY: "localhost,127.0.0.1" },
      model: modelId, includePartialMessages: true, permissionMode: "default", persistSession: true, settingSources: [],
      systemPrompt: { type: "preset", preset: "claude_code" }, tools: [] } });
    for await (const event of query) {
      if (!event || typeof event !== "object" || !("type" in event) || event.type !== "result") continue;
      expect(event).toMatchObject({ subtype: "success", session_id: expect.stringMatching(/^[0-9a-f-]{36}$/u) });
      if (!("session_id" in event) || typeof event.session_id !== "string") throw new Error("The bundled CLI did not expose a native Session identity.");
      const id = event.session_id;
      const projects = join(profile, "projects");
      const matches = (await readdir(projects, { recursive: true })).filter(path => basename(path) === `${id}.jsonl`);
      expect(matches).toHaveLength(1);
      return { id, path: join(projects, matches[0]!) };
    }
    throw new Error("The bundled CLI did not return the original native history.");
  } finally {
    clearTimeout(deadline);
    try { if (query) await runtime.retireQuery(query, 5_000); }
    finally { await runtime.closeSessionOperations(); }
  }
}
