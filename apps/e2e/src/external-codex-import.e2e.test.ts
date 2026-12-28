import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { AppServerHost, useCodexHistoryHome } from "@joko/adapter-codex";
import { DeviceKind, MessageRole, OperationMutationSchema, OperationState, ProviderApiCompatibility, ProviderConfigurationSchema, ProviderKind, RunState, sessionHistoryDisplayInput } from "@joko/contracts";
import { expect, it, vi } from "vitest";

import { waitFor } from "./fixture.js";
import { modelMutation, queueRunIdFrom, sendInputMutation, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

const codexExecutable = process.env.JOKO_CODEX_HOSTED_TEST_BINARY;
const originalPrompt = "Preserve the checklist from the original Codex project.";
const originalAnswer = "The original Codex checklist uses the blue folder.";
const originalReply = '<send_user_message_question_reply>\n[{"questionItemId":"folder","question":"Which folder?","answer":"Blue"}]\n</send_user_message_question_reply>';
const nextPrompt = "Continue working from my original checklist.";

it.skipIf(!codexExecutable)("cold-resumes an ordinary external history import on the published Codex App Server", { timeout: 150_000 }, async () => {
  const home = await realpath(homedir());
  const root = await realpath(await mkdtemp(join(home, "joko-codex-external-import-")));
  if (dirname(root) !== home) throw new Error("Unexpected external Codex fixture directory.");
  const sourceHome = join(root, "upstream-codex"), receiverHome = join(root, "owned-codex");
  let fixture: RealPiSystemFixture | undefined;
  try {
    await Promise.all([mkdir(sourceHome), mkdir(receiverHome)]);
    vi.stubEnv("CODEX_HOME", receiverHome);
    const start = (port?: number) => RealPiSystemFixture.start({
      rootDirectory: root, workspaceTrusted: true, codexExecutable: codexExecutable!,
      agentImportSources: { home: root, environment: { CODEX_HOME: sourceHome } },
      ...(port === undefined ? {} : { persistedProviderPort: port })
    });
    fixture = await start();
    const source = await createExternalCodexHistory(sourceHome, fixture.workspaceDirectory);
    const sourceBytes = await readFile(source.path);
    const owner = await fixture.pair("External Codex history owner", DeviceKind.WEB);
    const port = fixture.providerPort;
    const providerRoute = fixture.application.providers!.resolveInferenceRoute("pi", REAL_PI_PROVIDER_ID, REAL_PI_MODEL_ID)!;
    const providerId = "codex-external-history-fixture";
    const provider = create(ProviderConfigurationSchema, { providerId, displayName: "Isolated inference fixture", enabled: true,
      version: { revision: { value: 0n } }, kind: ProviderKind.LOCAL_KEYLESS,
      runtimes: [{ backendId: "codex", endpoint: providerRoute.baseUrl, keyless: true,
        apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, models: [{ modelId: REAL_PI_MODEL_ID,
          displayName: "Isolated inference model" }] }] });
    const configured = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
      payload: { case: "upsertProvider", value: { provider } }
    }));
    expect(configured.state, configured.error?.code).toBe(OperationState.SUCCEEDED);
    expect(fixture.application.providers!.resolveInferenceRoute("codex", providerId, REAL_PI_MODEL_ID)).toMatchObject({
      modelId: REAL_PI_MODEL_ID, api: "openai-completions", baseUrl: providerRoute.baseUrl
    });

    const imports = owner.clients.externalSessionImport;
    const key = `codex:${source.id}`;
    const scan = await imports.scanExternalSessions({ source: "codex", force: true });
    expect(scan.candidates).toMatchObject([{ key, sourceSessionId: source.id, missingDir: false }]);
    const { job: startJob } = await imports.startExternalSessionImport({ requestId: randomUUID(), keys: [key] });
    const requestId = startJob!.requestId;
    const { job } = await waitFor(() => imports.getExternalSessionImportJob({ requestId }), reply => reply.job?.status === "done",
      "the imported Codex history receipt", 35_000);
    expect(job?.items).toMatchObject([{ key, mode: "native", status: "ready", sessionId: expect.any(String) }]);
    const sessionId = job!.items[0]!.sessionId!;
    const binding = fixture.application.store.getSession(sessionId).descriptor.binding;
    expect(binding.nativeSessionId).toBeTruthy();
    expect(binding.nativeSessionId).not.toBe(source.id);
    expect(fixture.providerRequests).toHaveLength(0);
    const selected = await submit(owner.clients.operation, owner.connectionId, modelMutation(sessionId, providerId, REAL_PI_MODEL_ID, "", false));
    expect(selected.state, selected.error?.code).toBe(OperationState.SUCCEEDED);
    const selectedRuntime = fixture.application.sessionHost.getSessionRuntimeControl(sessionId);
    expect(selectedRuntime.effective).toMatchObject({ providerId, modelId: REAL_PI_MODEL_ID });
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
      "the first Codex turn after the cold import restart", 45_000);
    expect(run?.state, JSON.stringify({ code: run?.error?.code, providerRequests: fixture.providerRequests.length })).toBe(RunState.SUCCEEDED);
    expect(fixture.application.store.getSession(sessionId).descriptor.binding.nativeSessionId).toBe(binding.nativeSessionId);
    expect(fixture.providerRequests).toHaveLength(1);
    const request = JSON.stringify(fixture.providerRequests[0]?.body);
    expect(request).toContain(originalPrompt);
    expect(request).toContain(originalAnswer);
    expect(request).toContain(JSON.stringify(originalReply).slice(1, -1));
    expect(request).not.toContain("> Which folder?");
    expect(request).toContain(nextPrompt);
    expect(request).not.toContain("Session handoff · internal context");
    const timeline = await clients.session.listSessionTimeline({ sessionId, limit: 120 });
    expect(timeline.events.flatMap(event => event.payload?.kind.case === "externalHistoryImportBoundary" ? [event.payload.kind.value] : []))
      .toMatchObject([{ finished: false }, { finished: true, nativeSession: true }]);
    expect(timeline.events.filter(event => event.payload?.kind.case === "messageStarted"
      && event.payload.kind.value.userInput?.parts.some(part => part.content.case === "text" && part.content.value === originalPrompt))).toHaveLength(1);
    const replies = timeline.events.flatMap(event => event.payload?.kind.case === "messageStarted"
      && event.payload.kind.value.userInput?.parts.some(part => part.content.case === "text" && part.content.value === originalReply)
      ? [event.payload.kind.value] : []);
    expect(replies).toMatchObject([{ externalCodexImport: true, userInputAccepted: false }]);
    expect(sessionHistoryDisplayInput(replies[0]!)).toMatchObject({ parts: [{ content: { case: "text", value: "> Which folder?\n\nBlue" } }] });
    expect(replies[0]!.userInput?.parts[0]?.content.value).toBe(originalReply);
    expect(timeline.events.some(event => event.payload?.kind.case === "messageStarted" && event.payload.kind.value.userInputAccepted
      && !event.payload.kind.value.externalCodexImport && event.payload.kind.value.userInput?.parts.some(part => part.content.value === nextPrompt))).toBe(true);
    expect(timeline.events.filter(event => event.payload?.kind.case === "messageCompleted" && event.payload.kind.value.role === MessageRole.ASSISTANT
      && event.payload.kind.value.blocks.some(block => block.content.case === "text" && block.content.value === originalAnswer))).toHaveLength(1);
    expect(await readFile(source.path)).toEqual(sourceBytes);
  } finally {
    try { await fixture?.close({ removeRoot: false }); }
    finally { vi.unstubAllEnvs(); await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 }); }
  }
});

async function createExternalCodexHistory(profile: string, workspace: string): Promise<{ id: string; path: string }> {
  let turn = 0;
  const server = createServer((request, response) => {
    request.resume();
    if (request.method !== "POST" || !request.url?.endsWith("/responses")) { response.writeHead(404).end(); return; }
    const id = "external-codex-fixture-response-" + ++turn;
    const events = [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", item: { id: "original-codex-answer-" + turn, type: "message", role: "assistant",
        content: [{ type: "output_text", text: turn === 1 ? originalAnswer : "Blue folder confirmed.", annotations: [] }] } },
      { type: "response.completed", response: { id, usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 } } }
    ];
    response.writeHead(200, { "content-type": "text/event-stream" }).end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  let host: AppServerHost | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The external Codex fixture listener is missing.");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    host = new AppServerHost({ transport: { command: codexExecutable!, cwd: workspace, requestTimeoutMs: 25_000,
      env: useCodexHistoryHome({ PATH: process.env.PATH ?? "", HOME: profile, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) }, profile),
      args: ["app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "remote_plugin",
        "-c", 'model_provider="source-probe"', "-c", 'model_providers.source-probe.name="Native external source"',
        "-c", `model_providers.source-probe.base_url=${JSON.stringify(baseUrl)}`, "-c", 'model_providers.source-probe.wire_api="responses"',
        "-c", "model_providers.source-probe.requires_openai_auth=false", "-c", `chatgpt_base_url=${JSON.stringify(baseUrl)}`] } });
    const started = (await host.request("thread/start", { cwd: workspace, historyMode: "paginated", model: "gpt-6-astra",
      approvalPolicy: "never", sandbox: "read-only" })).value as { thread?: { id?: string; path?: string } };
    const { id, path } = started.thread ?? {};
    if (!id || !path) throw new Error("Codex did not return the original native history path.");
    const completed = new EventEmitter();
    const subscription = await host.subscribe(id, host.generation, { onRequest: async () => undefined, onDisconnect: () => undefined,
      onNotification: (method, params) => { if (method === "turn/completed") completed.emit("turn", params); } });
    try {
      for (const text of [originalPrompt, originalReply]) {
        const terminal = once(completed, "turn", { signal: AbortSignal.timeout(25_000) });
        void terminal.catch(() => undefined);
        await host.request("turn/start", { threadId: id, input: [{ type: "text", text }] });
        expect((await terminal)[0]).toMatchObject({ turn: { status: "completed" } });
      }
    } finally { await subscription.release({ unsubscribe: false }); }
    return { id, path };
  } finally {
    try { await host?.shutdown(); }
    finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }
}
