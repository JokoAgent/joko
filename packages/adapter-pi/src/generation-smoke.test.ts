import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { access, link, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AddressInfo } from "node:net";
import type { AdapterContext, BlobRef, EventPayload, NativeSessionBinding, SessionTreeNode, TargetDescriptor } from "@joko/core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createCommandConcurrencyGate } from "@joko/runtime-governance";
import { describe, expect, it, vi } from "vitest";
import { createPiAdapter } from "./adapter.js";
import { mkdtemp } from "./test-paths.js";

describe("real Pi managed generation smoke", () => {
  it("restores the switched Pi reasoning level on the original session and sends its native value", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-switch-effort-"));
    const workspaceRoot = join(root, "workspace");
    await mkdir(workspaceRoot);
    const fixture = await startGatedCompletionServer(0);
    const providerId = "continuation-provider", modelId = "continuation-model";
    const adapter = createPiAdapter({
      agentHome: join(root, "home"), sessionRoot: join(root, "sessions"),
      providers: [{
        id: providerId, baseUrl: `http://127.0.0.1:${(fixture.server.address() as AddressInfo).port}/v1`,
        api: "openai-completions", keyless: true,
        models: [
          { id: "source", reasoning: true, contextWindow: 16_384, maxTokens: 1_024 },
          { id: modelId, reasoning: true, contextWindow: 16_384, maxTokens: 1_024, defaultEffort: "high",
            thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
            compat: { supportsReasoningEffort: true } }
        ]
      }]
    });
    const target: TargetDescriptor = { id: "switch-effort", backendId: adapter.id, displayName: "Switch effort", workspaceRoot, managed: true, trusted: false };
    const sink = new EventSink(), context = smokeContext(target, 1, sink);
    const send = async (bound: AdapterContext, ordinal: number) => {
      await adapter.send({ text: "Reply " + ordinal, images: [], files: [], mentions: [], disposition: "prompt" }, bound);
      await sink.waitForDone(ordinal);
    };
    try {
      const binding = await adapter.createSession({ target, providerId, modelId: "source", effort: "off", fastMode: false, permissionMode: "ask" }, context);
      const bound = { ...context, binding };
      await adapter.setModel(providerId, modelId, bound);
      expect(await adapter.getState(bound)).toMatchObject({ sessionId: binding.nativeSessionId, thinkingLevel: "off" });
      await send(bound, 1);
      await adapter.setModel(providerId, "source", bound);
      await adapter.setEffort("minimal", bound);
      await adapter.setModel(providerId, modelId, bound);
      expect(await adapter.getState(bound)).toMatchObject({ sessionId: binding.nativeSessionId, thinkingLevel: "high" });
      await send(bound, 2);
      await adapter.closeSession(binding, bound);
      const next = { ...bound, generation: 2 };
      const resumed = await adapter.resumeSession(binding, next);
      expect(resumed).toMatchObject({ providerId, modelId, effort: "high", binding: { nativeSessionId: binding.nativeSessionId } });
      await send({ ...next, binding: resumed.binding }, 3);
      expect(fixture.requests.map(body => [body["model"], body["reasoning_effort"]])).toEqual([
        [modelId, "none"], [modelId, "high"], [modelId, "high"]
      ]);
    } finally {
      fixture.releaseResponse();
      await adapter.dispose().catch(() => undefined);
      await closeServer(fixture.server);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("adopts a saved same-origin Messages path on the original idle task before its next prompt", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-real-pi-endpoint-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const modelId = "endpoint-model";
    const apiKey = "fixture-messages-key";
    const requests: Array<{ readonly path: string; readonly body: string; readonly authorized: boolean }> = [];
    const server = createServer(async (request, response) => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (request.method !== "POST" || !["/old/v1/messages", "/saved/v1/messages"].includes(path)) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push({ path, body: Buffer.concat(chunks).toString("utf8"), authorized: request.headers["x-api-key"] === apiKey });
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const events = [
        { type: "message_start", message: { id: `message-${requests.length}`, type: "message", role: "assistant", content: [],
          model: modelId, stop_reason: null, stop_sequence: null, usage: { input_tokens: 4, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `Reply via ${path}` } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: "message_stop" }
      ];
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const provider = (path: string) => ({ id: "endpoint-fixture", baseUrl: `${origin}${path}`, api: "anthropic-messages" as const,
      apiKeyEnv: "JOKO_FIXTURE_MESSAGES_KEY", models: [{ id: modelId, contextWindow: 16_384, maxTokens: 1_024 }] });
    const environment = { JOKO_FIXTURE_MESSAGES_KEY: apiKey };
    const adapter = createPiAdapter({ agentHome: join(root, "initial"), sessionRoot: join(root, "sessions"),
      providers: [provider("/old")], environment, canRefreshIdleModelEndpoint: sessionId => sessionId === "idle-endpoint" });
    const target: TargetDescriptor = { id: "endpoint-target", backendId: adapter.id, displayName: "Endpoint fixture", workspaceRoot: workspace, managed: true, trusted: false };
    const sink = new EventSink(), queuedSink = new EventSink();
    const context = { ...smokeContext(target, 1, sink), sessionId: "idle-endpoint", resolveModelWorkingContext: () => 12_000 };
    const queuedContext = { ...smokeContext(target, 1, queuedSink), sessionId: "already-queued" };
    const create = { target, providerId: "endpoint-fixture", modelId, fastMode: false, permissionMode: "ask" as const };
    const send = (text: string, bound: AdapterContext) => adapter.send({ text, images: [], files: [], mentions: [], disposition: "prompt" }, bound);
    try {
      expect((await adapter.describe()).version).toBe("1.5.2");
      const binding = await adapter.createSession(create, context);
      const queuedBinding = await adapter.createSession(create, queuedContext);
      const bound = { ...context, binding };
      await send("Original task input", bound);
      await sink.waitForDone(1);
      await adapter.updateManagedGeneration({ agentHome: join(root, "saved"), providers: [provider("/saved")], environment });
      expect((await adapter.getState(bound)).model?.baseUrl).toBe(`${origin}/old`);
      await send("Previously queued input", { ...queuedContext, binding: queuedBinding });
      await queuedSink.waitForDone(1);
      await send("New task input after settings save", bound);
      await sink.waitForDone(2);
      expect(requests.map(({ path, authorized }) => [path, authorized])).toEqual([
        ["/old/v1/messages", true], ["/old/v1/messages", true], ["/saved/v1/messages", true]
      ]);
      expect(requests[2]!.body).toContain("Original task input");
      expect(requests[2]!.body).toContain("New task input after settings save");
      expect(await adapter.getState(bound)).toMatchObject({ sessionId: binding.nativeSessionId,
        model: { provider: "endpoint-fixture", id: modelId, baseUrl: `${origin}/saved` } });
      expect(sink.text).toContain("Reply via /saved/v1/messages");
    } finally {
      await adapter.dispose().catch(() => undefined);
      await closeServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rechecks the approved command policy after waiting for capacity", { timeout: 45_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-real-pi-command-policy-"));
    const home = join(directory, "home");
    const workspace = join(directory, "workspace");
    await Promise.all([mkdir(home), mkdir(workspace)]);
    const toolName = process.platform === "win32" ? "powershell" : "bash";
    const command = toolName === "powershell"
      ? "Set-Content -LiteralPath stale-executed.txt -Value stale"
      : "printf stale > stale-executed.txt";
    const server = await startOpenAiCompatibleServer([{ command, toolName }]);
    const address = server.address() as AddressInfo;
    const gate = createCommandConcurrencyGate({ readMaximum: () => 1 });
    const adapter = createPiAdapter({ agentHome: home, sessionRoot: home, settings: { defaultTools: [toolName] },
      includeManagedSubagentTools: () => false, commandConcurrencyGate: gate,
      providers: [{ id: "smoke", baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", keyless: true,
        models: [{ id: "smoke-model", contextWindow: 16_384, maxTokens: 1_024 }] }] });
    const target: TargetDescriptor = { id: "command-policy-target", backendId: "pi", displayName: "Command policy fixture",
      workspaceRoot: workspace, managed: true, trusted: false };
    const sink = new EventSink();
    const context = { ...smokeContext(target, 1, sink), sessionId: "command-policy-session" };
    try {
      await gate.acquire({ sessionId: "separate-session", commandId: "occupied" });
      const binding = await adapter.createSession({ target, providerId: "smoke", modelId: "smoke-model",
        fastMode: false, permissionMode: "bypassPermissions" }, context);
      const bound = { ...context, binding };
      await adapter.send({ text: "execute the scripted command", images: [], files: [], mentions: [], disposition: "prompt" }, bound);
      await vi.waitFor(() => expect(gate.snapshot()).toEqual({ running: 1, queued: 1 }), { timeout: 10_000 });
      await adapter.setPermissionMode("ask", bound);
      gate.release("occupied", "fixture_released");
      await sink.waitForDone(1);
      await expect(access(join(workspace, "stale-executed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(sink.events).toContainEqual(expect.objectContaining({ type: "tool_result", name: toolName, isError: true,
        output: expect.stringContaining("policy changed") }));
      expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
    } finally {
      gate.close();
      await adapter.dispose().catch(() => undefined);
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("isolates real PowerShell tools and enforces their command gate and timeout", { timeout: 45_000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-real-pi-powershell-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-real-pi-powershell-workspace-"));
    const command = `& '${process.execPath.replaceAll("'", "''")}' './isolation.mjs'`;
    await writeFile(join(workspace, "isolation.mjs"), [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('isolated-environment.json', JSON.stringify({",
      "  provider: process.env.PROVIDER_API_KEY, proxy: process.env.JOKO_PROVIDER_PROXY_URL,",
      "  internal: process.env.JOKO_PI_MCP_TOKEN, runtime: process.env.JOKO_PI_TEST_PRIVATE,",
      "  session: process.env.PI_SESSION_FILE, visible: process.env.JOKO_VISIBLE_FIXTURE",
      "}));"
    ].join("\n"));
    const server = await startOpenAiCompatibleServer([
      { command, timeout: 1_800.001 }, { command }
    ]);
    const address = server.address() as AddressInfo;
    const gate = createCommandConcurrencyGate({ readMaximum: () => 1 });
    const acquire = vi.spyOn(gate, "acquire");
    const adapter = createPiAdapter({
      agentHome: home, sessionRoot: home, settings: { defaultTools: ["powershell"] }, commandConcurrencyGate: gate,
      mcpBridge: { endpoint: `http://127.0.0.1:${address.port}/internal/mcp`, token: "synthetic-internal-bridge-token", tools: [] },
      environment: { PROVIDER_API_KEY: "synthetic-provider-key", JOKO_PROVIDER_PROXY_URL: "synthetic-proxy-credential",
        JOKO_PI_TEST_PRIVATE: "synthetic-runtime-key", JOKO_VISIBLE_FIXTURE: "visible" },
      secretEnvironmentNames: ["JOKO_PROVIDER_PROXY_URL"],
      providers: [{ id: "smoke", baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", keyless: true,
        models: [{ id: "smoke-model", contextWindow: 16_384, maxTokens: 1_024 }] }]
    });
    const target: TargetDescriptor = { id: "powershell-target", backendId: "pi", displayName: "PowerShell isolation",
      workspaceRoot: workspace, managed: true, trusted: false };
    const sink = new EventSink();
    const context = { ...smokeContext(target, 1, sink), sessionId: "powershell-session" };
    try {
      const binding = await adapter.createSession({ target, providerId: "smoke", modelId: "smoke-model",
        fastMode: false, permissionMode: "bypassPermissions" }, context);
      await adapter.send({ text: "inspect synthetic environment", images: [], files: [], mentions: [], disposition: "prompt" }, { ...context, binding });
      await sink.waitForDone(1);
      expect(JSON.parse(await readFile(join(workspace, "isolated-environment.json"), "utf8")))
        .toEqual({ visible: "visible" });
      expect(acquire).toHaveBeenCalledOnce();
      expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
      expect(JSON.stringify(sink.events)).not.toContain("synthetic-provider-key");
      expect(JSON.stringify(sink.events)).not.toContain("synthetic-proxy-credential");
      expect(JSON.stringify(sink.events)).not.toContain("synthetic-internal-bridge-token");
    } finally {
      acquire.mockRestore();
      await adapter.dispose().catch(() => undefined);
      gate.close();
      await closeServer(server);
    }
  });

  it("persists a detached native start and reopens it without the source conversation or a model request", { timeout: 45_000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-real-pi-start-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-real-pi-start-workspace-"));
    const sessions = join(home, "sessions");
    await mkdir(sessions, { recursive: true });
    const manager = SessionManager.create(workspace, sessions);
    const root = manager.appendMessage({ role: "user", content: "Source conversation", timestamp: 1 });
    manager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Source answer" }], api: "openai-completions",
      provider: "local", model: "start-model", usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      }, stopReason: "stop", timestamp: 2
    });
    const sourcePath = manager.getSessionFile();
    if (sourcePath === undefined) throw new Error("Public manager did not persist source history.");
    let sourceBytes: Buffer;
    const options = {
      agentHome: home, sessionRoot: home,
      includeManagedSubagentTools: () => false,
      providers: [{
        id: "local", baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions" as const, keyless: true,
        models: [{ id: "start-model", contextWindow: 32_768, maxTokens: 1_024 }]
      }]
    };
    const target: TargetDescriptor = { id: "native-start-target", backendId: "pi", displayName: "Native start", workspaceRoot: workspace, managed: true, trusted: false };
    const sink = new EventSink();
    const base = { ...smokeContext(target, 1, sink), sessionId: "native-start-source" };
    const adapter = createPiAdapter(options);
    let replacement: NativeSessionBinding | undefined;
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "start-model", fastMode: false,
        permissionMode: "ask", nativeStart: { kind: "attach", nativeReference: sourcePath } }, base);
      sourceBytes = await readFile(sourcePath);
      const source = { ...base, binding };
      const result = await adapter.navigateTree({ kind: "native_entry", entryId: root }, false, source, undefined, {
        recordBinding: (next) => {
          expect(replacement).toBeUndefined();
          replacement = next;
          expect(next.generation).toBe(binding.generation + 1);
        }
      });
      if (result.kind !== "replacement") throw new Error("Expected durable empty replacement.");
      expect(result.binding).toEqual(replacement);
      expect(result.nativeHistory.events.every((event) => event.payload.type === "status")).toBe(true);
      expect(await readFile(sourcePath)).toEqual(sourceBytes);
      expect(SessionManager.open(result.binding.opaqueRef).buildSessionContext().messages).toEqual([]);
      await adapter.closeSession(binding, source);
    } finally {
      await adapter.dispose();
    }
    if (replacement === undefined) throw new Error("Missing registered native start.");
    const reopened = createPiAdapter(options);
    const current = { ...base, generation: replacement.generation, binding: replacement };
    try {
      await reopened.resumeSession(replacement, current);
      const history = await reopened.getNativeHistoryProjection(current);
      expect(history.events.every((event) => event.payload.type === "status")).toBe(true);
      expect(history.activeLineage?.some((entry) => entry.entryId === root)).toBe(false);
      expect(await readFile(sourcePath)).toEqual(sourceBytes);
      expect(SessionManager.open(replacement.opaqueRef).buildSessionContext().messages).toEqual([]);
    } finally {
      await reopened.dispose();
    }
  });

  it("uses the published user-pivot fork for both ordinary message roles and preserves the native hook", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-real-pi-message-fork-"));
    const workspace = join(root, "workspace"), home = join(root, "home"), sessions = join(home, "sessions");
    await Promise.all([mkdir(workspace), mkdir(sessions, { recursive: true })]);
    const extension = join(root, "fork-hook.js"), hookLog = join(root, "fork-hook.jsonl"), veto = join(root, "veto");
    await writeFile(extension, `import { appendFileSync, existsSync } from "node:fs";
export default function (pi) {
  pi.on("session_before_fork", ({ entryId, position }) => {
    appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify({ entryId, position }) + "\\n");
    return { cancel: existsSync(${JSON.stringify(veto)}) };
  });
}
`);
    const manager = SessionManager.create(workspace, sessions);
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const reply = (text: string, timestamp: number) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }],
      api: "openai-completions" as const, provider: "local", model: "fork-model", usage, stopReason: "stop" as const, timestamp });
    manager.appendModelChange("local", "fork-model");
    manager.appendThinkingLevelChange("off");
    const first = manager.appendMessage({ role: "user", content: "First question", timestamp: 1 });
    manager.appendMessage({ ...reply("", 2), stopReason: "toolUse",
      content: [{ type: "toolCall", id: "fixture-call", name: "read", arguments: { path: "fixture" } }] });
    const tool = manager.appendMessage({ role: "toolResult", toolCallId: "fixture-call", toolName: "read",
      content: [{ type: "text", text: "Retained tool result" }], isError: false, timestamp: 3 });
    manager.appendLabelChange(first, "Before boundary");
    const custom = manager.appendCustomEntry("fork-fixture", { retained: true });
    const assistant = manager.appendMessage(reply("Final answer", 4));
    const sibling = manager.appendMessage({ role: "user", content: "Sibling question", timestamp: 5 });
    manager.branch(assistant);
    const user = manager.appendMessage({ role: "user", content: "Original next question", timestamp: 6 });
    const latest = manager.appendMessage(reply("Later answer", 7));
    manager.appendCustomEntry("fork-fixture", { retained: false });
    manager.appendLabelChange(first, "Current native label");
    const sourcePath = manager.getSessionFile()!;
    const expected = manager.getBranch(assistant).filter(entry => entry.type !== "label").map(entry => entry.id);
    const target: TargetDescriptor = { id: "ordinary-fork-target", backendId: "pi", displayName: "Message fork", workspaceRoot: workspace, managed: true, trusted: false };
    const base = { ...smokeContext(target, 1, new EventSink()), sessionId: "ordinary-fork-source" };
    const adapter = createPiAdapter({ agentHome: home, sessionRoot: home, includeManagedSubagentTools: () => false,
      providers: [{ id: "local", baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", keyless: true,
        models: [{ id: "fork-model", contextWindow: 32_768, maxTokens: 1_024 }] }],
      managedResources: { extensions: [extension], skills: [], prompts: [], packages: [], resources: [{
        id: "native-fork-hook", kind: "extension", name: "Native fork hook", source: "approved fixture", state: "approved",
        revision: "sha256:fork-hook", resourceVersion: 1n, runtimePath: extension
      }] } });
    try {
      const binding = await adapter.createSession({ target, providerId: "local", modelId: "fork-model", fastMode: false,
        permissionMode: "ask", nativeStart: { kind: "attach", nativeReference: sourcePath } }, base);
      const source = { ...base, binding }, originalBytes = await readFile(sourcePath), originalLeaf = (await adapter.getEntries(undefined, source)).leafId;
      for (const [role, nativeEntryId] of [["assistant", assistant], ["user", user]] as const) {
        const recordBinding = vi.fn();
        const result = await adapter.fork(assistant, source, { sessionId: `ordinary-fork-${role}`, target, recordBinding,
          messageFork: { role, nativeEntryId, assertCurrent() {} } });
        expect(recordBinding).toHaveBeenCalledExactlyOnceWith(result.binding);
        expect(result.editorText).toBeUndefined();
        const child = SessionManager.open(result.binding.opaqueRef);
        expect(child.getHeader()?.parentSession).toBe(sourcePath);
        expect(child.getEntries().filter(entry => entry.type !== "label").map(entry => entry.id)).toEqual(expected);
        expect(child.getEntry(tool)).toMatchObject({ message: { role: "toolResult", content: [{ type: "text", text: "Retained tool result" }] } });
        expect(child.getEntry(custom)).toMatchObject({ type: "custom", data: { retained: true } });
        expect(child.getLabel(first)).toBe("Current native label");
      }
      const recordBinding = vi.fn();
      await expect(adapter.fork(assistant, source, { sessionId: "wrong-user-branch", target, recordBinding,
        messageFork: { role: "user", nativeEntryId: sibling, assertCurrent() {} } })).rejects.toMatchObject({
        publicError: { code: "PI_FORK_ENTRY_INELIGIBLE" }
      });
      await expect(adapter.fork(latest, source, { sessionId: "missing-direct-user", target, recordBinding,
        messageFork: { role: "assistant", nativeEntryId: latest, assertCurrent() {} } })).rejects.toMatchObject({
        publicError: { code: "PI_FORK_ENTRY_INELIGIBLE" }
      });
      await writeFile(veto, "cancel");
      await expect(adapter.fork(assistant, source, { sessionId: "vetoed-message-fork", target, recordBinding,
        messageFork: { role: "assistant", nativeEntryId: assistant, assertCurrent() {} } })).rejects.toMatchObject({
        publicError: { code: "PI_SESSION_CHANGE_CANCELLED" }
      });
      expect(recordBinding).not.toHaveBeenCalled();
      expect((await readFile(hookLog, "utf8")).trim().split("\n").map(line => JSON.parse(line))).toEqual(
        Array.from({ length: 3 }, () => ({ entryId: user, position: "before" })));
      expect(await readFile(sourcePath)).toEqual(originalBytes);
      expect((await adapter.getEntries(undefined, source)).leafId).toBe(originalLeaf);
    } finally {
      await adapter.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exercises the latest native Pi workflow without crossing product bindings", { timeout: 60_000 }, async () => {
    const server = await startOpenAiCompatibleServer();
    const address = server.address() as AddressInfo;
    const agentHome = await mkdtemp(join(tmpdir(), "joko-real-pi-workflow-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-real-pi-workflow-workspace-"));
    const bashSuccessScript = join(workspace, "bash-success.mjs");
    const bashAbortScript = join(workspace, "bash-abort.mjs");
    const bashStarted = join(workspace, "bash-started.txt");
    await Promise.all([
      writeFile(bashSuccessScript, "process.stdout.write('native-user-bash');\n"),
      writeFile(
        bashAbortScript,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(bashStarted)}, "started");\nsetTimeout(() => undefined, 30_000);\n`
      )
    ]);
    const provider = {
      id: "smoke",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      api: "openai-completions" as const,
      keyless: true,
      models: [{ id: "smoke-model", name: "Smoke Model", contextWindow: 16_384, maxTokens: 1_024 }]
    };
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [provider],
      settings: {
        compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 },
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }
      }
    });
    const target: TargetDescriptor = {
      id: "real-pi-workflow-target",
      backendId: "pi",
      displayName: "Real Pi workflow",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const firstSink = new EventSink();
    const secondSink = new EventSink();
    const artifacts: StoredArtifact[] = [];
    const firstBase = { ...smokeContext(target, 1, firstSink, artifacts), sessionId: "real-pi-workflow-first" };
    const secondBase = { ...smokeContext(target, 1, secondSink), sessionId: "real-pi-workflow-second" };
    try {
      const firstBinding = await adapter.createSession({
        target,
        name: "Workflow first",
        providerId: "smoke",
        modelId: "smoke-model",
        effort: "off",
        fastMode: false,
        permissionMode: "ask"
      }, firstBase);
      const secondBinding = await adapter.createSession({
        target,
        name: "Workflow second",
        providerId: "smoke",
        modelId: "smoke-model",
        effort: "off",
        fastMode: false,
        permissionMode: "ask"
      }, secondBase);
      const first = { ...firstBase, binding: firstBinding };
      const second = { ...secondBase, binding: secondBinding };

      expect(firstBinding.opaqueRef).not.toBe(secondBinding.opaqueRef);
      await expect(adapter.inspectSession(firstBinding, first)).resolves.toMatchObject({
        name: "Workflow first",
        binding: firstBinding,
        streaming: false,
        compacting: false,
        pi: { autoCompaction: true, autoRetry: true }
      });
      await expect(adapter.getState(first)).resolves.toMatchObject({
        sessionId: firstBinding.nativeSessionId,
        sessionName: "Workflow first",
        autoCompactionEnabled: true,
        isStreaming: false
      });
      const initialTree = await adapter.getTree(first);
      const initialNodes = flattenTree(initialTree.roots);
      expect(initialNodes.map((node) => node.kind)).toEqual(["model_change", "thinking_level_change", "session_info"]);
      expect(initialTree.leafId).toBe(initialNodes.at(-1)?.entryId);

      await adapter.setName("Workflow first renamed", first);
      await adapter.setAutoCompaction(false, first);
      await adapter.setAutoRetry(false, first);
      await expect(adapter.inspectSession(firstBinding, first)).resolves.toMatchObject({
        name: "Workflow first renamed",
        pi: { autoCompaction: false, autoRetry: false }
      });
      await expect(adapter.inspectSession(secondBinding, second)).resolves.toMatchObject({
        name: "Workflow second",
        pi: { autoCompaction: true, autoRetry: true }
      });
      await expect(adapter.setName("cross-binding write", { ...first, binding: secondBinding })).rejects.toMatchObject({
        publicError: { code: "PI_SESSION_BINDING_MISMATCH" }
      });
      await expect(adapter.setName("stale-generation write", { ...first, generation: 2 })).rejects.toMatchObject({
        publicError: { code: "PI_STALE_GENERATION" }
      });
      await expect(adapter.inspectSession(secondBinding, second)).resolves.toMatchObject({ name: "Workflow second" });
      await adapter.setAutoCompaction(true, first);
      await adapter.setAutoRetry(true, first);

      await expect(adapter.compact(undefined, first)).resolves.toBe("noop");
      await adapter.send({ text: "workflow turn one", images: [], files: [], mentions: [], disposition: "prompt" }, first);
      await firstSink.waitForDone(1);
      await adapter.send({ text: "workflow turn two", images: [], files: [], mentions: [], disposition: "prompt" }, first);
      await firstSink.waitForDone(2);

      const linearTree = await adapter.getTree(first);
      const linearNodes = flattenTree(linearTree.roots);
      expect(linearTree.leafId).toBeDefined();
      const linearMessages = linearNodes.filter((node) => node.kind === "message");
      expect(linearMessages.map(node => node.role)).toEqual(["custom", "user", "assistant", "user", "assistant"]);
      expect(linearMessages[0]?.label).toBeUndefined();
      const forkMessagesBeforeBranch = await adapter.getForkMessages(first);
      expect(forkMessagesBeforeBranch.map((message) => message.text)).toEqual(["workflow turn one", "workflow turn two"]);
      const navigationTarget = forkMessagesBeforeBranch[0]?.entryId;
      if (navigationTarget === undefined) throw new Error("Pi did not expose the first user entry for branch navigation");
      const navigationNode = findTreeNode(linearTree.roots, navigationTarget);
      if (navigationNode === undefined) throw new Error("Pi fork candidate was missing from the native tree");
      await adapter.navigateTree({ kind: "native_entry", entryId: navigationTarget }, false, first, undefined, navigationAuthority);
      await expect(adapter.getTree(first)).resolves.toMatchObject({ leafId: navigationNode.parentId });
      await adapter.send({ text: "workflow branch turn", images: [], files: [], mentions: [], disposition: "prompt" }, first);
      await firstSink.waitForDone(3);
      const branchedTree = await adapter.getTree(first);
      expect(branchedTree.leafId).not.toBe(linearTree.leafId);
      expect(flattenTree(branchedTree.roots).filter(node => node.role === "user")).toHaveLength(3);
      expect(flattenTree(branchedTree.roots).filter(node => node.role === "assistant")).toHaveLength(3);

      await expect(adapter.compact("Preserve the workflow branch name.", first)).resolves.toBe("compacted");
      const compactedTree = await adapter.getTree(first);
      expect(flattenTree(compactedTree.roots).some((node) => node.kind === "compaction")).toBe(true);
      await expect(adapter.compact(undefined, first)).resolves.toBe("noop");
      expect(firstSink.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "compaction", state: "started", reason: "manual" }),
        expect.objectContaining({ type: "compaction", state: "completed", reason: "manual" })
      ]));

      const preserved = join(agentHome, "existing-export-target.html");
      const defaultExportPath = join(workspace, `pi-session-${basename(firstBinding.opaqueRef, ".jsonl")}.html`);
      await writeFile(preserved, "existing user content");
      if (process.platform === "win32") await link(preserved, defaultExportPath);
      else await symlink(preserved, defaultExportPath);
      const workspaceBeforeExport = await readdir(workspace);
      const artifact = await adapter.exportSession(first);
      expect(artifact).toMatchObject({ mimeType: "text/html", fileName: `pi-${first.sessionId}.html` });
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]?.mimeType).toBe("text/html");
      expect(Buffer.from(artifacts[0]?.bytes ?? []).toString("utf8")).toContain("<!DOCTYPE html>");
      await expect(readFile(preserved, "utf8")).resolves.toBe("existing user content");
      await expect(readdir(workspace)).resolves.toEqual(workspaceBeforeExport);
      await expect(access(artifacts[0]!.sourcePath)).rejects.toMatchObject({ code: "ENOENT" });

      await expect(adapter.runBash(`node "${bashSuccessScript}"`, false, first)).resolves.toMatchObject({
        output: "native-user-bash",
        exitCode: 0,
        cancelled: false,
        truncated: false
      });
      const pendingBash = adapter.runBash(`node "${bashAbortScript}"`, true, first);
      await waitForPath(bashStarted);
      await adapter.abortBash(first);
      await expect(pendingBash).resolves.toMatchObject({ cancelled: true, truncated: false });

      const branchMessage = (await adapter.getForkMessages(first)).find((message) => message.text === "workflow branch turn");
      if (branchMessage === undefined) throw new Error("Pi did not expose the branched user entry for forking");
      const forkReceipt: NativeSessionBinding[] = [];
      const forkResult = await adapter.fork(branchMessage.entryId, first, {
        sessionId: "real-pi-workflow-fork",
        target: first.target,
        recordBinding: (binding) => { forkReceipt.push(binding); }
      });
      expect(forkReceipt).toEqual([forkResult.binding]);
      const forkBinding = forkResult.binding;
      expect(forkBinding).toMatchObject({ generation: 1 });
      expect(forkBinding.opaqueRef).not.toBe(firstBinding.opaqueRef);
      await expect(adapter.setName("source remains attached", first)).resolves.toBeUndefined();
      const forkSink = new EventSink();
      const forkBase = { ...smokeContext(target, 1, forkSink), sessionId: "real-pi-workflow-fork" };
      const forkContext = { ...forkBase, binding: forkBinding };
      await adapter.resumeSession(forkBinding, forkContext);
      // Pi materializes a fork JSONL on its first completed turn; cloning an
      // untouched fork is intentionally rejected by the native runtime.
      await adapter.send({ text: "workflow fork continuation", images: [], files: [], mentions: [], disposition: "prompt" }, forkContext);
      await forkSink.waitForDone(1);
      const cloneReceipt: NativeSessionBinding[] = [];
      const cloneBinding = await adapter.clone(forkContext, {
        sessionId: "real-pi-workflow-clone",
        target: forkContext.target,
        recordBinding: (binding) => { cloneReceipt.push(binding); }
      }).catch(error => {
        const entries = SessionManager.open(forkBinding.opaqueRef).getEntries().map(entry => {
          const fields = Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, value === null ? "null" : typeof value]));
          if (entry.type === "message") {
            fields["role"] = entry.message.role;
            for (const [key, value] of Object.entries(entry.message)) {
              if (key === "role") continue;
              fields[`message.${key}`] = Array.isArray(value) ? value.map(part => part?.type ?? typeof part).join(",")
                : value === null ? "null" : typeof value;
            }
          }
          return { type: entry.type, fields };
        });
        throw new Error(`The published Pi fork could not be cloned. Native entry shapes: ${JSON.stringify(entries)}`, { cause: error });
      });
      expect(cloneReceipt).toEqual([cloneBinding]);
      expect(cloneBinding).toMatchObject({ generation: 1 });
      expect(cloneBinding.opaqueRef).not.toBe(forkBinding.opaqueRef);
      await expect(adapter.setName("fork binding write", forkContext)).resolves.toBeUndefined();
      const cloneSink = new EventSink();
      const cloneBase = { ...smokeContext(target, 1, cloneSink), sessionId: "real-pi-workflow-clone" };
      const cloneContext = { ...cloneBase, binding: cloneBinding };
      await adapter.resumeSession(cloneBinding, cloneContext);
      await adapter.setName("Workflow first clone", cloneContext);
      await expect(adapter.inspectSession(cloneBinding, cloneContext)).resolves.toMatchObject({
        name: "Workflow first clone",
        binding: cloneBinding
      });
      await expect(adapter.inspectSession(secondBinding, second)).resolves.toMatchObject({ name: "Workflow second" });
    } finally {
      await adapter.dispose().catch(() => undefined);
      await closeServer(server);
    }
  });

  it("uses the live working-context threshold and retains native overflow compaction", { timeout: 45_000 }, async () => {
    const provider = await startGatedCompletionServer(2, [1, 80_000, 1, 1, 129_000]);
    const address = provider.server.address() as AddressInfo;
    const directory = await mkdtemp(join(tmpdir(), "joko-real-pi-working-context-"));
    const agentHome = join(directory, "home");
    const workspace = join(directory, "workspace");
    await Promise.all([mkdir(agentHome), mkdir(workspace)]);
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [{
        id: "working-context-provider",
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: "openai-completions",
        keyless: true,
        models: [{ id: "continuation-model", contextWindow: 128_000, maxTokens: 1_024 }]
      }],
      settings: {
        // Keep the latest user/assistant pair so each summary uses one request.
        compaction: { enabled: true, thresholdPercent: 75, keepRecentTokens: 8 },
        retry: { enabled: false }
      }
    });
    const target: TargetDescriptor = {
      id: "real-pi-working-context-target",
      backendId: "pi",
      displayName: "Real Pi working context",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const sink = new EventSink();
    const creation = { ...smokeContext(target, 1, sink), resolveModelWorkingContext: () => 100_000 };
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "working-context-provider",
        modelId: "continuation-model",
        effort: "off",
        fastMode: false,
        permissionMode: "ask"
      }, creation);
      const context = { ...creation, binding };
      const send = (text: string) => adapter.send({ text, images: [], files: [], mentions: [], disposition: "prompt" }, context);
      const compactions = () => sink.events.filter((event) => event.type === "compaction");
      await send("warm up");
      await sink.waitForDone(1);
      await send("hold this response until the threshold changes");
      await provider.gatedRequestReceived;
      await adapter.setAutoCompactionThreshold(95, context);
      provider.releaseResponse();
      await sink.waitForDone(2);

      await expect(adapter.inspectSession(binding, context)).resolves.toMatchObject({ binding, usage: { contextTokens: 80_001 } });
      expect(provider.requests).toHaveLength(2);
      expect(compactions()).toEqual([]);

      await adapter.setAutoCompactionThreshold(75, context);
      const compacted = await adapter.getTree(context);
      expect(flattenTree(compacted.roots).filter((node) => node.kind === "compaction")).toEqual([
        { entryId: compacted.leafId, kind: "compaction", role: undefined, label: "native-response-3" }
      ]);
      const [started, completed] = compactions();
      expect(compactions()).toHaveLength(2);
      expect(started).toMatchObject({ state: "started", reason: "threshold", automatic: true });
      expect(completed).toMatchObject({
        state: "completed", reason: "threshold", automatic: true, compactionId: started?.compactionId,
        summary: expect.stringContaining("native-response-3"),
        nativeHistory: { identity: { entryId: compacted.leafId } }
      });
      expect(provider.requests).toHaveLength(3);

      await send("continue after the threshold compaction");
      await sink.waitForDone(3);
      await send("exceed the native model context window");
      await sink.waitForDone(4);
      const overflowed = await adapter.getTree(context);
      expect(compactions().slice(2)).toMatchObject([
        { state: "started", reason: "overflow" },
        { state: "completed", reason: "overflow", nativeHistory: { identity: { entryId: overflowed.leafId } } }
      ]);
      expect(provider.requests).toHaveLength(6);
      await expect(adapter.inspectSession(binding, context)).resolves.toMatchObject({ binding });
    } finally {
      provider.releaseResponse();
      await adapter.dispose().catch(() => undefined);
      await closeServer(provider.server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("routes one real Pi prompt lifecycle across steer and follow-up without orphaning product runs", { timeout: 30_000 }, async () => {
    const provider = await startGatedCompletionServer();
    const address = provider.server.address() as AddressInfo;
    const agentHome = await mkdtemp(join(tmpdir(), "joko-real-pi-continuation-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-real-pi-continuation-workspace-"));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [{
        id: "continuation-provider",
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: "openai-completions",
        keyless: true,
        models: [{ id: "continuation-model", contextWindow: 16_384, maxTokens: 1_024 }]
      }]
    });
    const target: TargetDescriptor = {
      id: "real-pi-continuation-target",
      backendId: "pi",
      displayName: "Real Pi continuation",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const promptSink = new EventSink();
    const steerSink = new EventSink();
    const followUpSink = new EventSink();
    const creationContext = { ...smokeContext(target, 1, promptSink), sessionId: "real-pi-continuation-session" };
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "continuation-provider",
        modelId: "continuation-model",
        effort: "off",
        fastMode: false,
        permissionMode: "ask"
      }, creationContext);
      const promptContext = { ...creationContext, binding };
      const steerContext = { ...smokeContext(target, 1, steerSink), sessionId: creationContext.sessionId, binding };
      const followUpContext = { ...smokeContext(target, 1, followUpSink), sessionId: creationContext.sessionId, binding };

      await adapter.send({ text: "initial prompt", images: [], files: [], mentions: [], disposition: "prompt" }, promptContext);
      await provider.gatedRequestReceived;
      await adapter.send({ text: "steering input", images: [], files: [], mentions: [], disposition: "steer" }, steerContext);
      await adapter.send({ text: "follow-up input", images: [], files: [], mentions: [], disposition: "follow_up" }, followUpContext);
      provider.releaseResponse();

      await Promise.all([
        promptSink.waitForDone(1),
        steerSink.waitForDone(1),
        followUpSink.waitForDone(1)
      ]);
      expect(promptSink.doneCount).toBe(1);
      expect(steerSink.doneCount).toBe(1);
      expect(followUpSink.doneCount).toBe(1);
      expect(promptSink.text).toContain("native-response-1");
      expect(promptSink.text).toContain("native-response-2");
      expect(followUpSink.text).toContain("native-response-3");
      expect(steerSink.text).toBe("");
      expect(provider.requests).toHaveLength(3);
    } finally {
      provider.releaseResponse();
      await adapter.dispose().catch(() => undefined);
      await closeServer(provider.server);
    }
  });

  it("clears real Pi continuation queues before aborting the active lifecycle", { timeout: 30_000 }, async ({ onTestFailed }) => {
    const started = performance.now();
    let phase = "provider-start";
    let failurePhase: string | undefined;
    let requestCount = () => 0;
    let doneCounts = () => [] as number[];
    onTestFailed(() => {
      console.info("Pi continuation abort failure:", { phase, failurePhase, elapsedMs: Math.round(performance.now() - started),
        providerRequests: requestCount(), doneCounts: doneCounts() });
    });
    const provider = await startGatedCompletionServer();
    requestCount = () => provider.requests.length;
    const address = provider.server.address() as AddressInfo;
    const agentHome = await mkdtemp(join(tmpdir(), "joko-real-pi-abort-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-real-pi-abort-workspace-"));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [{
        id: "abort-provider",
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: "openai-completions",
        keyless: true,
        models: [{ id: "abort-model", contextWindow: 16_384, maxTokens: 1_024 }]
      }]
    });
    const target: TargetDescriptor = {
      id: "real-pi-abort-target",
      backendId: "pi",
      displayName: "Real Pi abort",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const promptSink = new EventSink();
    const steerSink = new EventSink();
    const followUpSink = new EventSink();
    doneCounts = () => [promptSink.doneCount, steerSink.doneCount, followUpSink.doneCount];
    const creationContext = { ...smokeContext(target, 1, promptSink), sessionId: "real-pi-abort-session" };
    try {
      phase = "create-session";
      const binding = await adapter.createSession({
        target,
        providerId: "abort-provider",
        modelId: "abort-model",
        effort: "off",
        fastMode: false,
        permissionMode: "ask"
      }, creationContext);
      const promptContext = { ...creationContext, binding };
      const steerContext = { ...smokeContext(target, 1, steerSink), sessionId: creationContext.sessionId, binding };
      const followUpContext = { ...smokeContext(target, 1, followUpSink), sessionId: creationContext.sessionId, binding };

      phase = "initial-prompt";
      await adapter.send({ text: "initial prompt", images: [], files: [], mentions: [], disposition: "prompt" }, promptContext);
      phase = "provider-request";
      await provider.gatedRequestReceived;
      phase = "steer";
      await adapter.send({ text: "queued steering", images: [], files: [], mentions: [], disposition: "steer" }, steerContext);
      phase = "follow-up";
      await adapter.send({ text: "queued follow-up", images: [], files: [], mentions: [], disposition: "follow_up" }, followUpContext);
      phase = "abort";
      await adapter.abort(promptContext);

      phase = "settlement";
      await Promise.all([
        promptSink.waitForDone(1),
        steerSink.waitForDone(1),
        followUpSink.waitForDone(1)
      ]);
      for (const sink of [promptSink, steerSink, followUpSink]) {
        expect(sink.events.filter((event) => event.type === "done"))
          .toEqual([{ type: "done", outcome: "aborted" }]);
      }
      expect(provider.requests).toHaveLength(1);
    } catch (error) {
      failurePhase = phase;
      throw error;
    } finally {
      phase = "release-provider";
      provider.releaseResponse();
      phase = "dispose-adapter";
      await adapter.dispose().catch(() => undefined);
      phase = "close-provider";
      await closeServer(provider.server);
    }
  });

  it("resumes one stable JSONL after rotating Agent Home and loads explicit resources", { timeout: 30_000 }, async () => {
    const server = await startOpenAiCompatibleServer();
    let providerRequests = 0;
    server.prependListener("request", (request) => {
      if (request.method === "POST" && request.url === "/v1/chat/completions") providerRequests += 1;
    });
    const address = server.address() as AddressInfo;
    const firstAgentHome = await mkdtemp(join(tmpdir(), "joko-real-pi-generation-one-"));
    const secondAgentHome = await mkdtemp(join(tmpdir(), "joko-real-pi-generation-two-"));
    const sessionRoot = await mkdtemp(join(tmpdir(), "joko-real-pi-sessions-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-real-pi-workspace-"));
    const resourceRoot = await mkdtemp(join(tmpdir(), "joko-real-pi-resources-"));
    const extension = join(resourceRoot, "managed-smoke.js");
    const toolOnlyExtension = join(resourceRoot, "tool-only-managed-smoke.js");
    const skill = join(resourceRoot, "managed-smoke-skill");
    const prompt = join(resourceRoot, "managed-smoke-prompt.md");
    await mkdir(skill, { recursive: true });
    await Promise.all([
      writeFile(
        extension,
        [
          "export default function managedSmoke(pi) {",
          "  pi.registerCommand('managed-smoke', {",
          "    description: 'Managed generation smoke command',",
          "    handler: async () => undefined",
          "  });",
          "  pi.on('input', async event => event.text === 'handled by the native input hook' ? { action: 'handled' } : undefined);",
          "}",
          ""
        ].join("\n")
      ),
      writeFile(
        toolOnlyExtension,
        [
          "import { Type } from 'typebox';",
          "export default function toolOnly(pi) {",
          "  pi.registerTool({",
          "    name: 'managed_lookup',",
          "    label: 'Managed lookup',",
          "    description: 'Tool-only managed extension used by the runtime catalog smoke test.',",
          "    parameters: Type.Object({ query: Type.String({ minLength: 1 }) }, { additionalProperties: false }),",
          "    execute: async (_id, params) => ({ content: [{ type: 'text', text: params.query }] })",
          "  });",
          "}",
          ""
        ].join("\n")
      ),
      writeFile(
        join(skill, "SKILL.md"),
        "---\nname: managed-smoke-skill\ndescription: Managed generation smoke skill\n---\nUse only for the generation smoke test.\n"
      ),
      writeFile(prompt, "---\ndescription: Managed generation smoke prompt\n---\nReply with the managed smoke response.\n")
    ]);

    const provider = {
      id: "smoke",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      api: "openai-completions" as const,
      keyless: true,
      models: [{ id: "smoke-model", name: "Smoke Model", contextWindow: 16_384, maxTokens: 1_024 }]
    };
    const adapter = createPiAdapter({ agentHome: firstAgentHome, sessionRoot, providers: [provider] });
    const target: TargetDescriptor = {
      id: "real-pi-target",
      backendId: "pi",
      displayName: "Real Pi",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const eventSink = new EventSink();
    const firstContext = smokeContext(target, 1, eventSink);
    try {
      const binding = await adapter.createSession(
        { target, providerId: "smoke", modelId: "smoke-model", effort: "off", fastMode: false, permissionMode: "ask" },
        firstContext
      );
      await adapter.send({ text: "first", images: [], files: [], mentions: [], disposition: "prompt" }, { ...firstContext, binding });
      await eventSink.waitForDone(1);

      await adapter.updateManagedGeneration({
        agentHome: secondAgentHome,
        providers: [provider],
        managedResources: {
          extensions: [extension, toolOnlyExtension],
          skills: [skill],
          prompts: [prompt],
          packages: [],
          resources: [
            { id: "smoke-extension", kind: "extension", name: "managed-smoke", source: "approved smoke", state: "approved", revision: "sha256:extension-v1", resourceVersion: 11n, runtimePath: extension },
            { id: "smoke-tool-only-extension", kind: "extension", name: "tool-only-managed-smoke", source: "approved smoke", state: "approved", revision: "sha256:tool-only-v1", resourceVersion: 12n, runtimePath: toolOnlyExtension },
            { id: "smoke-skill", kind: "skill", name: "managed-smoke-skill", source: "approved smoke", state: "approved", revision: "sha256:skill-v1", resourceVersion: 13n, runtimePath: skill },
            { id: "smoke-prompt", kind: "prompt", name: "managed-smoke-prompt", source: "approved smoke", state: "approved", revision: "sha256:prompt-v1", resourceVersion: 14n, runtimePath: prompt }
          ]
        }
      });
      // Publication must not interrupt the active Pi run/runtime. It remains
      // usable with its original immutable generation until explicitly closed.
      await adapter.send({ text: "still-first", images: [], files: [], mentions: [], disposition: "prompt" }, { ...firstContext, binding });
      await eventSink.waitForDone(2);
      await adapter.closeSession(binding, { ...firstContext, binding });
      const secondContext: AdapterContext = { ...firstContext, generation: 2, binding };
      const resumed = await adapter.resumeSession(binding, secondContext);
      expect(resumed.binding.opaqueRef).toBe(binding.opaqueRef);
      await expect(adapter.getCommands(secondContext)).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({
          name: "managed-smoke",
          source: "extension",
          resourceId: "smoke-extension",
          loaded: true
        })])
      );
      await expect(adapter.getRuntimeTools(secondContext)).resolves.toMatchObject({
        runtimeGeneration: 2,
        observedAt: expect.any(Number),
        tools: expect.arrayContaining([expect.objectContaining({
          name: "managed_lookup",
          resourceId: "smoke-tool-only-extension",
          active: true,
          description: "Tool-only managed extension used by the runtime catalog smoke test.",
          sourceInfo: expect.objectContaining({ scope: "temporary", origin: "top-level" }),
          inputSchema: expect.objectContaining({
            allowsAdditionalFields: false,
            fields: expect.arrayContaining([expect.objectContaining({ fieldPath: "query", required: true })])
          })
        })])
      });
      await expect(adapter.getResources(secondContext)).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "smoke-extension", state: "loaded", revision: "sha256:extension-v1", runtimeGeneration: 2 }),
        expect.objectContaining({ id: "smoke-skill", state: "loaded", revision: "sha256:skill-v1", runtimeGeneration: 2 }),
        expect.objectContaining({ id: "smoke-prompt", state: "loaded", revision: "sha256:prompt-v1", runtimeGeneration: 2 }),
        expect.objectContaining({ id: "smoke-tool-only-extension", state: "loaded", revision: "sha256:tool-only-v1", runtimeGeneration: 2 })
      ]));
      await adapter.send({ text: "/managed-smoke", images: [], files: [], mentions: [], disposition: "prompt" }, secondContext);
      await eventSink.waitForDone(3);
      const eventStart = eventSink.events.length;
      const requestsBeforeInputHook = providerRequests;
      const nativeState = await adapter.getState(secondContext);
      await adapter.send({ text: "handled by the native input hook", images: [], files: [], mentions: [], disposition: "prompt" }, secondContext);
      await eventSink.waitForDone(4);
      expect(eventSink.events.slice(eventStart).filter(event => event.type === "done" || event.type === "message_complete"))
        .toEqual([{ type: "done", outcome: "completed" }]);
      expect(providerRequests).toBe(requestsBeforeInputHook);
      await expect(adapter.getState(secondContext)).resolves.toMatchObject({
        sessionFile: nativeState.sessionFile, messageCount: nativeState.messageCount, isStreaming: false
      });
      await adapter.send({ text: "second", images: [], files: [], mentions: [], disposition: "prompt" }, secondContext);
      await eventSink.waitForDone(5);
      expect(providerRequests).toBe(requestsBeforeInputHook + 1);
      expect(eventSink.text).toContain("real-pi-smoke");
    } finally {
      await adapter.dispose().catch(() => undefined);
      await closeServer(server);
    }
  });

  it("sends priority and default payloads through the real latest Pi provider pipeline", { timeout: 30_000 }, async () => {
    const requests: Record<string, unknown>[] = [];
    const server = await startOpenAiResponsesServer(requests);
    const address = server.address() as AddressInfo;
    const agentHome = await mkdtemp(join(tmpdir(), "joko-real-pi-fast-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "joko-real-pi-fast-workspace-"));
    const adapter = createPiAdapter({
      agentHome,
      sessionRoot: agentHome,
      providers: [{
        id: "priority-provider",
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: "openai-responses",
        keyless: true,
        models: [{
          id: "priority-model",
          name: "Priority Model",
          supportsFastMode: true,
          contextWindow: 16_384,
          maxTokens: 1_024
        }]
      }]
    });
    const target: TargetDescriptor = {
      id: "real-pi-fast-target",
      backendId: "pi",
      displayName: "Real Pi Fast",
      workspaceRoot: workspace,
      managed: true,
      trusted: false
    };
    const sink = new EventSink();
    const context = { ...smokeContext(target, 1, sink), sessionId: "real-pi-fast-session" };
    try {
      const binding = await adapter.createSession({
        target,
        providerId: "priority-provider",
        modelId: "priority-model",
        effort: "off",
        fastMode: true,
        permissionMode: "ask"
      }, context);
      const boundContext = { ...context, binding };
      await adapter.send({ text: "priority", images: [], files: [], mentions: [], disposition: "prompt" }, boundContext);
      await sink.waitForDone(1);
      await adapter.setFastMode(false, boundContext);
      await adapter.send({ text: "default", images: [], files: [], mentions: [], disposition: "prompt" }, boundContext);
      await sink.waitForDone(2);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.["service_tier"]).toBe("priority");
      expect(requests[1]).not.toHaveProperty("service_tier");
    } finally {
      await adapter.dispose().catch(() => undefined);
      await closeServer(server);
    }
  });
});

class EventSink {
  readonly events: EventPayload[] = [];
  #done = 0;
  #waiters: Array<() => void> = [];

  get text(): string {
    return this.events.filter((event): event is Extract<EventPayload, { type: "text_delta" }> => event.type === "text_delta").map((event) => event.delta).join("");
  }

  get doneCount(): number {
    return this.#done;
  }

  async emit(payload: EventPayload): Promise<void> {
    this.events.push(payload);
    if (payload.type !== "done") return;
    this.#done += 1;
    for (const wake of this.#waiters.splice(0)) wake();
  }

  async waitForDone(count: number): Promise<void> {
    if (this.#done >= count) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for settled turn ${count}`)), 10_000);
      this.#waiters.push(() => {
        clearTimeout(timer);
        if (this.#done >= count) resolve();
        else void this.waitForDone(count).then(resolve, reject);
      });
    });
  }
}

async function startGatedCompletionServer(gatedOrdinal = 1, promptTokens: readonly number[] = []): Promise<{
  readonly server: Server;
  readonly requests: readonly Record<string, unknown>[];
  readonly gatedRequestReceived: Promise<void>;
  readonly releaseResponse: () => void;
}> {
  const requests: Record<string, unknown>[] = [];
  let markGatedRequestReceived!: () => void;
  const gatedRequestReceived = new Promise<void>((resolve) => {
    markGatedRequestReceived = resolve;
  });
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      const ordinal = requests.length;
      const gated = ordinal === gatedOrdinal;
      if (gated) markGatedRequestReceived();
      void (gated ? responseGate : Promise.resolve()).then(() => {
        if (response.destroyed) return;
        const inputTokens = promptTokens[ordinal - 1] ?? ordinal;
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
        response.write(
          `data: ${JSON.stringify({
            id: `joko-continuation-${ordinal}`,
            object: "chat.completion.chunk",
            created: ordinal,
            model: "continuation-model",
            choices: [{ index: 0, delta: { role: "assistant", content: `native-response-${ordinal}` }, finish_reason: null }]
          })}\n\n`
        );
        response.write(
          `data: ${JSON.stringify({
            id: `joko-continuation-${ordinal}`,
            object: "chat.completion.chunk",
            created: ordinal,
            model: "continuation-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: inputTokens, completion_tokens: 1, total_tokens: inputTokens + 1 }
          })}\n\n`
        );
        response.end("data: [DONE]\n\n");
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return { server, requests, gatedRequestReceived, releaseResponse };
}

interface StoredArtifact {
  readonly sourcePath: string;
  readonly bytes: Uint8Array;
  readonly mimeType?: string;
  readonly fileName?: string;
}

function smokeContext(target: TargetDescriptor, generation: number, sink: EventSink, artifacts?: StoredArtifact[]): AdapterContext {
  return {
    sessionId: "real-pi-generation-session",
    generation,
    target,
    signal: new AbortController().signal,
    emit: (payload) => sink.emit(payload),
    requestInteraction: async () => ({ kind: "confirmed", confirmed: true }),
    artifactCapacityBytes: 256 * 1024 * 1024,
    storeArtifact: async (sourcePath, options) => {
      await options?.openFile?.assertCurrent();
      const bytes = await (options?.openFile?.handle.readFile() ?? readFile(sourcePath));
      await options?.openFile?.assertCurrent();
      artifacts?.push({
        sourcePath,
        bytes,
        ...(options?.mimeType === undefined ? {} : { mimeType: options.mimeType }),
        ...(options?.fileName === undefined ? {} : { fileName: options.fileName })
      });
      return blob(bytes, options?.mimeType, options?.fileName);
    }
  };
}

function flattenTree(nodes: readonly SessionTreeNode[]): readonly Pick<SessionTreeNode, "entryId" | "kind" | "role" | "label">[] {
  return nodes.flatMap((node) => [
    { entryId: node.entryId, kind: node.kind, role: node.role, label: node.label },
    ...flattenTree(node.children)
  ]);
}

function findTreeNode(nodes: readonly SessionTreeNode[], entryId: string): SessionTreeNode | undefined {
  for (const node of nodes) {
    if (node.entryId === entryId) return node;
    const nested = findTreeNode(node.children, entryId);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

async function waitForPath(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await access(path).then(() => true, () => false)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for native bash marker: ${path}`);
}

function blob(bytes: Uint8Array, mimeType = "application/octet-stream", fileName?: string): BlobRef {
  return {
    id: `smoke-${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
    mimeType,
    fileName
  };
}

async function startOpenAiCompatibleServer(shellCalls: readonly {
  readonly command: string;
  readonly timeout?: number;
  readonly toolName?: "bash" | "powershell";
}[] = []): Promise<Server> {
  let toolCallIndex = 0;
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    request.resume();
    request.once("end", () => {
      const toolInput = shellCalls[toolCallIndex++];
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive"
      });
      response.write(
        `data: ${JSON.stringify({
          id: "joko-smoke",
          object: "chat.completion.chunk",
          created: 1,
          model: "smoke-model",
          choices: [{ index: 0, delta: toolInput === undefined
            ? { role: "assistant", content: "real-pi-smoke" }
            : { role: "assistant", tool_calls: [{ index: 0, id: `shell-${toolCallIndex}`, type: "function",
                function: { name: toolInput.toolName ?? "powershell",
                  arguments: JSON.stringify({ command: toolInput.command, timeout: toolInput.timeout }) } }] }, finish_reason: null }]
        })}\n\n`
      );
      response.write(
        `data: ${JSON.stringify({
          id: "joko-smoke",
          object: "chat.completion.chunk",
          created: 1,
          model: "smoke-model",
          choices: [{ index: 0, delta: {}, finish_reason: toolInput === undefined ? "stop" : "tool_calls" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        })}\n\n`
      );
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

async function startOpenAiResponsesServer(requests: Record<string, unknown>[]): Promise<Server> {
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive"
      });
      const item = {
        id: `message-${requests.length}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "real-pi-fast", annotations: [] }]
      };
      const events = [
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "real-pi-fast" },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: `response-${requests.length}`,
            object: "response",
            status: "completed",
            output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
          }
        }
      ];
      for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

const navigationAuthority = { recordBinding: (): never => { throw new Error("Unexpected native context replacement."); } };
