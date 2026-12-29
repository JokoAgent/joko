import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  JokoError,
  NATIVE_HISTORY_ASSISTANT_STREAM_FIELD,
  NATIVE_HISTORY_ASSISTANT_TOOL_RESULT_FIELD,
  NATIVE_HISTORY_OBSERVED_ASSISTANT_FIELD,
  NATIVE_HISTORY_REPLACES_TRANSIENT_FIELD,
  type AdapterContext,
  type PartnerLearningTurnSource,
  type CreateNativeSessionInput,
  type EventPayload,
  type InteractionDecision,
  type InteractionPayload,
  type NativeSessionDerivationLifecycle,
  type NativeSessionBinding,
  type ManagedProviderRuntimePort,
  type ManagedProviderRouteBinding,
  type ProviderModel,
  type TargetDescriptor
} from "@joko/core";
import type { DurableProcessUsage } from "@joko/runtime-governance";
import { describe, expect, test, vi } from "vitest";
import { ClaudeCodeAdapter, claudeWorkspaceAuthority, readClaudeWorkflowProgressFromProfile, type ClaudeCodeAdapterOptions } from "./adapter.js";
import {
  ClaudeSessionStoreError,
  type ClaudeSessionStoreOperationAccess,
  type ClaudeSessionStoreOperationSnapshot,
  type ClaudeSessionStoreSessionAccess
} from "./claude-session-store.js";
import type { ClaudeMcpBridgePort, ClaudeMcpRuntimeLease } from "./mcp-bridge.js";
import type { ClaudeManagedChildWorkspaceInput } from "./managed-child-workspace.js";
import { SessionSdkFailure } from "./session-sdk-owner.js";
import { ClaudeFreshContextOwner } from "./fresh-context-owner.js";
import { PartialMessageBuffer, SafeProjection } from "./projection.js";
import {
  CLAUDE_AGENT_SDK_VERSION,
  claudeMcpServerName,
  type ClaudeRemoteRuntimePort,
  type ClaudeCanUseToolOptions,
  type ClaudeSdkGetSessionMessagesOptions,
  type ClaudeSdkForkOptions,
  type ClaudeSdkListSessionsOptions,
  type ClaudePermissionResult,
  type ClaudeSdkInitializationResult,
  type ClaudeSdkProbeInput,
  type ClaudeSdkQuery,
  type ClaudeSdkQueryParams,
  type ClaudeSdkRuntime,
  type ClaudeSdkFreshContextRuntime,
  type ClaudeSdkSessionInfo,
  type ClaudeSdkSessionMessage,
  type ClaudeSdkStoredSessionRuntime,
  type ClaudeSdkUserMessage
} from "./sdk-runtime.js";

const INSTANCE_GENERATION = 41;
const target: TargetDescriptor = {
  id: "target-local",
  backendId: "claude-code",
  displayName: "Workspace",
  workspaceRoot: process.cwd(),
  managed: false,
  trusted: true
};

describe("ClaudeCodeAdapter", () => {
  test("advertises setup-token only for an unexpired managed OAuth subscription and a local terminal", async () => {
    let serialized: string | undefined;
    const cli = vi.fn(async () => { throw new Error("An account must be selected before launch."); });
    const credentialPort = { readSerialized: async () => serialized, compareAndSet: async () => false,
      deleteExact: async () => false, restoreExact: async () => false };
    const adapter = adapterFor(new FakeSdkRuntime(), { credentialPort, setupTokenTerminal: cli });
    const noTerminal = adapterFor(new FakeSdkRuntime(), { credentialPort });
    try {
      expect((await adapter.describe()).providers?.[0]?.loginMethods).toEqual(["oauth_browser"]);
      await expect(adapter.beginLogin({ method: "setup_token" })).rejects.toThrow();
      serialized = JSON.stringify({ format: 1, type: "oauth", accessToken: "original-access", refreshToken: "original-refresh",
        expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"], subscriptionType: "max", rateLimitTier: null });
      const signedIn = await adapter.describe();
      expect(signedIn.providers?.[0]?.loginMethods).toEqual(["oauth_browser", "setup_token"]);
      expect(signedIn.capabilities.get("provider.login")?.options).toEqual(["oauth_browser", "setup_token"]);
      expect((await noTerminal.describe()).providers?.[0]?.loginMethods).toEqual(["oauth_browser"]);
      serialized = JSON.stringify({ format: 1, type: "long_lived_token", accessToken: "sk-ant-oat01-" + "x".repeat(86),
        expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"], subscriptionType: "max", rateLimitTier: null });
      expect((await adapter.describe()).providers?.[0]?.loginMethods).toEqual(["oauth_browser"]);
      await expect(adapter.beginLogin({ method: "setup_token" })).rejects.toThrow();
      expect(cli).not.toHaveBeenCalled();
    } finally { await adapter.dispose(); await noTerminal.dispose(); }
  });

  test("starts hosted subscription discovery and queries with only the scoped proxy credential", async () => {
    const runtime = new FakeSdkRuntime();
    const readSerialized = vi.fn(async () => { throw new Error("The SDK must use the scoped proxy."); });
    const adapter = adapterFor(runtime, {
      hostedSubscriptionTransport: { endpoint: "http://127.0.0.1:32123", bearer: "b".repeat(43), assertCurrent: () => undefined },
      credentialPort: { readSerialized, compareAndSet: async () => false, deleteExact: async () => false, restoreExact: async () => false },
      environment: { CLAUDE_CODE_OAUTH_TOKEN: "discarded-fixture-token" },
      settingSources: []
    });
    try {
      await adapter.describe();
      await adapter.createSession(createInput(), contextFor().context);
      expect(readSerialized).not.toHaveBeenCalled();
      for (const options of [runtime.probeInputs[0]!, runtime.queries[0]!.params.options]) {
        expect(options.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:32123");
        expect(options.env.ANTHROPIC_AUTH_TOKEN).toBe("b".repeat(43));
        expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
        expect(options.getOAuthToken).toBeUndefined();
      }
    } finally { await adapter.dispose(); }
  });
  test("keeps askpass in the original local task Query and refreshes its private route on resume", async () => {
    const sdk = new FakeSdkRuntime(); let route = "route-first";
    const taskShellEnv = vi.fn((context: AdapterContext) => ({ JOKO_INPUT_HANDOFF_ROUTE: `${context.sessionId}:${route}`, SUDO_ASKPASS: "/private/askpass" }));
    const adapter = adapterFor(sdk, { taskShellEnv });
    const first = { ...contextFor().context, sessionId: "askpass-first" }, second = { ...contextFor().context, sessionId: "askpass-second" };
    try {
      const binding = await adapter.createSession(createInput(), first);
      await adapter.createSession(createInput(), second);
      expect(sdk.queries[0]!.params.options.env).toMatchObject({ JOKO_INPUT_HANDOFF_ROUTE: "askpass-first:route-first", SUDO_ASKPASS: "/private/askpass" });
      expect(sdk.queries[1]!.params.options.env).toMatchObject({ JOKO_INPUT_HANDOFF_ROUTE: "askpass-second:route-first" });
      await adapter.closeSession(binding, { ...first, binding }); route = "route-resumed";
      await adapter.resumeSession(binding, { ...first, binding });
      expect(sdk.queries.at(-1)!.params.options.env).toMatchObject({ JOKO_INPUT_HANDOFF_ROUTE: "askpass-first:route-resumed" });
      expect(sdk.queries[1]!.params.options.env).toMatchObject({ JOKO_INPUT_HANDOFF_ROUTE: "askpass-second:route-first" });
    } finally { await adapter.dispose(); }
  });

  test("does not grant the owner askpass route to a native read-only review", async () => {
    const sdk = new FakeSdkRuntime(), taskShellEnv = vi.fn(() => ({ JOKO_INPUT_HANDOFF_ROUTE: "private-owner-route" }));
    const adapter = adapterFor(sdk, { taskShellEnv });
    try {
      await adapter.createSession(createInput({ runtimePolicy: "review_read_only" }), contextFor(undefined, { runtimePolicy: "review_read_only" }).context);
      expect(taskShellEnv).not.toHaveBeenCalled();
      expect(sdk.queries[0]!.params.options.env).not.toHaveProperty("JOKO_INPUT_HANDOFF_ROUTE");
    } finally { await adapter.dispose(); }
  });

  test("waits for the durable Source confirmation before the SDK can consume the exact native input", async () => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const { context } = contextFor(binding, { operationId: "source-native-fence" });
    let confirm!: () => void, fingerprint = "";
    const confirmed = new Promise<void>(ready => { confirm = ready; });
    const sending = adapter.sendWithDurableNativeDispatchFence(textPrompt("Exact Source input"), context, async preparation => {
      fingerprint = preparation.inputFingerprint; expect(preparation.nativeHistory.activeLineage).toEqual([]); await confirmed;
    });
    try {
      await vi.waitFor(() => expect(fingerprint).toMatch(/^[a-f0-9]{64}$/u));
      expect(sdk.queries[0]!.receivedInputs).toHaveLength(0);
      await expect(adapter.setModel("claude-code", "model-a", context)).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
      confirm(); await sending;
      const native = sdk.queries[0]!.receivedInputs[0]!;
      sdk.messages.set(binding.nativeSessionId!, [historyMessage("user", native.uuid!, binding.nativeSessionId!, native.message)]);
      const history = await adapter.getNativeHistoryProjection(context);
      expect(history.events.find(event => event.projectionKind === "message_user")?.metadata?.fields["nativeDispatchFingerprint"]).toBe(fingerprint);
    } finally { confirm(); await sending.catch(() => {}); await adapter.dispose(); }
  });

  test.each(["rejected", "history changed"] as const)("keeps native input unread when durable Source confirmation is %s", async failure => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk);
    const binding = await adapter.createSession(createInput(), contextFor().context), { context } = contextFor(binding, { operationId: "source-native-rejected" });
    try {
      await expect(adapter.sendWithDurableNativeDispatchFence(textPrompt("Undispatched input"), context, async () => {
        if (failure === "rejected") throw new Error("Source persistence unavailable");
        sdk.messages.set(binding.nativeSessionId!, [historyMessage("user", randomUUID(), binding.nativeSessionId!, { role: "user", content: "Another writer" })]);
      })).rejects.toThrow();
      expect(sdk.queries[0]!.receivedInputs).toHaveLength(0);
    } finally { await adapter.dispose(); }
  });

  test("blocks shell desktop input before Full Access and forwards source searches to native review", async () => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk);
    const review = vi.fn(async () => ({ verdict: "allow" as const, authorizationRevision: "original" }));
    const nativeToolAuthorization = { required: true, capture: () => "original", assertCurrent: () => {}, review };
    const binding = await adapter.createSession(createInput({ permissionMode: "bypassPermissions" }), { ...contextFor().context, nativeToolAuthorization });
    const source = { ...contextFor(binding, { operationId: "shell-input" }).context, nativeToolAuthorization };
    try {
      await adapter.send(textPrompt("Check the tool"), source);
      const hook = sdk.queries.at(-1)!.params.options.hooks!.PreToolUse![0]!.hooks[0]!;
      const call = (id: string, command: string) => hook({ hook_event_name: "PreToolUse", session_id: binding.nativeSessionId!,
        transcript_path: "unused", cwd: target.workspaceRoot, tool_name: "Bash", tool_use_id: id,
        tool_input: { command } }, id, { signal: source.signal });
      await expect(call("blocked", "xdotool key X")).resolves.toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("SHELL_DESKTOP_INPUT_NOT_ALLOWED") }
      });
      expect(review).not.toHaveBeenCalled();
      await expect(call("inspect", "rg 'xdotool key' src")).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
      expect(review).toHaveBeenCalledOnce();
    } finally { await adapter.dispose(); }
  });

  test("observes edit mode and checks native PreToolUse authority even when file edits bypass canUseTool", async () => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk); let current = true;
    const review = vi.fn(async () => ({ verdict: "allow" as const, authorizationRevision: "original" }));
    const nativeToolAuthorization = { required: true, capture: () => "original", assertCurrent: () => { if (!current) throw new Error("Revoked"); }, review };
    const binding = await adapter.createSession(createInput({ permissionMode: "acceptEdits" }), { ...contextFor().context, nativeToolAuthorization });
    const source = { ...contextFor(binding, { operationId: "native-edit" }).context, nativeToolAuthorization };
    try {
      await adapter.send(textPrompt("Write the approved draft"), source);
      const query = sdk.queries.at(-1)!, hook = query.params.options.hooks!.PreToolUse![0]!.hooks[0]!;
      const input = { hook_event_name: "PreToolUse" as const, session_id: binding.nativeSessionId!, transcript_path: "unused", cwd: target.workspaceRoot,
        tool_name: "Write", tool_use_id: "write-action", tool_input: { file_path: join(target.workspaceRoot, "draft.md"), content: "draft" } };
      expect(query.params.options.permissionMode).toBe("acceptEdits");
      await expect(hook(input, "write-action", { signal: source.signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: input.tool_input } });
      current = false;
      await expect(hook(input, "write-action", { signal: source.signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(review).toHaveBeenCalledOnce();
    } finally { await adapter.dispose(); }
  });
  test("rechecks the directories actually installed on the Query after asynchronous tool review", async () => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk);
    const approval = { id: "old-approval", path: process.cwd(), access: "read_write" as const };
    let revoked = false;
    const assertExtraDirectoriesCurrent: NonNullable<AdapterContext["assertExtraDirectoriesCurrent"]> = (directories) => {
      if (revoked && directories.some((entry) => entry.id === approval.id)) throw new Error("Directory approval was removed.");
    };
    const review = vi.fn(async () => ({ verdict: "default" as const }));
    const nativeToolAuthorization = { required: false, capture: () => "policy", assertCurrent: () => {}, review };
    try {
      const binding = await adapter.createSession(createInput({ permissionMode: "bypassPermissions" }),
        { ...contextFor().context, assertExtraDirectoriesCurrent, extraDirectories: [approval] });
      const source = { ...contextFor(binding, { operationId: "read-after-directory-removal" }).context,
        extraDirectories: [], assertExtraDirectoriesCurrent, nativeToolAuthorization };
      await adapter.send(textPrompt("Read the file"), source);
      const query = sdk.queries.at(-1)!;
      expect(query.params.options.additionalDirectories).toEqual([approval.path]);
      const hook = query.params.options.hooks!.PreToolUse![0]!.hooks[0]!;
      const input = { hook_event_name: "PreToolUse" as const, session_id: binding.nativeSessionId!, transcript_path: "unused",
        cwd: target.workspaceRoot, tool_name: "Read", tool_use_id: "old-directory", tool_input: { file_path: join(approval.path, "private.txt") } };
      await expect(hook(input, "old-directory", { signal: source.signal })).resolves.toEqual({ continue: true });
      review.mockImplementationOnce(async () => { revoked = true; return { verdict: "default" as const }; });
      await expect(hook(input, "old-directory", { signal: source.signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      await expect(hook(input, "old-directory", { signal: source.signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(review).toHaveBeenCalledTimes(2);
    } finally { await adapter.dispose(); }
  });
  test.each(["Read", "Write", "Bash", "mcp__server__read"])("enforces ordinary host policy for automatic %s tools in Full Access", async toolName => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk);
    const review = vi.fn(async () => ({ verdict: "block" as const, reason: "Ordered owner policy denies this action.", authorizationRevision: "policy-2" }));
    const authority = { required: false, capture: () => "policy-2", assertCurrent: () => {}, review };
    const binding = await adapter.createSession(createInput({ permissionMode: "bypassPermissions" }), { ...contextFor().context, nativeToolAuthorization: authority });
    const source = { ...contextFor(binding, { operationId: "native-policy" }).context, nativeToolAuthorization: authority };
    try {
      await adapter.send(textPrompt("Perform the action"), source);
      const query = sdk.queries.at(-1)!, hook = query.params.options.hooks!.PreToolUse![0]!.hooks[0]!;
      const input = { hook_event_name: "PreToolUse" as const, session_id: binding.nativeSessionId!, transcript_path: "unused", cwd: target.workspaceRoot,
        tool_name: toolName, tool_use_id: "automatic-action", tool_input: { file_path: join(target.workspaceRoot, "private.txt"), command: "pwd" } };
      await expect(hook(input, "automatic-action", { signal: source.signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(review).toHaveBeenCalledOnce();
    } finally { await adapter.dispose(); }
  });
  test.each(["allow", "deny", "revoked"] as const)("uses a real owner permission for native Ask in Full Access (%s)", async outcome => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk); let current = true;
    const authority = { required: false, capture: () => "policy-2", assertCurrent: () => { if (!current) throw new Error("Policy changed"); },
      review: async () => ({ verdict: "ask" as const, authorizationRevision: "policy-2" }) };
    const binding = await adapter.createSession(createInput({ permissionMode: "bypassPermissions" }), { ...contextFor().context, nativeToolAuthorization: authority });
    const requestInteraction = vi.fn(async (): Promise<InteractionDecision> => {
      if (outcome === "revoked") current = false;
      return { kind: "selected", value: outcome === "deny" ? "deny_once" : "allow_once" };
    });
    const source = { ...contextFor(binding, { operationId: "native-ask", requestInteraction }).context, nativeToolAuthorization: authority };
    try {
      await adapter.send(textPrompt("Read the policy-scoped file"), source);
      const hook = sdk.queries.at(-1)!.params.options.hooks!.PreToolUse![0]!.hooks[0]!;
      const input = { hook_event_name: "PreToolUse" as const, session_id: binding.nativeSessionId!, transcript_path: "unused", cwd: target.workspaceRoot,
        tool_name: "Read", tool_use_id: "read-ask", tool_input: { file_path: join(target.workspaceRoot, "private.txt") } };
      await expect(hook(input, "read-ask", { signal: source.signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: outcome === "allow" ? "allow" : "deny" } });
      expect(requestInteraction).toHaveBeenCalledOnce();
      expect(requestInteraction).toHaveBeenCalledWith(expect.objectContaining({
        summary: `Read file\n${input.tool_input.file_path}`, choices: ["allow_once", "deny_once"]
      }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    } finally { await adapter.dispose(); }
  });
  test.each([{ withImage: false, tidy: false }, { withImage: true, tidy: false }, { withImage: false, tidy: true }])("uses a temporary tool-free native Query for exact-model review and retires it (images=$withImage, tidy=$tidy)", async ({ withImage, tidy }) => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk), allowed = vi.fn();
    try {
      const result = adapter.inferNativeText({ system: "Review the action", user: "Exact action", providerId: "claude-code", modelId: "model-a", images: withImage ? [{ data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }] : [],
        maxTokens: 1500, backendInstanceGeneration: INSTANCE_GENERATION, signal: new AbortController().signal,
        ...(tidy ? { purpose: "memory_tidy", timeoutMs: 12 * 60_000 } : { timeoutMs: 10_000 }), assertCurrent: () => {}, assertModelAllowed: allowed });
      await eventually(() => sdk.queries.length === 1);
      const query = sdk.queries[0]!;
      expect(query.params.options).toMatchObject({ model: "model-a", persistSession: false, tools: [], agents: {}, skills: [], settingSources: [], strictMcpConfig: true, mcpServers: {}, additionalDirectories: [] });
      expect(query.params.options.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"]).toBe("1500");
      await eventually(() => query.receivedInputs.length === 1);
      expect(query.receivedInputs[0]!.message.content).toEqual(withImage ? [{ type: "text", text: "Exact action" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } }] : "Exact action");
      query.push(resultMessage(query.params.options.sessionId!, { result: '{"verdict":"allow","reason":"In scope"}', totalCostUsd: 0 }));
      await expect(result).resolves.toContain('"verdict":"allow"');
      expect(allowed).toHaveBeenCalledWith("claude-code", "model-a"); expect(sdk.retiredQueries).toContain(query);
    } finally { await adapter.dispose(); }
  });
  test("retires a pending native text Query when the original owner cancels", async () => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk), owner = new AbortController();
    try {
      const result = adapter.inferNativeText({ system: "Review", user: "Action", providerId: "claude-code", modelId: "model-a",
        backendInstanceGeneration: INSTANCE_GENERATION, signal: owner.signal, timeoutMs: 10_000, assertCurrent: () => owner.signal.throwIfAborted(), assertModelAllowed: () => {} });
      await eventually(() => sdk.queries.length === 1); owner.abort(); await expect(result).rejects.toThrow();
      expect(sdk.retiredQueries).toContain(sdk.queries[0]);
    } finally { await adapter.dispose(); }
  });
  test("removes the original text inference directory even when native retirement throws", async () => {
    const sdk = new FakeSdkRuntime(), adapter = adapterFor(sdk);
    try {
      const result = adapter.inferNativeText({ system: "Review", user: "Action", providerId: "claude-code", modelId: "model-a",
        backendInstanceGeneration: INSTANCE_GENERATION, signal: new AbortController().signal, timeoutMs: 10_000,
        assertCurrent: () => undefined, assertModelAllowed: () => undefined });
      await eventually(() => sdk.queries.length === 1);
      const query = sdk.queries[0]!;
      const close = vi.spyOn(query, "close").mockImplementation(() => { throw new Error("Native close failed."); });
      sdk.retirementFailure = true;
      query.push(resultMessage(query.params.options.sessionId!, { result: "", totalCostUsd: 0 }));
      await expect(result).rejects.toThrow("Native text inference produced no bounded answer.");
      expect(close).toHaveBeenCalledOnce();
      expect(sdk.retiredQueries).toContain(query);
      await expect(access(query.params.options.cwd!)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await adapter.dispose(); }
  });
  test("projects native system compaction and retry facts once without dispatching another input", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "native-system-facts" });
      await adapter.send(textPrompt("one input"), active.context);
      const query = runtime.queries[0]!;
      const started = { type: "system", subtype: "status", status: "compacting", uuid: randomUUID(), session_id: binding.nativeSessionId };
      query.push(started); query.push(started);
      await eventually(() => active.events.some(event => event.type === "compaction" && event.state === "started"));
      expect((await adapter.inspectSession(binding, active.context)).compacting).toBe(true);
      const retry = { type: "system", subtype: "api_retry", attempt: 2, max_retries: 4, retry_delay_ms: 2500,
        error_status: 529, error: "overloaded_error", uuid: randomUUID(), session_id: binding.nativeSessionId };
      query.push(retry); query.push(retry);
      query.push({ ...retry, attempt: -1, uuid: randomUUID() });
      query.push({ ...retry, max_retries: 1.5, uuid: randomUUID() });
      const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: {
        trigger: "auto", pre_tokens: 12000, post_tokens: 3000 }, uuid: randomUUID(), session_id: binding.nativeSessionId };
      query.push(boundary); query.push(boundary);
      await eventually(() => active.events.some(event => event.type === "compaction" && event.state === "completed"));
      const compactions = active.events.filter(event => event.type === "compaction");
      expect(compactions).toEqual([
        expect.objectContaining({ type: "compaction", state: "started", reason: "native" }),
        expect.objectContaining({ type: "compaction", state: "completed", reason: "auto", automatic: true,
          boundaryEntryId: boundary.uuid, tokensBefore: 12000, tokensAfter: 3000 })
      ]);
      expect(compactions[0]!.compactionId).toBe(compactions[1]!.compactionId);
      expect((await adapter.inspectSession(binding, active.context)).compacting).toBe(false);
      expect(active.events.filter(event => event.type === "retry")).toEqual([
        expect.objectContaining({ state: "waiting", attempt: 2, maxAttempts: 4, delayMs: 2500 })
      ]);
      expect(active.events.some(event => event.type === "done")).toBe(false);
      query.push(assistantMessage(binding.nativeSessionId!, randomUUID(), [{ type: "text", text: "Recovered response" }]));
      query.push(resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.03 }));
      await eventually(() => active.events.some(event => event.type === "done"));
      expect(active.events.filter(event => event.type === "retry").map(event => event.state)).toEqual(["waiting", "succeeded"]);
      expect(active.events.filter(event => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);
      expect(active.events.find(event => event.type === "usage")).toMatchObject({ usage: { contextTokens: 3000 } });
      expect(query.receivedInputs).toHaveLength(1);

      const continued = contextFor(binding, { operationId: "after-native-compaction" });
      await adapter.send(textPrompt("A normal turn on the same query"), continued.context);
      const assistant = assistantMessage(binding.nativeSessionId!, randomUUID(), [{ type: "text", text: "New context reading" }]);
      query.push({ ...assistant, message: { ...assistant.message, usage: {
        input_tokens: 17, output_tokens: 8, cache_read_input_tokens: 23, cache_creation_input_tokens: 31
      } } });
      const terminal = resultMessage(binding.nativeSessionId!, { result: "Done again", totalCostUsd: 0.07 });
      query.push({ ...terminal, modelUsage: { "model-a": { ...terminal.modelUsage["model-a"],
        inputTokens: 27, outputTokens: 13, cacheReadInputTokens: 25, cacheCreationInputTokens: 32
      } } });
      await eventually(() => continued.events.some(event => event.type === "done"));
      expect(continued.events.find(event => event.type === "usage")).toMatchObject({ usage: { contextTokens: 71, cost: 0.07 } });
      expect((await adapter.inspectSession(binding, continued.context)).usage).toMatchObject({ contextTokens: 71, cost: 0.07 });
      expect(runtime.queries).toEqual([query]);
      expect(query.receivedInputs).toHaveLength(2);
    } finally { await adapter.dispose(); }
  });

  test.each(["completed", "aborted", "completed-after-stop"] as const)("accepts a manual compact before turn init and settles its native outcome: %s", async (outcome) => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: false });
    const adapter = adapterFor(runtime, { admissionTimeoutMs: 1_000 });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const nativeId = binding.nativeSessionId!;
      const query = runtime.queries[0]!;
      const previous = contextFor(binding, { operationId: "prior-initialized-input" });
      const initial = adapter.send(textPrompt("Build a little history first"), previous.context);
      await eventually(() => query.receivedInputs.length === 1);
      query.push(systemInit(nativeId));
      await initial;
      query.push(resultMessage(nativeId, { result: "Original answer", totalCostUsd: 0 }));
      await eventually(() => previous.events.some((event) => event.type === "done"));

      const compact = contextFor(binding, { operationId: "native-manual-compact" });
      const accepted = adapter.send(textPrompt("/compact"), compact.context);
      await eventually(() => query.receivedInputs.length === 2);
      query.push({ type: "system", subtype: "status", status: "compacting", uuid: randomUUID(), session_id: nativeId });
      // Keep the per-turn init unsent until the already-running native work is acknowledged.
      await expect(accepted).resolves.toBeUndefined();
      await eventually(() => compact.events.some((event) => event.type === "compaction" && event.state === "started"));
      expect(query.receivedInputs[1]!.message.content).toBe("/compact");
      if (outcome !== "completed") await adapter.abort(compact.context);
      query.push(systemInit(nativeId));
      if (outcome !== "aborted") {
        query.push({ type: "system", subtype: "compact_boundary", session_id: nativeId, uuid: randomUUID(),
          compact_metadata: { trigger: "manual", pre_tokens: 12_000, post_tokens: 2_000 } });
      }
      query.push(resultMessage(nativeId, { result: outcome === "aborted" ? "Compaction canceled." : "Compacted", totalCostUsd: 0 }));
      await eventually(() => compact.events.some((event) => event.type === "done"));
      expect(compact.events).toContainEqual({ type: "done", outcome: outcome === "aborted" ? "aborted" : "completed" });
      const compactions = compact.events.filter((event) => event.type === "compaction");
      expect(compactions.at(-1)).toMatchObject({ reason: "manual", state: outcome === "aborted" ? "aborted" : "completed" });
      expect((await adapter.inspectSession(binding, compact.context)).compacting).toBe(false);
      expect(query.closeCalls).toBe(0);
      expect(query.interruptCalls).toBe(outcome === "completed" ? 0 : 1);
    } finally { await adapter.dispose(); }
  });

  test.each(["compacted", "noop"] as const)("keeps the explicit compact command in the current native Query without a conversation Run: %s", async (outcome) => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: false });
    runtime.queryInitialization = { ...initialization(), commands: [{ name: "compact", description: "Compact", argumentHint: "" }] };
    const adapter = adapterFor(runtime);
    try {
      const base = contextFor();
      const binding = await adapter.createSession(createInput(), base.context);
      const nativeId = binding.nativeSessionId!;
      const query = runtime.queries[0]!;
      const previous = contextFor(binding, { operationId: "typed-compact-original-input" });
      const ordinary = adapter.send(textPrompt("One ordinary turn"), previous.context);
      await eventually(() => query.receivedInputs.length === 1);
      query.push(systemInit(nativeId));
      await ordinary;
      query.push(resultMessage(nativeId, { result: "Original reply", totalCostUsd: 0 }));
      await eventually(() => previous.events.some((event) => event.type === "done"));

      const context = contextFor(binding, { operationId: "original-compact-control" });
      let settled = false;
      const control = adapter.compact("Keep decisions", context.context).then((receipt) => { settled = true; return receipt; });
      await eventually(() => query.receivedInputs.length === 2);
      expect(query.receivedInputs[1]!.message.content).toBe("/compact Keep decisions");
      expect(runtime.queries).toHaveLength(1);
      query.push({ type: "system", subtype: "status", status: "compacting", uuid: randomUUID(), session_id: nativeId });
      query.push(systemInit(nativeId));
      await eventually(() => base.events.some((event) => event.type === "compaction" && event.state === "started"));
      if (outcome === "compacted") {
        query.push({ type: "system", subtype: "compact_boundary", session_id: nativeId, uuid: randomUUID(),
          compact_metadata: { trigger: "manual", pre_tokens: 12_000, post_tokens: 2_000 } });
        await eventually(() => base.events.some((event) => event.type === "compaction" && event.state === "completed"));
      }
      expect(settled).toBe(false);
      query.push(resultMessage(nativeId, { result: outcome === "compacted" ? "Compacted" : "Not enough messages to compact.", totalCostUsd: 0 }));
      await expect(control).resolves.toBe(outcome);
      expect(context.events).toEqual([]);
      expect(base.events.some((event) => event.type === "message_complete" || event.type === "done")).toBe(false);
      expect((await adapter.inspectSession(binding, context.context)).compacting).toBe(false);
    } finally { await adapter.dispose(); }
  });

  test("retains native system failure and exhausted retry facts without exposing native error text", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "native-system-failure" });
      await adapter.send(textPrompt("one input"), active.context);
      const query = runtime.queries[0]!;
      query.push({ type: "system", subtype: "api_retry", attempt: 3, max_retries: 3, retry_delay_ms: 100,
        error_status: 529, error: "private-native-token", uuid: randomUUID(), session_id: binding.nativeSessionId });
      query.push({ type: "system", subtype: "status", status: "compacting", uuid: randomUUID(), session_id: binding.nativeSessionId });
      query.push({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "private-native-token",
        uuid: randomUUID(), session_id: binding.nativeSessionId });
      await eventually(() => active.events.some(event => event.type === "compaction" && event.state === "failed"));
      expect((await adapter.inspectSession(binding, active.context)).compacting).toBe(false);
      const failed = active.events.find(event => event.type === "compaction" && event.state === "failed");
      expect(failed).toMatchObject({ error: { code: "CLAUDE_CODE_COMPACTION_FAILED", stateMayHaveChanged: true } });
      expect(failed).not.toHaveProperty("tokensAfter");
      query.push({ ...resultMessage(binding.nativeSessionId!, { result: "", totalCostUsd: 0 }), is_error: true, subtype: "error_during_execution" });
      await eventually(() => active.events.some(event => event.type === "done"));
      expect(active.events.filter(event => event.type === "retry").map(event => event.state)).toEqual(["waiting", "exhausted"]);
      expect(JSON.stringify(active.events)).not.toContain("private-native-token");
      expect(query.receivedInputs).toHaveLength(1);
    } finally { await adapter.dispose(); }
  });

  test("accounts for explicit compaction on its own operation before both later turns", async () => {
    const sdk = new FakeSdkRuntime({ autoAdmitTurns: false });
    sdk.queryInitialization = { ...initialization(), commands: [{ name: "compact", description: "Compact", argumentHint: "" }] };
    const adapter = adapterFor(sdk);
    try {
      const base = contextFor();
      const binding = await adapter.createSession(createInput(), base.context);
      const nativeId = binding.nativeSessionId!;
      const query = sdk.queries[0]!;
      const complete = (sequence: number, reply: string) => {
        const result = resultMessage(nativeId, { result: reply, totalCostUsd: sequence / 50 });
        const assistant = assistantMessage(nativeId, randomUUID(), [{ type: "text", text: reply }]);
        query.push({ ...assistant, message: { ...assistant.message, usage: result.usage } });
        query.push({ ...result, modelUsage: { "model-a": { ...result.modelUsage["model-a"],
          inputTokens: 10 * sequence, outputTokens: 5 * sequence, cacheReadInputTokens: 2 * sequence, cacheCreationInputTokens: sequence } } });
      };
      const turn = async (sequence: number) => {
        const bound = contextFor(binding, { operationId: `metered-turn-${sequence}` });
        const admitted = adapter.send(textPrompt(`Input ${sequence}`), bound.context);
        await eventually(() => query.receivedInputs.length === sequence);
        query.push(systemInit(nativeId));
        await admitted;
        complete(sequence, `Reply ${sequence}`);
        await eventually(() => bound.events.some(event => event.type === "done"));
        return bound.events.find(event => event.type === "usage");
      };
      expect(await turn(1)).toMatchObject({ usage: { totalTokens: 18, cost: 0.02, nativeAccounting: { costComplete: true } } });

      const compact = contextFor(binding, { operationId: "metered-explicit-compact" });
      const confirmation = adapter.compact(undefined, compact.context);
      await eventually(() => query.receivedInputs.length === 2);
      query.push(systemInit(nativeId));
      query.push({ type: "system", subtype: "compact_boundary", session_id: nativeId, uuid: randomUUID(),
        compact_metadata: { trigger: "manual", pre_tokens: 12_000, post_tokens: 2_000 } });
      complete(2, "Compacted");
      await expect(confirmation).resolves.toBe("compacted");
      expect(compact.events).toEqual([expect.objectContaining({ type: "usage", usage: expect.objectContaining({ totalTokens: 36, cost: 0.04 }) })]);
      expect(await turn(3)).toMatchObject({ usage: { totalTokens: 54, cost: 0.06, nativeAccounting: { costComplete: true } } });
      expect(await turn(4)).toMatchObject({ usage: { totalTokens: 72, cost: 0.08, nativeAccounting: { costComplete: true } } });
    } finally { await adapter.dispose(); }
  });

  test("keeps native system compaction unknown when a null status and Result lack a terminal receipt", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "native-system-unknown" });
      await adapter.send(textPrompt("one input"), active.context);
      const query = runtime.queries[0]!;
      query.push({ type: "system", subtype: "status", status: "compacting", uuid: randomUUID(), session_id: binding.nativeSessionId });
      query.push({ type: "system", subtype: "status", status: null, uuid: randomUUID(), session_id: binding.nativeSessionId });
      query.push(resultMessage(binding.nativeSessionId!, { result: "Unconfirmed compact", totalCostUsd: 0.03 }));
      await eventually(() => active.events.some(event => event.type === "done"));
      expect(active.events.filter(event => event.type === "compaction").map(event => event.state)).toEqual(["started"]);
      expect(active.events).toContainEqual(expect.objectContaining({ type: "error", terminal: true,
        error: expect.objectContaining({ code: "CLAUDE_CODE_COMPACTION_OUTCOME_UNKNOWN", stateMayHaveChanged: true }) }));
      expect(active.events.filter(event => event.type === "done")).toEqual([{ type: "done", outcome: "failed" }]);
      expect(active.events.find(event => event.type === "usage")).toMatchObject({ usage: { cost: 0.03 } });
      expect(active.events.some(event => event.type === "message_complete")).toBe(false);
      await eventually(() => query.closeCalls > 0);
      expect(query.receivedInputs).toHaveLength(1);
    } finally { await adapter.dispose(); }
  });

  test("projects native system idle compaction on its Query owner and keeps absent counters absent", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    try {
      const owner = contextFor();
      const binding = await adapter.createSession(createInput(), owner.context);
      const first = contextFor(binding, { operationId: "native-system-idle-first" });
      await adapter.send(textPrompt("first"), first.context);
      const query = runtime.queries[0]!;
      query.push(resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.03 }));
      await eventually(() => first.events.some(event => event.type === "done"));
      query.push({ type: "system", subtype: "status", status: "compacting", uuid: randomUUID(), session_id: binding.nativeSessionId });
      await eventually(() => owner.events.some(event => event.type === "compaction" && event.state === "started"));
      const next = contextFor(binding, { operationId: "native-system-idle-next" });
      await expect(adapter.send(textPrompt("next"), next.context)).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
      expect(query.receivedInputs).toHaveLength(1);
      query.push({ type: "system", subtype: "status", status: null, compact_result: "success", uuid: randomUUID(), session_id: binding.nativeSessionId });
      await eventually(() => owner.events.some(event => event.type === "compaction" && event.state === "completed"));
      const completed = owner.events.find(event => event.type === "compaction" && event.state === "completed");
      expect(completed).not.toHaveProperty("tokensBefore");
      expect(completed).not.toHaveProperty("tokensAfter");
      expect((await adapter.inspectSession(binding, next.context)).compacting).toBe(false);
      await adapter.send(textPrompt("next"), next.context);
      query.push(resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.04 }));
      await eventually(() => next.events.some(event => event.type === "done"));
      expect(query.receivedInputs).toHaveLength(2);
    } finally { await adapter.dispose(); }
  });

  test("accounts fresh root and native child frames once and excludes saved usage after Query resume and reopen", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const observedUsage = (input_tokens: number, output_tokens: number) => ({ input_tokens, output_tokens,
      cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    const cumulative = (inputTokens: number, outputTokens: number, costUSD: number) => ({ inputTokens, outputTokens,
      cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const first = contextFor(binding, { operationId: "first-accounting-turn" });
      await adapter.send(textPrompt("first"), first.context);
      const root = assistantMessage(binding.nativeSessionId!, "root-usage", [{ type: "text", text: "Root" }]);
      const child = childAssistantMessage(binding.nativeSessionId!, "child-usage", "native-child-tool", [{ type: "text", text: "Child" }], "model-b");
      const rootFrame = { ...root, message: { ...root.message, usage: observedUsage(10, 5) } };
      const childFrame = { ...child, message: { ...child.message, usage: observedUsage(2, 1) } };
      runtime.queries[0]!.push(rootFrame); runtime.queries[0]!.push(rootFrame);
      runtime.queries[0]!.push(childFrame); runtime.queries[0]!.push(childFrame);
      runtime.queries[0]!.push({ ...resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.03 }),
        modelUsage: { "model-a": cumulative(10, 5, 0.02), "model-b": cumulative(2, 1, 0.01) } });
      await eventually(() => first.events.some(event => event.type === "done"));
      const firstUsage = first.events.find((event): event is Extract<EventPayload, { type: "usage" }> => event.type === "usage")!.usage;
      expect(firstUsage).toMatchObject({ totalTokens: 18, cost: 0.03,
        nativeAccounting: { tokensComplete: true, costComplete: true, costEstimated: true } });
      await adapter.closeSession(binding, contextFor(binding).context);

      const sources = [firstUsage.nativeAccounting!.sourceId];
      for (const [index, total] of [20, 30].entries()) {
        const restored = await adapter.resumeSession(binding, contextFor(binding).context);
        expect(restored.usage).toBeUndefined();
        const active = contextFor(binding, { operationId: `resumed-accounting-${index}` });
        await adapter.send(textPrompt("new input"), active.context);
        const query = runtime.queries.at(-1)!;
        expect(query.params.options.resume).toBe(binding.nativeSessionId);
        const reply = assistantMessage(binding.nativeSessionId!, `current-reply-${index}`, [{ type: "text", text: "Current" }]);
        const frame = { ...reply, message: { ...reply.message, usage: observedUsage(10, 5) } };
        query.push(frame); query.push(frame);
        query.push({ ...resultMessage(binding.nativeSessionId!, { result: "Current", totalCostUsd: 0.05 + index * 0.02 }),
          modelUsage: { "model-a": cumulative(total, total / 2, 0.04 + index * 0.02), "model-b": cumulative(2, 1, 0.01) } });
        await eventually(() => active.events.some(event => event.type === "done"));
        const usage = active.events.find((event): event is Extract<EventPayload, { type: "usage" }> => event.type === "usage")!.usage;
        expect(usage).toMatchObject({ totalTokens: 15, cost: 0,
          nativeAccounting: { tokensComplete: false, costComplete: false, costEstimated: true } });
        expect(sources).not.toContain(usage.nativeAccounting!.sourceId);
        sources.push(usage.nativeAccounting!.sourceId);
        expect((await adapter.inspectSession(binding, contextFor(binding).context)).usage).toEqual(usage);
        await adapter.closeSession(binding, contextFor(binding).context);
      }
    } finally { await adapter.dispose(); }
  });

  test("emits native model substitution only on the owning assistant result and preserves the selected model", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    runtime.probeInitialization = runtime.queryInitialization = { ...initialization(), models: [
      { ...initialization().models[0]!, value: "claude-fable-5" },
      { ...initialization().models[1]!, value: "claude-opus-4-8" }
    ] };
    const adapter = adapterFor(runtime);
    try {
      const binding = await adapter.createSession(createInput({ modelId: "claude-fable-5" }), contextFor().context);
      const active = contextFor(binding, { operationId: "substitution-turn" });
      const observed: unknown[] = [];
      await adapter.send(textPrompt("first"), { ...active.context, emit: async (payload, metadata) => {
        const identity = metadata?.fields["nativeResponseIdentity"];
        if (typeof identity === "string") observed.push(JSON.parse(identity));
        await active.context.emit(payload, metadata);
      } });
      const query = runtime.queries[0]!;
      const reply = assistantMessage(binding.nativeSessionId!, "replacement-reply", [{ type: "text", text: "Done" }]);
      query.push(childAssistantMessage(binding.nativeSessionId!, "child-only", "separate-agent", [], "private-child-model"));
      query.push({ ...reply, message: { ...reply.message, model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 5 } } });
      query.push({ ...resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.02 }),
        modelUsage: { "claude-opus-4-8": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });
      await eventually(() => active.events.some(event => event.type === "done"));
      expect(active.events.filter(event => event.type === "message_complete")).toMatchObject([{ modelSubstitution: {
        selectedModelId: "claude-fable-5", actualModelId: "claude-opus-4-8"
      } }]);
      expect(query.params.options.model).toBe("claude-fable-5");
      expect(query.modelCalls).toEqual([]);
      expect(observed).toEqual([{ observedModels: ["claude-opus-4-8"], requestIds: [reply.message.id], truncated: false }]);
    } finally { await adapter.dispose(); }
  });
  test("preserves native model metadata presence independently of known capacity estimates", async () => {
    const runtime = new FakeSdkRuntime(), adapter = adapterFor(runtime);
    runtime.probeInitialization = runtime.queryInitialization = { ...initialization(), models: [
      { value: "claude-opus-5-5", displayName: "Native model", description: "Native description", supportsEffort: true, supportedEffortLevels: ["high"], supportsFastMode: false },
      { value: "future-model", displayName: "Future", description: "Future description" },
      { value: "claude-haiku-5-5", displayName: "Effort disabled", description: "Disabled by the SDK", supportsEffort: false },
      { value: "claude-sonnet-5-5", displayName: "Effort omitted", description: "No effort declaration" },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus alias", description: "Native alias", supportsFastMode: true }
    ] };
    try {
      const models = (await adapter.describe()).models;
      expect(models[0]).toMatchObject({ description: "Native description", declaredSupportsFastMode: false, supportsFastMode: false,
        contextWindowSource: "estimated", maxOutputTokensSource: "estimated", protocolMode: "matching" });
      expect(models[0]).toMatchObject({ defaultEffort: "high", thinkingLevels: ["high"] });
      expect(models[0]!.declaredSupportsImages).toBeUndefined();
      expect(models[1]!.defaultEffort).toBeUndefined(); expect(models[1]!.declaredSupportsFastMode).toBeUndefined(); expect(models[1]!.contextWindowSource).toBeUndefined();
      expect(models[2]!.thinkingLevels).toEqual([]);
      expect(models[2]!.defaultEffort).toBeUndefined();
      expect(models[3]!.thinkingLevels).toContain("medium");
      expect(models[4]).toMatchObject({ modelId: "opus", supportsFastMode: true, contextWindow: 1_000_000,
        maxOutputTokens: 128_000, supportsImages: true, pricing: models[0]!.pricing });
      const binding = await adapter.createSession(createInput({ providerId: "claude-code", modelId: "claude-opus-5-5" }), contextFor().context);
      const context = contextFor(binding).context;
      await expect(adapter.setEffort("medium", context)).rejects.toMatchObject({ publicError: { code: "EFFORT_UNAVAILABLE" } });
      await expect(adapter.setEffort(models[0]!.defaultEffort!, context)).resolves.toBeUndefined();
      await expect(adapter.setFastMode(true, context)).rejects.toMatchObject({ publicError: { code: "FAST_MODE_UNAVAILABLE" } });
    } finally { await adapter.dispose(); }
  });
  test("applies working context to same UUID Query replacements and retains the active turn budget", async () => {
    const runtime = new FakeSdkRuntime(), adapter = adapterFor(runtime); let budget: number | undefined = 20_000, pct: number | undefined;
    const base = { ...contextFor().context, resolveModelWorkingContext: () => budget, resolveModelAutoCompactionThreshold: () => pct };
    try {
      const binding = await adapter.createSession(createInput({ providerId: "claude-code", modelId: "model-a" }), base);
      const bound = { ...base, binding, operationId: "context-first" };
      expect(runtime.queries[0]!.params.options.env).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: "20000", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "20000", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "18" });
      await adapter.send({ text: "first", images: [], files: [], mentions: [], disposition: "prompt" }, bound);
      budget = 100_000_000; pct = 78;
      await expect(adapter.refreshModelWorkingContext(bound)).rejects.toBeDefined();
      expect(runtime.queries).toHaveLength(1);
      runtime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
      await vi.waitFor(async () => expect((await adapter.inspectSession(binding, bound)).streaming).toBe(false));
      await adapter.refreshModelWorkingContext(bound);
      expect(runtime.retiredQueries).toContain(runtime.queries[0]);
      expect(runtime.queries[1]!.params.options).toMatchObject({ resume: binding.nativeSessionId, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "100000000", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000000", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "78" } });
      budget = undefined; await adapter.refreshModelWorkingContext(bound);
      expect(runtime.queries[2]!.params.options.resume).toBe(binding.nativeSessionId);
      expect(runtime.queries[2]!.params.options.env?.["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]).toBeUndefined();
      expect(runtime.queries[2]!.params.options.env?.["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"]).toBe("78");
      pct = 61; await adapter.refreshModelWorkingContext(bound);
      expect(runtime.queries[3]!.params.options).toMatchObject({ resume: binding.nativeSessionId, env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "61" } });
      budget = 20_000; await adapter.refreshModelWorkingContext(bound);
      expect(Number(runtime.queries[4]!.params.options.env?.["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"])).toBeCloseTo(12.2);
    } finally { await adapter.dispose(); }
  });

  test("keeps managed Claude wire models bound to declared provider capacity and accepts [1m] init echo for 1M managed models", async () => {
    const baseManaged = managedProviderFixture();
    const models: ProviderModel[] = [
      {
        providerId: "configured-provider", modelId: "claude-sonnet-4-6", displayName: "Local Sonnet 64K", api: "anthropic-messages",
        contextWindow: 64_000, maxOutputTokens: 4_096, supportsImages: true, supportsFastMode: false, thinkingLevels: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      },
      {
        providerId: "configured-provider", modelId: "claude-opus-5-5", displayName: "Managed Opus 1M", api: "anthropic-messages",
        contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, supportsFastMode: false, thinkingLevels: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }
    ];
    const port: ManagedProviderRuntimePort = {
      ...baseManaged.port,
      listModels: () => models,
      prepare: async (owner) => {
        const selected = models.find((model) => model.modelId === owner.modelId)!;
        return {
          providerId: owner.providerId, model: selected, thinkingLevelMap: Object.freeze({}), protocol: "anthropic-messages",
          revision: "rev-1", baseUrl: "http://127.0.0.1:31415/routes/fixture", apiKeyEnvironment: "JOKO_MODEL_PROXY_TOKEN",
          assertCurrent: () => undefined,
          activate: async () => ({ release: vi.fn() }),
          dispose: () => undefined
        };
      }
    };

    // 64K managed model named claude-sonnet-4-6 must NOT receive Anthropic's 1M estimate or [1m] suffix.
    const smallRuntime = new FakeSdkRuntime({ initialFrameOverrides: { model: "claude-sonnet-4-6" } });
    const smallAdapter = adapterFor(smallRuntime, {
      managedProviders: port,
      resolveSubagentModel: () => "claude-sonnet-4-6"
    });
    try {
      const binding = await smallAdapter.createSession(
        createInput({ providerId: "configured-provider", modelId: "claude-sonnet-4-6" }),
        contextFor().context
      );
      expect(smallRuntime.queries[0]!.params.options.model).toBe("claude-sonnet-4-6");
      expect(smallRuntime.queries[0]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBe("claude-sonnet-4-6");
      const source = contextFor(binding, { operationId: "managed-64k-turn" });
      await smallAdapter.send(textPrompt("hello"), {
        ...source.context,
        modelSelection: { providerId: "configured-provider", modelId: "claude-sonnet-4-6" }
      });
      smallRuntime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "ok", totalCostUsd: 0 }));
      await eventually(() => source.events.some((event) => event.type === "done"));
    } finally { await smallAdapter.dispose(); }

    // 1M managed model with 400K working context retains [1m] wire model, accepts [1m] init echo, and keeps product modelId.
    let workingBudget = 400_000;
    const largeRuntime = new FakeSdkRuntime({ initialFrameOverrides: { model: "claude-opus-5-5[1m]" } });
    const largeAdapter = adapterFor(largeRuntime, { managedProviders: port });
    const baseCtx = { ...contextFor().context, resolveModelWorkingContext: () => workingBudget };
    try {
      const binding = await largeAdapter.createSession(
        createInput({ providerId: "configured-provider", modelId: "claude-opus-5-5" }),
        baseCtx
      );
      expect(largeRuntime.queries[0]!.params.options.model).toBe("claude-opus-5-5[1m]");
      expect(largeRuntime.queries[0]!.params.options.env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"]).toBe("400000");
      const source = contextFor(binding, { operationId: "managed-1m-turn" });
      const boundCtx = {
        ...source.context,
        resolveModelWorkingContext: () => workingBudget,
        modelSelection: { providerId: "configured-provider", modelId: "claude-opus-5-5" }
      };
      await largeAdapter.send(textPrompt("hello 1m"), boundCtx);
      largeRuntime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "ok", totalCostUsd: 0 }));
      await eventually(() => source.events.some((event) => event.type === "done"));
      expect((await largeAdapter.inspectSession(binding, boundCtx)).modelId).toBe("claude-opus-5-5");
      workingBudget = 500_000;
      await largeAdapter.refreshModelWorkingContext(boundCtx);
      expect(largeRuntime.queries[1]!.params.options.model).toBe("claude-opus-5-5[1m]");
      expect(largeRuntime.queries[1]!.params.options.env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"]).toBe("500000");
    } finally { await largeAdapter.dispose(); }
  });

  test("matches native [1m] wire models echoed in initialization and normalizes alias [1m] init frames", async () => {
    // Non-alias native 1M model echoed with [1m] in initialization.models and system.init.
    const sonnetRuntime = new FakeSdkRuntime({ initialFrameOverrides: { model: "claude-sonnet-4-6[1m]" } });
    sonnetRuntime.queryInitialization = {
      ...initialization(),
      models: [
        { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "" },
        {
          value: "claude-sonnet-4-6[1m]", resolvedModel: "claude-sonnet-4-6[1m]",
          displayName: "Sonnet 4.6", description: "",
          supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"]
        }
      ]
    };
    const sonnetAdapter = adapterFor(sonnetRuntime);
    let budget = 400_000;
    const sonnetBase = { ...contextFor().context, resolveModelWorkingContext: () => budget };
    try {
      const binding = await sonnetAdapter.createSession(
        createInput({ providerId: "claude-code", modelId: "claude-sonnet-4-6" }),
        sonnetBase
      );
      expect(sonnetRuntime.queries[0]!.params.options.model).toBe("claude-sonnet-4-6[1m]");
      const source = contextFor(binding, { operationId: "native-sonnet-turn" });
      const bound = { ...source.context, resolveModelWorkingContext: () => budget };
      await sonnetAdapter.send(textPrompt("hello native sonnet"), bound);
      sonnetRuntime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "ok", totalCostUsd: 0 }));
      await eventually(() => source.events.some((event) => event.type === "done"));
      expect((await sonnetAdapter.inspectSession(binding, bound)).modelId).toBe("claude-sonnet-4-6");
      await expect(sonnetAdapter.setEffort("high", bound)).resolves.toBeUndefined();
      budget = 500_000;
      await sonnetAdapter.refreshModelWorkingContext(bound);
      expect(sonnetRuntime.queries[1]!.params.options.model).toBe("claude-sonnet-4-6[1m]");
    } finally { await sonnetAdapter.dispose(); }

    // Alias opus -> opus[1m] whose system.init reports resolvedModel claude-opus-5-5[1m].
    const opusRuntime = new FakeSdkRuntime({ initialFrameOverrides: { model: "claude-opus-5-5[1m]" } });
    const opusModels: ClaudeSdkInitializationResult["models"] = [
      {
        value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "",
        supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"], supportsFastMode: true
      }
    ];
    opusRuntime.probeInitialization = { ...initialization(), models: opusModels };
    opusRuntime.queryInitialization = { ...initialization(), models: opusModels };
    const opusAdapter = adapterFor(opusRuntime);
    try {
      await opusAdapter.describe();
      const binding = await opusAdapter.createSession(
        createInput({ providerId: "claude-code", modelId: "opus" }),
        contextFor().context
      );
      expect(opusRuntime.queries[0]!.params.options.model).toBe("opus[1m]");
      const source = contextFor(binding, { operationId: "native-opus-turn" });
      await opusAdapter.send(textPrompt("hello opus"), source.context);
      opusRuntime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "ok", totalCostUsd: 0 }));
      await eventually(() => source.events.some((event) => event.type === "done"));
      expect((await opusAdapter.inspectSession(binding, source.context)).modelId).toBe("claude-opus-5-5");
      await expect(opusAdapter.setFastMode(true, source.context)).resolves.toBeUndefined();
      await expect(opusAdapter.setEffort("high", source.context)).resolves.toBeUndefined();
    } finally { await opusAdapter.dispose(); }
  });

  test.each(["refresh", "resume"])("fences unconfirmed working context Query exit and restores the committed budget on %s", async (retry) => {
    const runtime = new FakeSdkRuntime(), adapter = adapterFor(runtime); let budget = 12_000;
    const base = { ...contextFor().context, resolveModelWorkingContext: () => budget };
    try {
      const binding = await adapter.createSession(createInput({ providerId: "claude-code", modelId: "model-a" }), base), bound = { ...base, binding };
      budget = 30_000; runtime.retirementFailure = true;
      await expect(adapter.refreshModelWorkingContext(bound)).rejects.toBeDefined();
      expect(runtime.queries).toHaveLength(1);
      budget = 12_000; runtime.retirementFailure = false;
      if (retry === "resume") await adapter.resumeSession(binding, bound);
      else await adapter.refreshModelWorkingContext(bound);
      expect(runtime.queries[1]!.params.options).toMatchObject({ resume: binding.nativeSessionId, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "12000" } });
      await adapter.send(textPrompt("after retry"), { ...bound, operationId: "after-context-retry" });
      expect(runtime.queries).toHaveLength(2);
    } finally { runtime.retirementFailure = false; await adapter.dispose(); }
  });

  test("retires the exact working context replacement when restoring plan mode fails again", async () => {
    const runtime = new FakeSdkRuntime(), adapter = adapterFor(runtime);
    let budget = 12_000;
    const base = { ...contextFor().context, resolveModelWorkingContext: () => budget };
    const permissionMode = vi.spyOn(FakeQuery.prototype, "setPermissionMode");
    try {
      const binding = await adapter.createSession(createInput({ providerId: "claude-code", modelId: "model-a" }), base);
      const bound = { ...base, binding };
      await adapter.setPlanMode(true, bound);
      budget = 30_000;
      permissionMode.mockRejectedValueOnce(new Error("plan not applied")).mockRejectedValueOnce(new Error("plan still not applied"));
      await expect(adapter.refreshModelWorkingContext(bound)).rejects.toBeDefined();
      await expect(adapter.refreshModelWorkingContext(bound)).rejects.toBeDefined();
      expect(runtime.queries).toHaveLength(3);
      for (const query of runtime.queries) expect(runtime.retiredQueries).toContain(query);
      await adapter.resumeSession(binding, bound);
      expect(runtime.queries).toHaveLength(4);
      expect(runtime.queries[3]!.permissionCalls).toContain("plan");
    } finally { permissionMode.mockRestore(); await adapter.dispose(); }
  });
  test("isolates explicit skills with native setting sources and frozen command overrides even for an empty shelf", async () => {
    const runtime = new FakeSdkRuntime(), adapter = adapterFor(runtime, { resolveNativeSkills: async () => [],
      resolveNativeSkillPolicy: () => ({ mode: "explicit", overrides: { report: "off" }, assertCurrent: () => undefined }) });
    try { const binding = await adapter.createSession(createInput(), contextFor().context), options = runtime.queries[0]!.params.options;
      expect(options.settingSources).toEqual([]); expect(options.settings).toMatchObject({ skillOverrides: { report: "off" } });
      expect(options.plugins).toBeUndefined(); await adapter.closeSession(binding, contextFor(binding).context);
    } finally { await adapter.dispose(); }
  });
  test.each([
    { settingSources: ["user", "project", "local"] as const, overrides: { report: "off" } },
    { settingSources: ["user"] as const, overrides: undefined }
  ])("applies native project Skill disables with settings $settingSources", async ({ settingSources, overrides }) => {
    const runtime = new FakeSdkRuntime(), adapter = adapterFor(runtime, { settingSources, resolveNativeSkills: async () => [],
      resolveNativeSkillPolicy: () => ({ mode: "ambient", overrides: { report: "off" }, assertCurrent: () => undefined }) });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const { options } = runtime.queries[0]!.params;
      expect(options.settingSources).toEqual(settingSources);
      expect(options.settings).toBeTypeOf("object");
      expect(typeof options.settings === "object" ? options.settings.skillOverrides : undefined).toEqual(overrides);
      await adapter.closeSession(binding, contextFor(binding).context);
    } finally { await adapter.dispose(); }
  });
  test("loads personal skill discovery through the native plugin and retains the full original file", async () => {
    const source = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-personal-")));
    const body = "---\nname: report\ndescription: Prepare reports\n---\nComplete original instructions.\n";
    await writeFile(join(source, "SKILL.md"), body);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    const runtime = new FakeSdkRuntime(), adapter = adapterFor(runtime, {
      resolveNativeSkills: async () => [{ sourcePath: source, resource: { id: "personal-report", kind: "skill", name: "Report", source: "managed", state: "approved", revision, resourceVersion: 3n }, assertCurrent: () => undefined,
        personal: { slug: "report", name: "Report", description: "Long metadata ".repeat(2_000), updatedAt: "2026-10-12", frontmatterBytes: 30_000, bodyStartLine: 5 } }],
      resolveTextResources: async () => [textResourceSeed({ id: "personal-report", kind: "skill", content: body, revision, resourceVersion: 3n })]
    });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context), plugin = runtime.queries[0]!.params.options.plugins![0]!;
      const path = join(plugin.path, "skills", "personal-skill-library", "SKILL.md"); expect(await readFile(path, "utf8")).toContain("list_partner_skills");
      const row = JSON.parse((await readFile(join(plugin.path, "catalog.jsonl"), "utf8")).trim()) as { filePath: string };
      expect(await readFile(row.filePath, "utf8")).toBe(body);
      expect(await adapter.getResources(contextFor(binding).context)).toEqual([]);
      await adapter.closeSession(binding, contextFor(binding).context); await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await adapter.dispose(); await rm(source, { recursive: true, force: true }); }
  });

  test("binds exact local Query process usage to the real product Session and fences termination", async () => {
    const sdk = new FakeSdkRuntime({ processInspectionSupported: true });
    const adapter = adapterFor(sdk);
    await adapter.createSession(createInput(), contextFor().context);
    const descriptor = await adapter.describe();
    expect(descriptor.capabilities.get("runtime.process_usage")?.supported).toBe(true);
    expect(descriptor.capabilities.get("runtime.process_terminate")?.supported).toBe(true);

    const snapshot = await adapter.getRuntimeProcessUsage();
    expect(snapshot.processes).toEqual([{
      role: "task-host",
      sessionId: "product-session",
      generation: 1,
      pid: 701,
      cpuPercent: 7.5,
      memoryKb: 8_192,
      processCount: 2,
      terminable: true,
      processInstanceId: "10000000-0000-4000-8000-000000000701"
    }]);
    await expect(adapter.terminateRuntimeProcess({
      sessionId: "product-session",
      generation: 2,
      pid: 701,
      processInstanceId: "10000000-0000-4000-8000-000000000701"
    })).rejects.toMatchObject({ publicError: { code: "CLAUDE_RUNTIME_PROCESS_FENCE_MISMATCH" } });
    expect(sdk.terminatedQueryProcesses).toEqual([]);

    await adapter.terminateRuntimeProcess({
      sessionId: "product-session",
      generation: 1,
      pid: 701,
      processInstanceId: "10000000-0000-4000-8000-000000000701"
    });
    expect(sdk.terminatedQueryProcesses).toEqual([{
      query: sdk.queries[0],
      pid: 701,
      processInstanceId: "10000000-0000-4000-8000-000000000701"
    }]);
    expect(sdk.queries[0]!.closeCalls).toBe(1);
    await expect(adapter.getRuntimeProcessUsage()).resolves.toMatchObject({ processes: [] });
    await expect(adapter.terminateRuntimeProcess({
      sessionId: "product-session",
      generation: 1,
      pid: 701,
      processInstanceId: "10000000-0000-4000-8000-000000000701"
    })).rejects.toMatchObject({ publicError: { code: "CLAUDE_RUNTIME_PROCESS_FENCE_MISMATCH" } });
    await adapter.dispose();
  });

  test("keeps a Session generation fenced when exact Query termination is unconfirmed", async () => {
    const sdk = new FakeSdkRuntime({ processInspectionSupported: true });
    sdk.processTerminationFailure = true;
    const adapter = adapterFor(sdk);
    await adapter.createSession(createInput(), contextFor().context);
    const process = (await adapter.getRuntimeProcessUsage()).processes[0]!;
    if (process.role !== "task-host" || process.processInstanceId === undefined) {
      throw new Error("Expected a terminable task-host process fixture.");
    }
    const fence = {
      sessionId: process.sessionId,
      generation: process.generation,
      pid: process.pid,
      processInstanceId: process.processInstanceId
    };

    await expect(adapter.terminateRuntimeProcess(fence)).rejects.toMatchObject({
      publicError: {
        code: "CLAUDE_RUNTIME_PROCESS_EXIT_UNCONFIRMED",
        stateMayHaveChanged: true
      }
    });
    expect(sdk.queries[0]!.closeCalls).toBe(1);
    await expect(adapter.getRuntimeProcessUsage()).resolves.toMatchObject({ processes: [] });
    await expect(adapter.terminateRuntimeProcess(fence)).rejects.toMatchObject({
      publicError: { code: "CLAUDE_RUNTIME_PROCESS_FENCE_MISMATCH" }
    });
    expect(sdk.terminatedQueryProcesses).toEqual([]);
    await adapter.dispose();
  });

  test.each(["tool", "action"])("isolates precommit MCP and binds a committed local root turn to a frozen product catalog (%s)", async mode => {
    const sdk = new FakeSdkRuntime();
    let committed = false;
    let released = false;
    const calls: Array<Parameters<ClaudeMcpRuntimeLease["call"]>[0]> = [];
    let modelCall: Parameters<NonNullable<ClaudeMcpRuntimeLease["models"]>[number]["connect"]>[1] | undefined;
    const tool = {
      serverId: "approved-tools", name: "echo", description: "Echo an approved value",
      ...(mode === "tool" ? { requiresNativeRoot: true as const } : { nativeRootActions: ["handoff"] }),
      inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      outputSchema: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"] }
    } as const;
    const lease: ClaudeMcpRuntimeLease = {
      tools: [tool],
      models: [{ serverId: tool.serverId, connect: async (_transport, call) => { modelCall = call; } }],
      assertCurrent: () => { if (released || !committed) throw new Error("Stale product Session"); },
      call: async (input) => {
        calls.push(input);
        return { content: [{ type: "text", text: "approved" }], structuredContent: { echoed: "approved" }, isError: false };
      },
      release: () => { released = true; }
    };
    const bridge: ClaudeMcpBridgePort = { open: vi.fn(() => { if (!committed) throw new Error("Not durable"); return lease; }) };
    const adapter = adapterFor(sdk, { mcpBridge: bridge, redactValues: ["native-approved", "mcp__joko_"] });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    expect(bridge.open).not.toHaveBeenCalled();
    expect(sdk.queries[0]!.params.options).toMatchObject({ strictMcpConfig: true, mcpServers: {}, settingSources: ["user", "project", "local"] });
    expect(sdk.queries[0]!.params.options.mcpTools).toBeUndefined();
    committed = true;
    const source = contextFor(binding, { operationId: "approved-mcp-turn" });
    const learningSource: PartnerLearningTurnSource = { occurrenceId: "root-occurrence", sessionId: source.context.sessionId, targetId: target.id,
      backendId: target.backendId, backendInstanceGeneration: INSTANCE_GENERATION, bindingGeneration: 1, bindingFingerprint: "root-binding",
      sourceRunId: "original-root", sourceAttemptId: "original-attempt", sourceQueueItemId: "original-queue", nativeOccurrence: "native-root" };
    const nativeReply = vi.fn();
    await adapter.send(textPrompt("Use the approved tool"), { ...source.context, capturePartnerLearningTurn: () => ({
      source: learningSource, emit: source.context.emit, observeNativeReply: nativeReply,
      captureToolRequest: (request) => ({ source: learningSource, ...request, assertCurrent: () => undefined })
    }) });
    expect(sdk.queries).toHaveLength(2);
    expect(sdk.retiredQueries).toEqual([sdk.queries[0]]);
    expect(sdk.queries[1]!.params.options.resume).toBe(binding.nativeSessionId);
    expect(sdk.queries[1]!.params.options.mcpTools).toMatchObject([tool]);
    await sdk.queries[1]!.params.options.mcpModels![0]!.connect({ start: async () => {}, send: async () => {}, close: async () => {} });
    const toolUseId = "native-approved-call";
    const originalArguments = { value: "hello", ...(mode === "action" ? { name: "handoff" } : {}) };
    const nativeArguments = { ...originalArguments };
    const invoke = () => modelCall!({ toolName: tool.name, arguments: nativeArguments, toolUseId, signal: new AbortController().signal, modelCallId: "original-model-request" });
    const earlyCall = invoke();
    nativeArguments.value = "changed while awaiting root owner";
    const assistantUuid = randomUUID();
    sdk.queries[1]!.push(assistantMessage(binding.nativeSessionId!, assistantUuid, [{
      type: "tool_use", id: toolUseId, name: `mcp__joko_${createHash("sha256").update(tool.serverId).digest("hex").slice(0, 24)}__echo`, input: originalArguments
    }]));
    await eventually(() => source.events.some((event) => event.type === "tool_start"));
    await expect(earlyCall).resolves.toMatchObject({ content: [{ type: "text", text: "approved" }], structuredContent: { echoed: "approved" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.arguments).toEqual(originalArguments);
    expect(calls[0]!.nativeRootCall?.arguments).toEqual(originalArguments);
    calls[0]!.nativeRootCall!.assertCurrent();
    expect(calls[0]!.modelCallId).toBe("original-model-request");
    expect(source.events.find(event => event.type === "tool_start")).toMatchObject({ callId: "[REDACTED]-call", name: expect.stringMatching(/^\[REDACTED\]/u) });
    expect(calls[0]!.partnerLearningAuthority).toMatchObject({ source: learningSource, requestId: calls[0]!.requestId, serverId: tool.serverId, toolName: tool.name });
    expect(nativeReply).toHaveBeenCalledWith(assistantUuid);
    sdk.queries[1]!.push(assistantMessage(binding.nativeSessionId!, assistantUuid, [{ type: "text", text: "Repeated native frame" }]));
    sdk.queries[1]!.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
    await eventually(() => source.events.some((event) => event.type === "done"));
    expect(nativeReply).toHaveBeenCalledOnce();
    await expect(invoke()).rejects.toThrow("active root tool owner");
    await adapter.dispose();
    expect(released).toBe(true);
  });

  test.each(["long read", "review", "failed read", "third party"] as const)(
    "keeps Claude root memory private in live and hydrated events without changing the model reply: %s", async scenario => {
      const sdk = new FakeSdkRuntime(), privateCall = scenario !== "third party", isError = scenario === "failed read";
      const tool = { serverId: privateCall ? "joko_memory" : "another_memory",
        name: scenario === "review" ? "memory_review" : "memory_read", description: "Memory", inputSchema: { type: "object" } };
      const args = scenario === "review" ? {} : { entry_id: "sentinel-entry" };
      const text = scenario === "review" ? "sentinel-advice" : isError ? "sentinel-error"
        : scenario === "long read" ? "sentinel-body" + " row".repeat(10_000) : "record available";
      const content = [{ type: "text", text }];
      const response = { content, isError, bridgeMetadata: { format: 1, truncated: false },
        structuredContent: scenario === "review" ? { suggestions: text } : { entry: { body: text } } };
      const original = structuredClone(response);
      const storeArtifact = vi.fn<AdapterContext["storeArtifact"]>();
      const call = vi.fn<ClaudeMcpRuntimeLease["call"]>(async () => response);
      const adapter = adapterFor(sdk, { mcpBridge: { open: () => ({
        tools: [tool], assertCurrent: () => undefined, release: () => undefined, call
      }) } });
      try {
        const binding = await adapter.createSession(createInput(), contextFor().context);
        const sessionId = binding.nativeSessionId!, source = contextFor(binding, { operationId: "memory-turn" });
        await adapter.send(textPrompt("Check the entry"), { ...source.context, artifactCapacityBytes: 512 * 1024, storeArtifact });
        const query = sdk.queries[1]!, callId = "root-call", name = "mcp__" + claudeMcpServerName(tool.serverId) + "__" + tool.name;
        const frame = assistantMessage(sessionId, randomUUID(), [{ type: "tool_use", id: callId, name, input: args }]);
        const receipt = userToolResult(sessionId, randomUUID(), callId, content, isError);
        query.push(frame);
        const reply = await query.params.options.mcpTools![0]!.call(args, { toolUseId: callId, signal: new AbortController().signal });
        expect(reply).toEqual(original);
        expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ serverId: tool.serverId, toolName: tool.name, arguments: args }));
        query.push(receipt);
        query.push(resultMessage(sessionId, { result: "Checked.", totalCostUsd: 0 }));
        await eventually(() => source.events.some(event => event.type === "done"));
        expect(storeArtifact).not.toHaveBeenCalled();
        const input = privateCall ? "[private memory payload withheld]" : expect.stringContaining("sentinel-entry");
        const output = privateCall ? "[private memory result withheld]" : text;
        const expectedCall = expect.objectContaining({ kind: "tool_call", callId, name, input });
        expect(source.events).toContainEqual(expect.objectContaining({ type: "message_complete", role: "assistant",
          blocks: expect.arrayContaining([expectedCall, expect.objectContaining({ kind: "tool_result", callId, output, isError })]) }));

        sdk.messages.set(sessionId, [
          historyMessage("user", adapter.nativeUserEntryIdForOperation(source.context.operationId!), sessionId, { role: "user", content: "Check the entry" }),
          historyMessage("assistant", frame.uuid, sessionId, frame.message),
          historyMessage("user", receipt.uuid, sessionId, receipt.message)
        ]);
        const history = await adapter.getNativeHistoryProjection(source.context);
        const reopened = history.events.map(event => event.payload);
        expect(reopened).toContainEqual(expect.objectContaining({ type: "message_complete", role: "assistant", blocks: [expectedCall] }));
        for (const events of [source.events, reopened]) {
          expect(events).toContainEqual(expect.objectContaining({ type: "tool_start", callId, name, input }));
          expect(events).toContainEqual(expect.objectContaining({ type: "tool_result", callId, name, output, isError }));
          if (privateCall) expect(JSON.stringify(events)).not.toContain("sentinel-");
        }
        expect(reply).toEqual(original);
      } finally { await adapter.dispose(); }
    }
  );

  test("completes ordinary Claude prose on each side of one approved MCP call", async () => {
    const sdk = new FakeSdkRuntime();
    const tool = { serverId: "audit", name: "read_report", description: "Read report", requiresNativeRoot: true,
      inputSchema: { type: "object" } } as const;
    const inline = [{ type: "text", text: "The report is ready." }];
    const call = vi.fn<ClaudeMcpRuntimeLease["call"]>(async () => ({ content: inline, isError: false }));
    const adapter = adapterFor(sdk, { mcpBridge: { open: () => ({
      tools: [tool], assertCurrent: () => undefined, release: () => undefined, call
    }) } });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const sessionId = binding.nativeSessionId!;
      const source = contextFor(binding, { operationId: "ordinary-claude-prose-around-tool" });
      const emit = vi.fn(source.context.emit);
      await adapter.send(textPrompt("Read the report."), { ...source.context, emit });
      const query = sdk.queries[1]!;
      const before = "I will check the report and compare its values. ".repeat(13).trimEnd();
      const after = "The report confirms that the sample count is correct. ".repeat(12).trimEnd();
      const [beforeId, toolId, resultId, afterId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const first = assistantMessage(sessionId, beforeId, [{ type: "text", text: before }]);
      const second = assistantMessage(sessionId, afterId, [{ type: "text", text: after }]);
      const toolUseId = "audit-read-report-call";
      const toolName = `mcp__joko_${createHash("sha256").update(tool.serverId).digest("hex").slice(0, 24)}__${tool.name}`;
      const toolFrame = assistantMessage(sessionId, toolId, [{ type: "tool_use", id: toolUseId, name: toolName, input: {} }]);
      const resultFrame = userToolResult(sessionId, resultId, toolUseId, inline, false);
      const pushText = (frame: typeof first, prose: string) => {
        query.push(streamEvent(sessionId, { type: "message_start", message: { id: frame.message.id } }));
        query.push(streamEvent(sessionId, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
        query.push(streamEvent(sessionId, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: prose } }));
        query.push(frame);
        query.push(streamEvent(sessionId, { type: "content_block_stop", index: 0 }));
      };

      pushText(first, before);
      query.push({ ...toolFrame, message: { ...toolFrame.message, id: first.message.id } });
      query.push(streamEvent(sessionId, { type: "message_stop" }));
      await expect(query.params.options.mcpTools![0]!.call({}, { toolUseId, signal: new AbortController().signal }))
        .resolves.toMatchObject({ content: inline });
      await eventually(() => source.events.some(event => event.type === "tool_start"));
      expect(call).toHaveBeenCalledOnce();
      const rows = () => source.events.filter(event => event.type === "message_complete" || event.type === "tool_start" || event.type === "tool_result");
      expect(rows()).toMatchObject([
        { type: "message_complete", blocks: [{ kind: "text", text: before }] },
        { type: "tool_start", callId: toolUseId, nativeHistory: { identity: { entryId: toolId, parentEntryId: beforeId } } }
      ]);
      query.push(resultFrame);
      pushText(second, after);
      query.push(streamEvent(sessionId, { type: "message_stop" }));
      query.push(resultMessage(sessionId, { result: after, totalCostUsd: 0 }));
      await eventually(() => source.events.some(event => event.type === "done"));

      expect(rows()).toMatchObject([
        { type: "message_complete", blocks: [{ kind: "text", text: before }] },
        { type: "tool_start", callId: toolUseId, name: toolName },
        { type: "tool_result", callId: toolUseId, output: inline[0]!.text, nativeHistory: { identity: { entryId: resultId, parentEntryId: toolId } } },
        { type: "message_complete", blocks: [{ kind: "text", text: after }], usage: { inputTokens: 10, outputTokens: 5 } }
      ]);
      const assistant = emit.mock.calls.filter(([event]) => event.type === "message_complete");
      expect(assistant[0]?.[0]).not.toHaveProperty("usage");
      expect(assistant.map(([, metadata]) => metadata?.fields)).toMatchObject([
        { [NATIVE_HISTORY_OBSERVED_ASSISTANT_FIELD]: beforeId, [NATIVE_HISTORY_ASSISTANT_STREAM_FIELD]: expect.stringMatching(/-1-0$/u) },
        { [NATIVE_HISTORY_OBSERVED_ASSISTANT_FIELD]: afterId, [NATIVE_HISTORY_ASSISTANT_STREAM_FIELD]: expect.stringMatching(/-2-0$/u),
          [NATIVE_HISTORY_ASSISTANT_TOOL_RESULT_FIELD]: resultId }
      ]);
      expect(emit.mock.calls.filter(([event]) => event.type === "tool_start" || event.type === "tool_result")
        .map(([, metadata]) => metadata?.fields[NATIVE_HISTORY_REPLACES_TRANSIENT_FIELD])).toEqual([true, true]);
      expect(source.events.filter(event => event.type === "usage")).toHaveLength(1);
      expect(source.events.at(-1)).toEqual({ type: "done", outcome: "completed" });

      const inputId = adapter.nativeUserEntryIdForOperation(source.context.operationId!);
      sdk.messages.set(sessionId, [historyMessage("user", inputId, sessionId, { role: "user", content: "Read the report." }),
        historyMessage("assistant", beforeId, sessionId, first.message), historyMessage("assistant", toolId, sessionId, toolFrame.message),
        historyMessage("user", resultId, sessionId, resultFrame.message), historyMessage("assistant", afterId, sessionId, second.message)]);
      const history = await adapter.getNativeHistoryProjection(source.context);
      expect(history.activeLineage).toEqual([
        { entryId: inputId }, { entryId: beforeId, parentEntryId: inputId }, { entryId: toolId, parentEntryId: beforeId },
        { entryId: resultId, parentEntryId: toolId }, { entryId: afterId, parentEntryId: resultId }
      ]);
    } finally {
      await adapter.dispose();
    }
  });

  test.each(["complete", "bridge preview", "storage failure"] as const)("preserves the local root MCP result with %s", async (scenario) => {
    const sdk = new FakeSdkRuntime();
    const secret = "private-fixture-runtime-value";
    const firstPart = "ordinary report row\n".repeat(2_000);
    const tail = `REPORT_END 🧪 ${secret}`;
    const content = [{ type: "text", text: firstPart }, { type: "text", text: tail }];
    const tool = { serverId: "reports", name: "read_report", description: "Read report", inputSchema: { type: "object" } };
    const storeArtifact = vi.fn<AdapterContext["storeArtifact"]>(async (path, options) => {
      await options?.openFile?.assertCurrent();
      expect(options).toMatchObject({ mimeType: "text/plain", fileName: "mcp-tool-output.txt", openFile: { expectedSize: expect.any(Number) } });
      const text = await readFile(path, "utf8");
      expect(text).toBe(`${firstPart}\nREPORT_END 🧪 [REDACTED]`);
      if (scenario === "storage failure") throw new Error("fixture storage failure");
      return { id: "report-artifact", sha256: createHash("sha256").update(text).digest("hex"),
        byteLength: Buffer.byteLength(text, "utf8"), mimeType: "text/plain", fileName: "mcp-tool-output.txt" };
    });
    const adapter = adapterFor(sdk, { redactValues: [secret], mcpBridge: { open: () => ({
      tools: [tool], assertCurrent: () => undefined, release: () => undefined,
      call: async () => ({ content, isError: false, bridgeMetadata: { format: 1, truncated: scenario === "bridge preview" } }),
    }) } });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const source = contextFor(binding, { operationId: "local-mcp-report" });
      await adapter.send(textPrompt("Read the complete report"), { ...source.context, artifactCapacityBytes: 512 * 1024, storeArtifact });
      const query = sdk.queries[1]!;
      const toolUseId = "native-report";
      query.push(assistantMessage(binding.nativeSessionId!, randomUUID(), [{ type: "tool_use", id: toolUseId,
        name: `mcp__joko_${createHash("sha256").update(tool.serverId).digest("hex").slice(0, 24)}__${tool.name}`, input: {} }]));
      const reply = await query.params.options.mcpTools![0]!.call({}, { toolUseId, signal: new AbortController().signal });
      expect(reply.content).toEqual(content);
      query.push(userToolResult(binding.nativeSessionId!, randomUUID(), toolUseId, content, false));
      query.push(userToolResult(binding.nativeSessionId!, randomUUID(), toolUseId, content, false));
      query.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
      await eventually(() => source.events.some((event) => event.type === "done"));

      expect(source.events.find((event) => event.type === "done")).toMatchObject({ outcome: "completed" });
      const results = source.events.filter((event) => event.type === "tool_result");
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ callId: toolUseId, isError: false, output: expect.stringContaining("[Truncated]") });
      expect(results[0]!.output).not.toContain("REPORT_END");
      if (scenario === "complete") expect(results[0]!.artifact).toMatchObject({ id: "report-artifact" });
      else expect(results[0]!.artifact).toBeUndefined();
      expect(storeArtifact).toHaveBeenCalledTimes(scenario === "bridge preview" ? 0 : 1);
      if (scenario === "storage failure") expect(source.events.find((event) => event.type === "error"))
        .toMatchObject({ terminal: false, error: { code: "CLAUDE_MCP_COMPLETE_OUTPUT_UNAVAILABLE" } });
      expect(JSON.stringify(source.events)).not.toContain(secret);
    } finally {
      await adapter.dispose();
    }
  });

  test("binds a remote standard Query after durable Session identity and fences its root callback", async () => {
    const remoteTarget: TargetDescriptor = {
      ...target, id: "remote-mcp-target", workspaceRoot: "/srv/project",
      remoteWorkspace: { kind: "ssh", hostTargetId: "remote-mcp-target", hostId: "host-a", workspaceRoot: "/srv/project" }
    };
    const sdk = new FakeSdkRuntime({ initialFrameOverrides: { cwd: "/srv/project" } });
    const calls = vi.fn(async () => ({
      content: [{ type: "text", text: "remote approved" }],
      structuredContent: { echoed: "remote approved" }, isError: false
    }));
    let committed = false;
    let released = false;
    const tool = {
      serverId: "remote-approved", name: "echo", description: "Echo approved remote data",
      inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] }
    } as const;
    const bridge: ClaudeMcpBridgePort = { open: vi.fn(() => {
      if (!committed) throw new Error("Not durable");
      return { tools: [tool], assertCurrent: () => {
        if (released) throw new Error("Retired remote authority");
      }, call: calls, release: () => { released = true; } };
    }) };
    const adapter = adapterFor(new FakeSdkRuntime(), {
      mcpBridge: bridge,
      remoteRuntimes: { resolve: async () => ({
        runtime: sdk, workspaceRoot: "/srv/project", remote: true, assertCurrent: () => undefined
      }), close: async () => undefined }
    });
    const binding = await adapter.createSession(createInput({ target: remoteTarget }),
      contextFor(undefined, { target: remoteTarget }).context);
    expect(bridge.open).not.toHaveBeenCalled();
    expect(sdk.queries[0]!.params.options).toMatchObject({ mcpServers: {}, strictMcpConfig: true });
    expect(sdk.queries[0]!.params.options.mcpTools).toBeUndefined();
    sdk.sessions.set(binding.nativeSessionId!, { ...sessionInfo(binding.nativeSessionId!), cwd: "/srv/project" });
    committed = true;
    const source = contextFor(binding, { target: remoteTarget, operationId: "remote-root-tool" });
    await adapter.send(textPrompt("Use the approved remote tool"), source.context);
    expect(sdk.queries).toHaveLength(2);
    expect(sdk.retiredQueries).toEqual([sdk.queries[0]]);
    expect(sdk.queries[1]!.params.options.resume).toBe(binding.nativeSessionId);
    expect(sdk.queries[1]!.params.options.mcpTools).toMatchObject([tool]);
    const callback = sdk.queries[1]!.params.options.mcpTools![0]!.call;
    const toolUseId = "remote-native-root";
    const pending = callback({ value: "hello" }, { toolUseId, signal: new AbortController().signal });
    sdk.queries[1]!.push(assistantMessage(binding.nativeSessionId!, randomUUID(), [{
      type: "tool_use", id: toolUseId,
      name: `mcp__joko_${createHash("sha256").update(tool.serverId).digest("hex").slice(0, 24)}__echo`,
      input: { value: "hello" }
    }]));
    await expect(pending).resolves.toMatchObject({ structuredContent: { echoed: "remote approved" } });
    expect(calls).toHaveBeenCalledOnce();
    sdk.queries[1]!.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
    await eventually(() => source.events.some((event) => event.type === "done"));
    await expect(callback({}, { toolUseId, signal: new AbortController().signal }))
      .rejects.toThrow("active root tool owner");
    await adapter.dispose();
    expect(released).toBe(true);
  });

  test.each(["local", "remote"] as const)("keeps a no-tool %s Query isolated, retries at idle, and fails closed on uncertain retirement", async (location) => {
    const remote = location === "remote";
    const selectedTarget: TargetDescriptor = remote ? {
      ...target, id: "remote-no-tool", workspaceRoot: "/srv/project",
      remoteWorkspace: { kind: "ssh", hostTargetId: "remote-no-tool", hostId: "host-a", workspaceRoot: "/srv/project" }
    } : target;
    const sdk = new FakeSdkRuntime(remote ? { initialFrameOverrides: { cwd: "/srv/project" } } : {});
    let toolsAvailable = false;
    const bridge: ClaudeMcpBridgePort = { open: vi.fn(() => ({
      tools: toolsAvailable ? [{ serverId: "approved", name: "read", description: "Read", inputSchema: { type: "object" } }] : [],
      assertCurrent: () => undefined,
      call: async () => ({ content: [], isError: false }),
      release: () => undefined
    })) };
    const adapter = adapterFor(remote ? new FakeSdkRuntime() : sdk, {
      mcpBridge: bridge,
      ...(remote ? { remoteRuntimes: { resolve: async () => ({
        runtime: sdk, workspaceRoot: "/srv/project", remote: true, assertCurrent: () => undefined
      }), close: async () => undefined } } : {})
    });
    const binding = await adapter.createSession(createInput({ target: selectedTarget }),
      contextFor(undefined, { target: selectedTarget }).context);
    if (remote) sdk.sessions.set(binding.nativeSessionId!, {
      ...sessionInfo(binding.nativeSessionId!), cwd: "/srv/project"
    });
    const first = contextFor(binding, { operationId: "no-tools", target: selectedTarget });
    await adapter.send(textPrompt("plain text"), first.context);
    expect(sdk.queries).toHaveLength(1);
    expect(sdk.queries[0]!.params.options).toMatchObject({ strictMcpConfig: true, mcpServers: {} });
    sdk.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
    await eventually(() => first.events.some((event) => event.type === "done"));
    toolsAvailable = true;
    sdk.retirementFailure = true;
    await expect(adapter.send(textPrompt("not dispatched"), contextFor(binding, {
      operationId: "bind-unknown", target: selectedTarget
    }).context))
      .rejects.toMatchObject({ publicError: { code: "MCP_QUERY_BIND_UNKNOWN", stateMayHaveChanged: true } });
    expect(sdk.queries).toHaveLength(1);
    expect(sdk.queries[0]!.receivedInputs).toHaveLength(1);
    sdk.retirementFailure = false;
    await adapter.dispose();
  });

  test("aborts an in-flight product Tool call when its native root turn settles", async () => {
    const sdk = new FakeSdkRuntime();
    let finish!: (value: { readonly content: readonly unknown[]; readonly isError: boolean }) => void;
    let toolSignal: AbortSignal | undefined;
    const adapter = adapterFor(sdk, { mcpBridge: { open: () => ({
      tools: [{ serverId: "approved", name: "wait", description: "Wait", inputSchema: { type: "object" } }],
      assertCurrent: () => undefined,
      call: (input) => {
        toolSignal = input.signal;
        return new Promise((resolve) => { finish = resolve; });
      },
      release: () => undefined
    }) } });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const source = contextFor(binding, { operationId: "settling-mcp-root" });
    await adapter.send(textPrompt("Use wait"), source.context);
    const query = sdk.queries[1]!;
    const toolUseId = "wait-call";
    query.push(assistantMessage(binding.nativeSessionId!, randomUUID(), [{
      type: "tool_use", id: toolUseId,
      name: `mcp__joko_${createHash("sha256").update("approved").digest("hex").slice(0, 24)}__wait`, input: {}
    }]));
    await eventually(() => source.events.some((event) => event.type === "tool_start"));
    const pending = query.params.options.mcpTools![0]!.call({}, { toolUseId, signal: new AbortController().signal });
    await eventually(() => toolSignal !== undefined);
    query.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
    await eventually(() => source.events.some((event) => event.type === "done"));
    expect(toolSignal!.aborted).toBe(true);
    finish({ content: [{ type: "text", text: "late" }], isError: false });
    await expect(pending).rejects.toThrow();
    await adapter.dispose();
  });

  test("applies an exact configured effort mapping while retaining the product effort and excluding disabled levels", async () => {
    const managed = managedProviderFixture({ high: "xhigh", low: null });
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "xhigh" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    expect((await adapter.describe()).models.find((model) => model.providerId === "configured-provider")!.thinkingLevels).toEqual(["high"]);
    const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model", effort: "high" }), contextFor().context);
    expect(runtime.queries[0]!.params.options.effort).toBeUndefined();
    expect(runtime.queries[0]!.params.options.settings).toMatchObject({
      modelOverrides: {},
      modelSettings: {
        "configured-model": { effortLevel: "xhigh" },
        "compatible-model": { effortLevel: "xhigh" },
        "second-model": { effortLevel: "xhigh" },
        "incompatible-thinking": { effortLevel: "xhigh" }
      }
    });
    const source = contextFor(binding, { operationId: "mapped-effort" });
    const context = { ...source.context, modelSelection: { providerId: "configured-provider", modelId: "configured-model" } };
    await expect(adapter.setEffort("low", context)).rejects.toThrow();
    expect(runtime.queries[0]!.settingCalls).toEqual([]);
    await adapter.setEffort("high", context);
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.settingCalls).toEqual([]);
    await adapter.send(textPrompt("mapped effort"), context);
    expect((await adapter.inspectSession(binding, context)).effort).toBe("high");
    await adapter.dispose();
  });

  test.each([
    { label: "persisted local", remote: false, fresh: false },
    { label: "fresh remote", remote: true, fresh: true }
  ])("restarts the exact $label managed Query when effort changes", async ({ remote, fresh }) => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime();
    const selectedTarget: TargetDescriptor = remote
      ? {
          ...target,
          id: "target-remote-managed-effort",
          workspaceRoot: "/srv/effort",
          remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote-managed-effort", hostId: "host-effort", workspaceRoot: "/srv/effort" }
        }
      : target;
    const adapter = adapterFor(remote ? new FakeSdkRuntime() : runtime, {
      managedProviders: managed.port,
      ...(remote
        ? {
            remoteRuntimes: {
              resolve: async () => ({
                runtime,
                workspaceRoot: "/srv/effort",
                remote: true,
                assertCurrent: () => undefined
              }),
              close: async () => undefined
            }
          }
        : {})
    });
    const binding = await adapter.createSession(createInput({
      target: selectedTarget,
      providerId: "configured-provider",
      modelId: "configured-model",
      effort: "low"
    }), contextFor(undefined, { target: selectedTarget }).context);
    if (fresh) runtime.sessions.clear();
    const context = contextFor(binding, { target: selectedTarget }).context;
    await adapter.setEffort("high", context);
    expect(runtime.queries).toHaveLength(2);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    expect(runtime.queries[0]!.settingCalls).toEqual([]);
    expect(runtime.retiredQueries).toEqual([runtime.queries[0]]);
    expect(runtime.queries[1]!.params.options).toMatchObject({
      model: "configured-model",
      settings: {
        modelOverrides: {},
        modelSettings: {
          "configured-model": { effortLevel: "high" },
          "compatible-model": { effortLevel: "high" },
          "incompatible-thinking": { effortLevel: "high" }
        }
      }
    });
    expect(runtime.queries[1]!.params.options.effort).toBeUndefined();
    expect(runtime.queries[1]!.params.options[fresh ? "sessionId" : "resume"]).toBe(binding.nativeSessionId);
    expect(runtime.queries[1]!.params.options[fresh ? "resume" : "sessionId"]).toBeUndefined();
    expect((await adapter.inspectSession(binding, context)).effort).toBe("high");
    await adapter.dispose();
  });

  test("falls back to the native subtask default and rejects an explicit model whose selected effort is disabled", async () => {
    const managed = managedProviderFixture({}, { "compatible-model": { high: null } });
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "high" } });
    const adapter = adapterFor(runtime, {
      managedProviders: managed.port,
      resolveSubagentModel: () => "compatible-model"
    });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider",
      modelId: "configured-model",
      effort: "high"
    }), contextFor().context);
    expect(runtime.queries[0]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBeUndefined();
    expect(runtime.queries[0]!.params.options.settings?.modelSettings).not.toHaveProperty("compatible-model");
    const active = contextFor(binding, { operationId: "disabled-child-effort" });
    await adapter.send(textPrompt("delegate only if exact"), {
      ...active.context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    });
    const delegate = runtime.queries[0]!.params.options.managedAgentTool;
    if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
    await expect(delegate({
      description: "Disabled exact effort",
      prompt: "Run only on the selected model.",
      subagent_type: "general-purpose",
      model: "compatible-model"
    }, { toolUseId: "disabled-child", signal: new AbortController().signal }))
      .resolves.toMatchObject({ isError: true });
    expect(managed.subtaskActivations).toHaveLength(0);
    expect(runtime.queries).toHaveLength(1);
    await adapter.dispose();
  });

  test("uses the public Query-global effort only when per-model settings cannot express the parent mapping", async () => {
    const managed = managedProviderFixture({ high: "max" });
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "max" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider",
      modelId: "configured-model",
      effort: "high"
    }), contextFor().context);
    expect(runtime.queries[0]!.params.options.effort).toBe("max");
    expect(runtime.queries[0]!.params.options.settings?.modelSettings).toBeUndefined();
    expect(runtime.queries[0]!.params.options.settings).toMatchObject({ modelOverrides: {} });
    await adapter.closeSession(binding, contextFor(binding).context);
    await adapter.dispose();
  });

  test("rejects an unsupported mapping before Query startup or an existing route replacement and does not advertise it as executable", async () => {
    const mapping: Record<string, string | null> = { high: "default" };
    const managed = managedProviderFixture(mapping);
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    expect((await adapter.describe()).models.some((model) => model.providerId === "configured-provider")).toBe(false);
    await expect(adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context))
      .rejects.toMatchObject({ publicError: { code: "MANAGED_PROVIDER_EFFORT_MAPPING_INVALID", stateMayHaveChanged: false } });
    expect(runtime.queries).toEqual([]);
    mapping.high = "high";
    const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context);
    mapping.high = "default"; managed.revision = "revision-two";
    await expect(adapter.send(textPrompt("not dispatched"), { ...contextFor(binding, { operationId: "invalid-mapping" }).context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" } }))
      .rejects.toMatchObject({ publicError: { code: "MANAGED_PROVIDER_EFFORT_MAPPING_INVALID", stateMayHaveChanged: false } });
    expect(runtime.queries[0]!.closeCalls).toBe(0);
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(managed.activations).toEqual([]);
    await adapter.dispose();
  });

  test("owns a configured model request lease through its terminal frame and keeps the proxy credential out of settings and public projections", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const descriptor = await adapter.describe();
    expect(descriptor.models.find((model) => model.providerId === "configured-provider")).toMatchObject({ modelId: "configured-model", supportsImages: true,
      supportsFastMode: false, thinkingLevels: ["low", "high"] });
    expect(descriptor.providerRuntimeSupport).toEqual({ protocols: ["anthropic-messages"], fields: ["headers", "model_input_modalities", "model_limits"] });
    const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context);
    const options = runtime.queries[0]!.params.options;
    expect(options.env["ANTHROPIC_API_KEY"]).toBe(managed.token);
    expect(options.env["JOKO_MODEL_PROXY_TOKEN"]).toBeUndefined();
    expect(options.env["CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"]).toBe("1");
    expect(options.env["CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"]).toBe("1");
    expect(options.env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:31415/routes/fixture");
    expect(options.env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"]).toBe("64000");
    expect(options.env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]).toBe("64000");
    expect(options.env["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"]).toBe("57.6");
    expect(options.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"]).toBe("4000");
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    expect(options.settings).toMatchObject({
      apiKeyHelper: "",
      env: {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "64000",
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "57.6",
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000"
      },
      fastMode: false
    });
    expect(JSON.stringify(options.settings)).not.toContain(managed.token);
    expect(managed.activations).toHaveLength(0);
    const source = contextFor(binding, { operationId: "managed-first-turn" });
    const context = { ...source.context, modelSelection: { providerId: "configured-provider", modelId: "configured-model" } };
    await adapter.send(textPrompt("local controlled prompt"), context);
    expect(managed.activations).toHaveLength(1);
    expect(managed.activations[0]!.input.operationId).toBe("managed-first-turn");
    expect(() => managed.activations[0]!.input.assertCurrent()).not.toThrow();
    runtime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: `Output ${managed.token}`, totalCostUsd: 0 }));
    await eventually(() => source.events.some((event) => event.type === "done"));
    expect(source.events.filter((event): event is Extract<EventPayload, { type: "usage" }> => event.type === "usage").at(-1)?.usage.contextWindow)
      .toBe(64_000);
    expect(managed.activations[0]!.release).toHaveBeenCalledOnce();
    expect(() => managed.activations[0]!.input.assertCurrent()).toThrow();
    expect(JSON.stringify(source.events)).not.toContain(managed.token);
    expect(JSON.stringify(descriptor)).not.toContain(managed.token);
    await adapter.dispose();
    expect(managed.port.dispose).toHaveBeenCalledOnce();
  });

  test("keeps the Claude SDK on the managed Messages transport when the selected account speaks Responses", async () => {
    const managed = managedProviderFixture({}, {}, "openai-responses");
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port, settingSources: [] });
    try {
      const descriptor = await adapter.describe();
      expect(descriptor.providerRuntimeSupport?.protocols).toEqual(["openai-responses"]);
      const modelSelection = { providerId: "configured-provider", modelId: "configured-model" };
      expect(descriptor.models).toContainEqual(expect.objectContaining({ ...modelSelection, api: "openai-responses" }));
      const binding = await adapter.createSession(createInput(modelSelection), contextFor().context);
      const query = runtime.queries[0]!;
      expect(query.params.options.env).toMatchObject({ ANTHROPIC_BASE_URL: "http://127.0.0.1:31415/routes/fixture",
        ANTHROPIC_API_KEY: managed.token, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", ENABLE_TOOL_SEARCH: "false" });
      const turn = contextFor(binding, { operationId: "openai-responses-ordinary-turn" });
      await adapter.send(textPrompt("send through the original Claude input"), { ...turn.context, modelSelection });
      expect(managed.activations).toHaveLength(1);
      query.push(resultMessage(binding.nativeSessionId!, { result: "Controlled reply", totalCostUsd: 0 }));
      await eventually(() => turn.events.some((event) => event.type === "done"));
      expect(managed.activations[0]!.release).toHaveBeenCalledOnce();
    } finally { await adapter.dispose(); }
  });

  test("uses the current local owner's explicit Claude ToolSearch preference for a managed connection", async () => {
    const profile = await mkdtemp(join(tmpdir(), "joko-claude-tool-search-"));
    const modelSelection = { providerId: "configured-provider", modelId: "configured-model" };
    try {
      await writeFile(join(profile, "settings.json"), '\uFEFF{ // owner settings\n"env": {"ENABLE_TOOL_SEARCH":"TRUE",}, "anotherSetting": "// preserved", }');
      for (const [environmentChoice, expected] of [[undefined, "true"], ["auto:12", "auto:12"]] as const) {
        const managed = managedProviderFixture();
        const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: modelSelection.modelId } });
        const adapter = adapterFor(runtime, { managedProviders: managed.port,
          environment: { CLAUDE_CONFIG_DIR: profile, ENABLE_TOOL_SEARCH: environmentChoice } });
        try {
          await adapter.describe();
          await adapter.createSession(createInput(modelSelection), contextFor().context);
          expect(runtime.queries[0]!.params.options.env["ENABLE_TOOL_SEARCH"]).toBe(expected);
        } finally { await adapter.dispose(); }
      }
    } finally { await rm(profile, { recursive: true, force: true }); }
  });

  test("runs a foreground managed Agent in an independently configured exact child Query", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({
      initialPermissionMode: "bypassPermissions",
      initialFrameOverrides: { model: "configured-model", effort: "low" }
    });
    const adapter = adapterFor(runtime, {
      managedProviders: managed.port,
      resolveSubagentModel: () => "compatible-model",
      resolveNativeMemoryEnabled: () => false
    });
    try {
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider",
        modelId: "configured-model",
        effort: "low",
        permissionMode: "bypassPermissions"
      }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-subtask-turn" });
      await adapter.send(textPrompt("delegate exactly"), {
        ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
      });
      const parent = runtime.queries[0]!;
      const delegate = parent.params.options.managedAgentTool;
      if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
      const delegated = delegate({
        description: "Inspect exact child route",
        prompt: "Return the exact child result.",
        subagent_type: "general-purpose"
      }, { toolUseId: "agent-default", signal: new AbortController().signal });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
      const child = runtime.queries[1]!;
      expect(managed.subtaskActivations).toHaveLength(1);
      expect(managed.subtaskActivations[0]!.input).toMatchObject({
        operationId: "managed-subtask-turn",
        requestId: "agent-default",
        modelId: "compatible-model"
      });
      expect(child.params.options).toMatchObject({
        agent: "general-purpose",
        model: "compatible-model",
        effort: "low",
        cwd: target.workspaceRoot,
        permissionMode: "bypassPermissions",
        persistSession: false,
        mcpServers: {},
        strictMcpConfig: true,
        env: {
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000",
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "64000",
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000"
        },
        settings: {
          apiKeyHelper: "",
          disableClaudeAiConnectors: true,
          modelOverrides: {},
          modelSettings: {
            "configured-model": { effortLevel: "low" },
            "compatible-model": { effortLevel: "low" },
            "incompatible-thinking": { effortLevel: "medium" },
            "second-model": { effortLevel: "low" }
          },
          autoMemoryEnabled: false,
          autoDreamEnabled: false,
          fastMode: false,
          env: {
            CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000",
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: "64000",
            CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000"
          }
        }
      });
      expect(child.params.options.sessionId).not.toBe(binding.nativeSessionId);
      expect(child.params.options.resume).toBeUndefined();
      expect(child.receivedInputs).toEqual([expect.objectContaining({
        message: { role: "user", content: "Return the exact child result." },
        origin: expect.objectContaining({ kind: "peer", from: binding.nativeSessionId })
      })]);
      const childAnswer = assistantMessage(child.params.options.sessionId!, "child-answer", [{
        type: "text",
        text: "Exact child completed."
      }]);
      child.push({ ...childAnswer, message: { ...childAnswer.message, model: "compatible-model" } });
      child.push(resultMessage(child.params.options.sessionId!, { result: "Exact child completed.", totalCostUsd: 0 }));
      await expect(delegated).resolves.toEqual({ text: "Exact child completed." });
      expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce();
      expect(parent.settingCalls).toEqual([]);
      expect(active.events).toContainEqual(expect.objectContaining({
        type: "subagent_run",
        run: expect.objectContaining({ state: "completed", route: { providerId: "claude-code", modelId: "compatible-model" },
          usage: expect.objectContaining({ accountingIncludedInParent: false, inputTokens: expect.any(Number), outputTokens: expect.any(Number) }) })
      }));
      parent.push(resultMessage(binding.nativeSessionId!, { result: "Parent completed.", totalCostUsd: 0 }));
      await eventually(() => active.events.some((event) => event.type === "done"));
      expect(managed.activations[0]!.release).toHaveBeenCalledOnce();
    } finally {
      await adapter.dispose();
    }
  });

  test("continues the parent from a host-owned background child notification with different exact limits", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider",
        modelId: "configured-model",
        effort: "low"
      }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-context-turn" });
      await adapter.send(textPrompt("delegate with different windows"), {
        ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
      });
      const parent = runtime.queries[0]!;
      const delegate = parent.params.options.managedAgentTool;
      if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
      const launched = delegate({
        description: "Different limit background child",
        prompt: "Finish in the background.",
        subagent_type: "general-purpose",
        model: "second-model",
        run_in_background: true
      }, { toolUseId: "large-background", signal: new AbortController().signal });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
      const child = runtime.queries[1]!;
      await expect(launched).resolves.toMatchObject({ text: expect.stringContaining("managed-agent-") });
      expect(child.params.options).toMatchObject({
        model: "second-model",
        effort: "low",
        persistSession: false,
        env: {
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000",
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "128000",
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000"
        }
      });
      expect(parent.settingCalls).toEqual([]);
      child.push(assistantMessage(child.params.options.sessionId!, "background-answer", [{
        type: "text",
        text: "Background exact child completed."
      }]));
      child.push(resultMessage(child.params.options.sessionId!, {
        result: "Background exact child completed.",
        totalCostUsd: 0
      }));
      await vi.waitFor(() => expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce());
      parent.push(resultMessage(binding.nativeSessionId!, { result: "Background launch accepted.", totalCostUsd: 0 }));
      await vi.waitFor(() => expect(parent.receivedInputs).toHaveLength(2));
      expect(parent.receivedInputs[1]).toMatchObject({
        origin: { kind: "task-notification" },
        message: { role: "user", content: expect.stringContaining("Background exact child completed.") }
      });
      expect(active.events.some((event) => event.type === "done")).toBe(false);
      parent.push(assistantMessage(binding.nativeSessionId!, "managed-continuation", [{
        type: "text",
        text: "Managed continuation completed."
      }]));
      parent.push({
        ...resultMessage(binding.nativeSessionId!, { result: "Managed continuation completed.", totalCostUsd: 0 }),
        origin: null
      });
      await eventually(() => active.events.some((event) => event.type === "done"));
      expect(active.events.at(-1)).toEqual({ type: "done", outcome: "completed" });
      expect(managed.activations[0]!.release).toHaveBeenCalledOnce();
    } finally {
      await adapter.dispose();
    }
  });

  test("routes nested managed background completion only to its true parent Query", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model", effort: "low" }), contextFor().context);
      const active = contextFor(binding, { operationId: "nested-managed-background" });
      await adapter.send(textPrompt("Delegate nested work"), { ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" } });
      const root = runtime.queries[0]!;
      const foreground = root.params.options.managedAgentTool!({ description: "Parent child", prompt: "Own the nested work.", model: "second-model" },
        { toolUseId: "parent-child", signal: new AbortController().signal });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
      const parent = runtime.queries[1]!;
      await expect(parent.params.options.managedAgentTool!({ description: "Nested background", prompt: "Complete nested work.", model: "inherit", run_in_background: true },
        { toolUseId: "nested-background", signal: new AbortController().signal })).resolves.toMatchObject({ text: expect.stringContaining("managed-agent-") });
      const child = runtime.queries[2]!;
      expect(child.params.options.model).toBe("second-model");
      expect(child.receivedInputs[0]!.origin).toMatchObject({ kind: "peer", from: parent.params.options.sessionId });
      parent.push(resultMessage(parent.params.options.sessionId!, { result: "Nested work launched.", totalCostUsd: 0 }));
      await vi.waitFor(() => expect(parent.receivedInputs).toHaveLength(1));
      child.push(resultMessage(child.params.options.sessionId!, { result: "Nested exact result.", totalCostUsd: 0 }));
      await vi.waitFor(() => expect(parent.receivedInputs).toHaveLength(2));
      expect(parent.receivedInputs[1]).toMatchObject({ origin: { kind: "task-notification" },
        message: { content: expect.stringContaining("Nested exact result.") } });
      expect(root.receivedInputs).toHaveLength(1);
      parent.push(assistantMessage(parent.params.options.sessionId!, "nested-parent-continuation", [{ type: "text", text: "Parent own final result." }]));
      parent.push({ ...resultMessage(parent.params.options.sessionId!, { result: "Parent own final result.", totalCostUsd: 0 }), origin: null });
      await expect(foreground).resolves.toEqual({ text: "Parent own final result." });
      expect(runtime.retiredQueries).toContain(child);
      expect(runtime.retiredQueries).toContain(parent);
      expect(active.events.filter(event => event.type === "message_complete")).toEqual([]);
      const runs = active.events.filter((event): event is Extract<EventPayload, { type: "subagent_run" }> => event.type === "subagent_run");
      expect(runs.some(event => event.run.parentTaskId !== undefined)).toBe(true);
      root.push(resultMessage(binding.nativeSessionId!, { result: "Root completed.", totalCostUsd: 0 }));
      await eventually(() => active.events.some(event => event.type === "done"));
      expect(root.receivedInputs).toHaveLength(1);
    } finally { await adapter.dispose(); }
  });

  test("recursively retires nested managed work when its parent task is stopped", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model", effort: "low" }), contextFor().context);
      const active = contextFor(binding, { operationId: "nested-managed-stop" });
      const context = { ...active.context, modelSelection: { providerId: "configured-provider", modelId: "configured-model" } };
      await adapter.send(textPrompt("Delegate nested work"), context);
      const root = runtime.queries[0]!;
      await root.params.options.managedAgentTool!({ description: "Parent background", prompt: "Keep working.", model: "second-model", run_in_background: true },
        { toolUseId: "parent-background", signal: new AbortController().signal });
      const parent = runtime.queries[1]!;
      const taskId = active.events.find((event): event is Extract<EventPayload, { type: "background_task" }> => event.type === "background_task")!.taskId;
      await parent.params.options.managedAgentTool!({ description: "Nested background", prompt: "Keep nested work alive.", model: "inherit", run_in_background: true },
        { toolUseId: "nested-background-stop", signal: new AbortController().signal });
      const child = runtime.queries[2]!;
      await adapter.cancelBackgroundTask(context, taskId);
      expect(parent.params.options.abortController.signal.aborted).toBe(true);
      expect(child.params.options.abortController.signal.aborted).toBe(true);
      expect(runtime.retiredQueries).toContain(child);
      expect(runtime.retiredQueries).toContain(parent);
      for (const lease of managed.subtaskActivations) expect(lease.release).toHaveBeenCalledOnce();
      child.push(resultMessage(child.params.options.sessionId!, { result: "Late nested result", totalCostUsd: 0 }));
      expect(root.receivedInputs).toHaveLength(1);
    } finally { await adapter.dispose(); }
  });

  test.each([[false, false], [false, true], [true, false]])("retires the exact isolated managed Query before cleanup; retirement unknown=%s preserved=%s", async (unknown, preserved) => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const rootDirectory = await mkdtemp(join(tmpdir(), "joko-managed-isolated-"));
    const verify = vi.fn(async (signal: AbortSignal) => signal.throwIfAborted());
    const assertCurrent = vi.fn();
    const release = vi.fn(async () => {
      expect(runtime.retiredQueries).toContain(runtime.queries[1]);
      return preserved ? "preserved" as const : "released" as const;
    });
    const prepare = vi.fn(async (_input: ClaudeManagedChildWorkspaceInput) => ({ workspaceRoot: rootDirectory, branch: "joko/isolated-child", verify, assertCurrent, release }));
    const adapter = adapterFor(runtime, { managedProviders: managed.port, prepareManagedChildWorkspace: prepare });
    try {
      const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model", effort: "low" }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-isolation-authority" });
      await adapter.send(textPrompt("Isolate delegated work"), { ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" } });
      const result = runtime.queries[0]!.params.options.managedAgentTool!({ description: "Isolated child", prompt: "Work only in your checkout.", isolation: "worktree" },
        { toolUseId: "isolated-child", signal: new AbortController().signal });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
      expect(prepare.mock.calls[0]![0]).toMatchObject({ context: expect.objectContaining({ operationId: "managed-isolation-authority" }),
        childTaskId: expect.stringContaining("managed-agent-"), childSessionId: runtime.queries[1]!.params.options.sessionId, sourceWorkspaceRoot: target.workspaceRoot });
      expect(runtime.queries[1]!.params.options.cwd).toBe(rootDirectory);
      expect(verify).toHaveBeenCalledTimes(2);
      runtime.retirementFailure = unknown;
      runtime.queries[1]!.push(resultMessage(runtime.queries[1]!.params.options.sessionId!, { result: "Isolated work completed.", totalCostUsd: 0 }));
      if (unknown) {
        await expect(result).resolves.toMatchObject({ isError: true });
        expect(release).not.toHaveBeenCalled();
      } else {
        const value = await result;
        expect(value).toEqual({ text: "Isolated work completed.", ...(preserved ? { worktreePath: rootDirectory, worktreeBranch: "joko/isolated-child" } : {}) });
        expect(release).toHaveBeenCalledWith({ writerRetired: true });
        if (preserved) {
          const paths = [rootDirectory, JSON.stringify(rootDirectory).slice(1, -1), rootDirectory.replaceAll("\\", "/")];
          runtime.queries[0]!.push(userToolResult(binding.nativeSessionId!, "preserved-worktree-result", "isolated-child",
            `${JSON.stringify(value)}\n${rootDirectory}\n${paths[2]}`, false));
          await eventually(() => active.events.some(event => event.type === "tool_result"));
          const output = active.events.find((event): event is Extract<EventPayload, { type: "tool_result" }> => event.type === "tool_result")!.output;
          for (const path of paths) expect(output).not.toContain(path);
          expect(output).toContain("[REDACTED]");
        }
      }
      expect(assertCurrent).toHaveBeenCalled();
    } finally {
      runtime.retirementFailure = false;
      await adapter.dispose();
      await rm(rootDirectory, { recursive: true, force: true });
    }
  });

  test("preserves an isolated managed Query checkout when creation fails without a writer retirement proof", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const release = vi.fn(async () => "released" as const);
    const adapter = adapterFor(runtime, { managedProviders: managed.port, prepareManagedChildWorkspace: async () => ({
      workspaceRoot: target.workspaceRoot, branch: "joko/isolated-child", verify: async () => undefined, assertCurrent: () => undefined, release
    }) });
    try {
      const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model", effort: "low" }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-isolated-creation-unknown" });
      await adapter.send(textPrompt("Isolate delegated work"), { ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" } });
      vi.spyOn(runtime, "query").mockRejectedValueOnce(new Error("No authoritative Query handle was returned."));
      await expect(runtime.queries[0]!.params.options.managedAgentTool!({ description: "Isolated child", prompt: "Owned work", isolation: "worktree" },
        { toolUseId: "isolated-creation-unknown", signal: new AbortController().signal })).resolves.toMatchObject({ isError: true });
      expect(release).not.toHaveBeenCalled();
    } finally { await adapter.dispose(); }
  });

  test("serializes completed background child notifications across automatic continuation segments", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider",
        modelId: "configured-model",
        effort: "low"
      }), contextFor().context);
      const active = contextFor(binding, { operationId: "serialized-managed-notifications" });
      await adapter.send(textPrompt("delegate two background children"), {
        ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
      });
      const parent = runtime.queries[0]!;
      const delegate = parent.params.options.managedAgentTool;
      if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
      const firstLaunch = delegate({
        description: "First background child",
        prompt: "Finish first.",
        subagent_type: "general-purpose",
        model: "second-model",
        run_in_background: true
      }, { toolUseId: "first-background-child", signal: new AbortController().signal });
      const secondLaunch = delegate({
        description: "Second background child",
        prompt: "Finish second.",
        subagent_type: "general-purpose",
        model: "second-model",
        run_in_background: true
      }, { toolUseId: "second-background-child", signal: new AbortController().signal });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(3));
      await expect(Promise.all([firstLaunch, secondLaunch])).resolves.toEqual([
        expect.objectContaining({ text: expect.stringContaining("managed-agent-") }),
        expect.objectContaining({ text: expect.stringContaining("managed-agent-") })
      ]);
      const firstChild = runtime.queries[1]!;
      const secondChild = runtime.queries[2]!;

      parent.push(resultMessage(binding.nativeSessionId!, {
        result: "Both background launches accepted.",
        totalCostUsd: 0
      }));
      firstChild.push(assistantMessage(firstChild.params.options.sessionId!, "first-background-answer", [{
        type: "text",
        text: "First background child completed."
      }]));
      firstChild.push(resultMessage(firstChild.params.options.sessionId!, {
        result: "First background child completed.",
        totalCostUsd: 0
      }));
      await vi.waitFor(() => expect(parent.receivedInputs).toHaveLength(2));

      secondChild.push(assistantMessage(secondChild.params.options.sessionId!, "second-background-answer", [{
        type: "text",
        text: "Second background child completed."
      }]));
      secondChild.push(resultMessage(secondChild.params.options.sessionId!, {
        result: "Second background child completed.",
        totalCostUsd: 0
      }));
      await vi.waitFor(() => expect(managed.subtaskActivations.every((activation) =>
        activation.release.mock.calls.length === 1)).toBe(true));
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      expect(parent.receivedInputs).toHaveLength(2);
      expect(parent.receivedInputs[1]).toMatchObject({
        origin: { kind: "task-notification" },
        message: { role: "user", content: expect.stringContaining("First background child completed.") }
      });

      parent.push(assistantMessage(binding.nativeSessionId!, "first-managed-continuation", [{
        type: "text",
        text: "First managed continuation completed."
      }]));
      parent.push({
        ...resultMessage(binding.nativeSessionId!, { result: "First managed continuation completed.", totalCostUsd: 0 }),
        origin: null
      });
      await vi.waitFor(() => expect(parent.receivedInputs).toHaveLength(3));
      expect(parent.receivedInputs[2]).toMatchObject({
        origin: { kind: "task-notification" },
        message: { role: "user", content: expect.stringContaining("Second background child completed.") }
      });
      expect(active.events.some((event) => event.type === "done")).toBe(false);

      parent.push(assistantMessage(binding.nativeSessionId!, "second-managed-continuation", [{
        type: "text",
        text: "All managed continuations completed."
      }]));
      parent.push({
        ...resultMessage(binding.nativeSessionId!, { result: "All managed continuations completed.", totalCostUsd: 0 }),
        origin: null
      });
      await eventually(() => active.events.some((event) => event.type === "done"));
      expect(active.events.at(-1)).toEqual({ type: "done", outcome: "completed" });
    } finally {
      await adapter.dispose();
    }
  });

  test("fails a child whose exact Query cannot start while keeping the parent Query authoritative", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider", modelId: "configured-model", effort: "low"
      }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-child-start-failure" });
      await adapter.send(textPrompt("delegate"), {
        ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
      });
      const query = runtime.queries[0]!;
      const delegate = query.params.options.managedAgentTool;
      if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
      runtime.queryFailure = new Error("child process did not start");
      await expect(delegate({
        description: "Child startup failure",
        prompt: "Do not fall back.",
        subagent_type: "general-purpose",
        model: "second-model"
      }, { toolUseId: "failed-child-start", signal: new AbortController().signal }))
        .resolves.toMatchObject({ isError: true, text: expect.stringContaining("startup") });
      expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce();
      expect(query.closeCalls).toBe(0);
      expect(active.events).toContainEqual(expect.objectContaining({
        type: "subagent_run",
        run: expect.objectContaining({ state: "failed" })
      }));
      runtime.queryFailure = undefined;
      query.push(resultMessage(binding.nativeSessionId!, { result: "Parent recovered.", totalCostUsd: 0 }));
      await eventually(() => active.events.some((event) => event.type === "done"));
    } finally {
      await adapter.dispose();
    }
  });

  test.each(["model denial", "interrupted tool"])("classifies the final Claude reply without exposing a delegated %s to the parent", async mode => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const modelSelection = { providerId: "configured-provider", modelId: "configured-model" };
      const binding = await adapter.createSession(createInput({ ...modelSelection, effort: "low" }), contextFor().context);
      const active = contextFor(binding, { operationId: "denied-child" });
      await adapter.send(textPrompt("delegate"), { ...active.context, modelSelection });
      const parent = runtime.queries[0]!;
      const delegated = parent.params.options.managedAgentTool!({
        description: "Check model access", prompt: "Read this file.", model: "second-model"
      }, { toolUseId: "child-denial", signal: new AbortController().signal });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
      const child = runtime.queries[1]!, id = child.params.options.sessionId!;
      const diagnostic = "API Error: 403 User not allowed to access model private-model";
      if (mode === "model denial") {
        child.push({ ...assistantMessage(id, randomUUID(), [{ type: "text", text: diagnostic }]), error: "authentication_failed" });
        child.push({ ...resultMessage(id, { result: diagnostic, totalCostUsd: 0 }), is_error: true });
      } else {
        child.push(assistantMessage(id, randomUUID(), [
          { type: "tool_use", id: "incomplete", name: "Read", input: { __unparsedToolInput: "private-model" } }
        ]));
        child.push(userToolResult(id, randomUUID(), "incomplete", "InputValidationError: private-model could not be parsed as JSON", true));
        child.push(resultMessage(id, { result: "", totalCostUsd: 0 }));
      }
      await expect(delegated).resolves.toMatchObject({ isError: true,
        text: expect.stringContaining(mode === "model denial" ? "cannot access" : "stream ended") });
      parent.push(resultMessage(binding.nativeSessionId!, { result: "Parent completed.", totalCostUsd: 0 }));
      await eventually(() => active.events.some(event => event.type === "done"));
      expect(active.events.at(-1)).toEqual({ type: "done", outcome: "completed" });
      expect(JSON.stringify(active.events)).not.toContain("private-model");
      expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce();
    } finally { await adapter.dispose(); }
  });

  test("rejects a managed child Result that retains unowned queued input", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider", modelId: "configured-model", effort: "low"
      }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-child-queued-result" });
      await adapter.send(textPrompt("delegate"), {
        ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
      });
      const parent = runtime.queries[0]!;
      const delegate = parent.params.options.managedAgentTool;
      if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
      const delegated = delegate({
        description: "Queued child result",
        prompt: "Return only for this prompt.",
        subagent_type: "general-purpose",
        model: "second-model"
      }, { toolUseId: "queued-child-result", signal: new AbortController().signal });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
      const child = runtime.queries[1]!;
      child.push({
        ...resultMessage(child.params.options.sessionId!, { result: "Unowned continuation.", totalCostUsd: 0 }),
        queued_turn_count: 1
      });
      await expect(delegated).resolves.toMatchObject({
        isError: true,
        text: expect.stringContaining("authoritative Result")
      });
      expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce();
      expect(parent.closeCalls).toBe(0);
      expect(active.events).toContainEqual(expect.objectContaining({
        type: "subagent_run",
        run: expect.objectContaining({ state: "failed" })
      }));
      parent.push(resultMessage(binding.nativeSessionId!, { result: "Parent completed.", totalCostUsd: 0 }));
      await eventually(() => active.events.some((event) => event.type === "done"));
    } finally {
      await adapter.dispose();
    }
  });

  test("bounds a managed child tool result by UTF-8 bytes without splitting text", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider", modelId: "configured-model", effort: "low"
      }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-child-utf8-result" });
      await adapter.send(textPrompt("delegate"), {
        ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
      });
      const parent = runtime.queries[0]!;
      const delegate = parent.params.options.managedAgentTool;
      if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
      const delegated = delegate({
        description: "Bound UTF-8 result",
        prompt: "Return bounded Unicode.",
        model: "second-model"
      }, { toolUseId: "bounded-unicode-child", signal: new AbortController().signal });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
      const child = runtime.queries[1]!;
      child.push(resultMessage(child.params.options.sessionId!, {
        result: "🙂".repeat(20_000),
        totalCostUsd: 0
      }));
      const result = await delegated;
      expect(result.isError).toBeUndefined();
      expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(64 * 1024);
      expect(result.text.endsWith("🙂")).toBe(true);
      expect(result.text).not.toContain("�");
      parent.push(resultMessage(binding.nativeSessionId!, { result: "Parent completed.", totalCostUsd: 0 }));
      await eventually(() => active.events.some((event) => event.type === "done"));
    } finally {
      await adapter.dispose();
    }
  });

  test("cancels a background managed child whose independent Query never confirms startup", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({
      autoReplayInputs: false,
      initialFrameOverrides: { model: "configured-model", effort: "low" }
    });
    const adapter = adapterFor(runtime, { managedProviders: managed.port, initializationTimeoutMs: 25 });
    try {
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider", modelId: "configured-model", effort: "low"
      }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-child-start-timeout" });
      await adapter.send(textPrompt("delegate"), {
        ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
      });
      const parent = runtime.queries[0]!;
      const delegate = parent.params.options.managedAgentTool;
      if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
      runtime.admitTurns = false;
      await expect(delegate({
        description: "Unconfirmed background child",
        prompt: "Do not outlive startup acknowledgement.",
        subagent_type: "general-purpose",
        model: "second-model",
        run_in_background: true
      }, { toolUseId: "unconfirmed-background-child", signal: new AbortController().signal }))
        .resolves.toMatchObject({ isError: true, text: expect.stringContaining("startup") });
      await vi.waitFor(() => expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce());
      expect(runtime.queries[1]!.closeCalls).toBeGreaterThanOrEqual(1);
      expect(active.events).toContainEqual(expect.objectContaining({
        type: "subagent_run",
        run: expect.objectContaining({ state: "stopped" })
      }));
      parent.push(resultMessage(binding.nativeSessionId!, { result: "Parent completed.", totalCostUsd: 0 }));
      await eventually(() => active.events.some((event) => event.type === "done"));
    } finally {
      await adapter.dispose();
    }
  });

  test("deduplicates a repeated managed tool identity and rejects payload or model substitution", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model", effort: "low" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    try {
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider", modelId: "configured-model", effort: "low"
      }), contextFor().context);
      const active = contextFor(binding, { operationId: "managed-child-deduplication" });
      await adapter.send(textPrompt("delegate"), {
        ...active.context,
        modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
      });
      const query = runtime.queries[0]!;
      const delegate = query.params.options.managedAgentTool;
      if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
      const input = {
        description: "Stable delegated request",
        prompt: "Return once.",
        subagent_type: "general-purpose",
        model: "second-model"
      };
      const first = delegate(input, { toolUseId: "stable-child", signal: new AbortController().signal });
      const duplicate = delegate(input, { toolUseId: "stable-child", signal: new AbortController().signal });
      const concurrentSubstitution = delegate({ ...input, prompt: "Changed during admission." }, {
        toolUseId: "stable-child",
        signal: new AbortController().signal
      });
      await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
      await expect(concurrentSubstitution).resolves.toMatchObject({
        isError: true,
        text: expect.stringContaining("changed identity")
      });
      await expect(delegate({ ...input, model: "compatible-model" }, {
        toolUseId: "stable-child",
        signal: new AbortController().signal
      })).resolves.toMatchObject({ isError: true, text: expect.stringContaining("changed identity") });
      const child = runtime.queries[1]!;
      child.push(resultMessage(child.params.options.sessionId!, { result: "Only once.", totalCostUsd: 0 }));
      await expect(Promise.all([first, duplicate])).resolves.toEqual([{ text: "Only once." }, { text: "Only once." }]);
      await expect(delegate(input, {
        toolUseId: "stable-child",
        signal: new AbortController().signal
      })).resolves.toEqual({ text: "Only once." });
      await expect(delegate({ ...input, prompt: "Changed after completion." }, {
        toolUseId: "stable-child",
        signal: new AbortController().signal
      })).resolves.toMatchObject({ isError: true, text: expect.stringContaining("changed identity") });
      expect(runtime.queries).toHaveLength(2);
      expect(managed.subtaskActivations).toHaveLength(1);
      expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce();
      query.push(resultMessage(binding.nativeSessionId!, { result: "Parent completed.", totalCostUsd: 0 }));
      await eventually(() => active.events.some((event) => event.type === "done"));
    } finally {
      await adapter.dispose();
    }
  });

  test("passes managed limits remotely and restarts an unpersisted Query on the same native identity", async () => {
    const managed = managedProviderFixture();
    const remoteTarget: TargetDescriptor = {
      ...target,
      id: "target-remote-managed-limits",
      workspaceRoot: "/srv/project",
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote-managed-limits", hostId: "host-a", workspaceRoot: "/srv/project" }
    };
    const remoteRuntime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: "/srv/project", model: "configured-model" } });
    const close = vi.fn(async () => undefined);
    const adapter = adapterFor(new FakeSdkRuntime(), {
      managedProviders: managed.port,
      resolveNativeMemoryEnabled: () => false,
      remoteRuntimes: {
        resolve: async () => ({
          runtime: remoteRuntime,
          workspaceRoot: "/srv/project",
          remote: true,
          assertCurrent: () => undefined
        }),
        close
      }
    });
    const binding = await adapter.createSession(
      createInput({ target: remoteTarget, providerId: "configured-provider", modelId: "configured-model" }),
      contextFor(undefined, { target: remoteTarget }).context
    );
    expect(remoteRuntime.queries).toHaveLength(1);
    expect(remoteRuntime.queries[0]!.params.options).toMatchObject({
      cwd: "/srv/project",
      env: {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "64000",
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "57.6",
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000"
      },
      settings: {
        autoDreamEnabled: false,
        autoMemoryEnabled: false,
        env: {
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000",
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "64000",
          CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "57.6",
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000"
        }
      }
    });
    remoteRuntime.sessions.clear();
    const selected = await adapter.setModel("configured-provider", "second-model", contextFor(binding, { target: remoteTarget }).context);
    expect(selected.modelId).toBe("second-model");
    expect(remoteRuntime.queries[0]!.closeCalls).toBe(1);
    expect(remoteRuntime.retiredQueries).toEqual([remoteRuntime.queries[0]]);
    expect(remoteRuntime.queries[1]!.params.options).toMatchObject({
      sessionId: binding.nativeSessionId,
      model: "second-model",
      env: {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000",
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000"
      }
    });
    expect(remoteRuntime.queries[1]!.params.options.resume).toBeUndefined();
    await adapter.closeSession(binding, contextFor(binding, { target: remoteTarget }).context);
    await adapter.dispose();
    expect(close).toHaveBeenCalledOnce();
  });

  test("revokes the managed HTTP lease as Stop starts while native cancellation confirmation is still pending", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context);
    const source = contextFor(binding, { operationId: "stopped-managed-turn" });
    const context = { ...source.context, modelSelection: { providerId: "configured-provider", modelId: "configured-model" } };
    await adapter.send(textPrompt("begin"), context);
    let acknowledge!: () => void;
    runtime.queries[0]!.interruptHandler = () => new Promise((resolvePromise) => { acknowledge = () => resolvePromise({ still_queued: [] }); });
    const stopping = adapter.abort(context);
    expect(managed.activations[0]!.release).toHaveBeenCalledOnce();
    expect(() => managed.activations[0]!.input.assertCurrent()).toThrow();
    expect(source.events.some((event) => event.type === "done")).toBe(false);
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function"));
    acknowledge();
    await stopping;
    runtime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "", totalCostUsd: 0, terminalReason: "aborted_tools" }));
    await vi.waitFor(() => expect(source.events.at(-1)).toEqual({ type: "done", outcome: "aborted" }));
    await adapter.dispose();
  });

  test("restores the durable configured route and changes it by retiring and resuming the exact native session", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context);
    await adapter.closeSession(binding, contextFor(binding).context);
    const context = { ...contextFor({ ...binding, generation: 2 }, { generation: 2 }).context, modelSelection: { providerId: "configured-provider", modelId: "configured-model" } };
    const restored = await adapter.resumeSession(binding, context);
    expect(restored).toMatchObject({ providerId: "configured-provider", modelId: "configured-model", binding: { generation: 2 } });
    expect(runtime.queries[1]!.params.options).toMatchObject({ resume: binding.nativeSessionId, model: "configured-model" });
    expect(runtime.queries[1]!.params.options.env).toMatchObject({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000"
    });
    const selected = await adapter.setModel("configured-provider", "second-model", { ...context, binding: restored.binding });
    expect(selected.modelId).toBe("second-model");
    expect(runtime.queries[1]!.closeCalls).toBe(1);
    expect(runtime.queries[2]!.params.options).toMatchObject({ resume: binding.nativeSessionId, model: "second-model" });
    expect(runtime.queries[2]!.params.options.env).toMatchObject({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000"
    });
    expect(managed.activations).toEqual([]);
    await adapter.dispose();
  });

  test("refuses a disabled or stale managed route before offering input and never falls back to native authentication", async () => {
    const managed = managedProviderFixture();
    managed.enabled = false;
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    await expect(adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context)).rejects.toThrow();
    expect(runtime.queries).toEqual([]);
    managed.enabled = true;
    const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context);
    managed.enabled = false;
    await expect(adapter.send(textPrompt("not dispatched"), { ...contextFor(binding, { operationId: "stale-route" }).context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" } })).rejects.toThrow();
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(managed.activations).toEqual([]);
    await adapter.dispose();
  });

  test.each(["selection", "input"])("refreshes the durable pair before new %s after its route revision changes without changing the native Session", async (action) => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model", effort: "high" }), contextFor().context);
    const source = contextFor(binding, { operationId: "revised-route" });
    const context = { ...source.context, modelSelection: { providerId: "configured-provider", modelId: "configured-model" } };
    managed.revision = "revision-two";
    if (action === "selection") await adapter.setModel("configured-provider", "configured-model", context);
    else await adapter.send(textPrompt("new revision input"), context);
    expect(runtime.queries).toHaveLength(2);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    expect(runtime.queries[1]!.params.options).toMatchObject({
      resume: binding.nativeSessionId,
      model: "configured-model",
      settings: { modelSettings: { "configured-model": { effortLevel: "high" } } }
    });
    expect(runtime.queries[1]!.params.options.effort).toBeUndefined();
    expect(runtime.retiredQueries).toEqual([runtime.queries[0]]);
    expect(managed.activations).toHaveLength(action === "selection" ? 0 : 1);
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    if (action === "input") expect(runtime.queries[1]!.receivedInputs[0]!.message.content).toBe("new revision input");
    await adapter.dispose();
  });

  test.each(["selection", "input"])("restarts the same fresh native identity before %s when no Session was persisted", async (action) => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model" } });
    let nativeMemoryEnabled = false;
    let subagentModel: string | undefined = "compatible-model";
    const adapter = adapterFor(runtime, {
      managedProviders: managed.port,
      resolveNativeMemoryEnabled: () => nativeMemoryEnabled,
      resolveSubagentModel: () => subagentModel
    });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model", effort: "high", permissionMode: "auto"
    }), {
      ...contextFor().context,
      extraDirectories: [{ id: "workspace", path: process.cwd(), access: "read_write" }]
    });
    const source = contextFor(binding, { operationId: "fresh-route" });
    const context = { ...source.context, modelSelection: { providerId: "configured-provider", modelId: "configured-model" } };
    runtime.sessions.clear();
    managed.revision = "revision-two";
    nativeMemoryEnabled = true;
    subagentModel = undefined;
    if (action === "selection") await adapter.setModel("configured-provider", "configured-model", context);
    else await adapter.send(textPrompt("first persisted input"), context);
    expect(runtime.queries).toHaveLength(2);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(runtime.retiredQueries).toEqual([runtime.queries[0]]);
    expect(runtime.queries[1]!.params.options).toMatchObject({
      sessionId: binding.nativeSessionId,
      model: "configured-model",
      permissionMode: runtime.queries[0]!.params.options.permissionMode,
      additionalDirectories: [process.cwd()],
      settings: {
        autoMemoryEnabled: true,
        autoDreamEnabled: true,
        modelSettings: { "configured-model": { effortLevel: "high" } }
      }
    });
    expect(runtime.queries[1]!.params.options.effort).toBeUndefined();
    expect(runtime.queries[1]!.params.options.resume).toBeUndefined();
    expect(runtime.queries[0]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBe("compatible-model");
    expect(runtime.queries[1]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBeUndefined();
    expect(managed.activations).toHaveLength(action === "selection" ? 0 : 1);
    if (action === "input") {
      expect(runtime.queries[1]!.receivedInputs[0]!.message.content).toBe("first persisted input");
    }
    await adapter.dispose();
  });

  test("restarts an unpersisted managed Query on the native provider without changing its identity", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model"
    }), contextFor().context);
    runtime.sessions.clear();
    const selected = await adapter.setModel("claude-code", "model-b", contextFor(binding).context);
    expect(selected).toMatchObject({ providerId: "claude-code", modelId: "model-b" });
    expect(runtime.queries).toHaveLength(2);
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(runtime.retiredQueries).toEqual([runtime.queries[0]]);
    expect(runtime.queries[1]!.params.options).toMatchObject({
      sessionId: binding.nativeSessionId,
      model: "model-b"
    });
    expect(runtime.queries[1]!.params.options.resume).toBeUndefined();
    expect(runtime.queries[1]!.params.options.env["CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"]).toBeUndefined();
    expect(managed.activations).toEqual([]);
    await adapter.dispose();
  });

  test("does not treat missing metadata as an empty Session after native input was consumed", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "configured-model" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model"
    }), contextFor().context);
    const first = contextFor(binding, { operationId: "persist-before-missing" });
    await adapter.send(textPrompt("persisted input"), {
      ...first.context, modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    });
    runtime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
    await eventually(() => first.events.some((event) => event.type === "done"));
    await vi.waitFor(async () => {
      await expect(adapter.inspectSession(binding, contextFor(binding).context))
        .resolves.toMatchObject({ streaming: false });
    });
    runtime.sessions.clear();
    managed.revision = "revision-two";
    await expect(adapter.send(textPrompt("not sent"), {
      ...contextFor(binding, { operationId: "missing-after-input" }).context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    })).rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.receivedInputs.map((input) => input.message.content)).toEqual(["persisted input"]);
    expect(managed.activations).toHaveLength(1);
    await adapter.dispose();
  });

  test("does not replace a fresh Query when public Session history is already present", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model"
    }), contextFor().context);
    runtime.sessions.clear();
    runtime.messages.set(binding.nativeSessionId!, [historyMessage(
      "user",
      randomUUID(),
      binding.nativeSessionId!,
      { role: "user", content: "history owned by another writer" }
    )]);
    managed.revision = "revision-two";
    await expect(adapter.setModel(
      "configured-provider",
      "configured-model",
      contextFor(binding).context
    )).rejects.toMatchObject({
      publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP", stateMayHaveChanged: false }
    });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.closeCalls).toBe(0);
    expect(runtime.messageOptions).toEqual([{
      sessionId: binding.nativeSessionId,
      options: expect.objectContaining({ limit: 1, offset: 0, includeSystemMessages: true })
    }]);
    await adapter.dispose();
  });

  test("keeps the fresh Query when public Session history inspection is uncertain", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model"
    }), contextFor().context);
    runtime.sessions.clear();
    vi.spyOn(runtime, "getSessionMessages").mockRejectedValue(new Error("Native history is unavailable."));
    managed.revision = "revision-two";
    await expect(adapter.setModel(
      "configured-provider",
      "configured-model",
      contextFor(binding).context
    )).rejects.toMatchObject({
      publicError: { code: "NATIVE_SESSION_INSPECTION_FAILED", stateMayHaveChanged: false }
    });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.closeCalls).toBe(0);
    await adapter.dispose();
  });

  test("does not treat a resumed Query with missing metadata as a fresh empty Session", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model"
    }), contextFor().context);
    await adapter.closeSession(binding, contextFor(binding).context);
    const resumedBinding = { ...binding, generation: 2 };
    const context = {
      ...contextFor(resumedBinding, { generation: 2 }).context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    };
    await adapter.resumeSession(binding, context);
    runtime.sessions.clear();
    managed.revision = "revision-two";
    await expect(adapter.setModel("configured-provider", "configured-model", context))
      .rejects.toMatchObject({
        publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP", stateMayHaveChanged: false }
      });
    expect(runtime.queries).toHaveLength(2);
    expect(runtime.queries[1]!.closeCalls).toBe(0);
    expect(runtime.queries[1]!.receivedInputs).toEqual([]);
    await adapter.dispose();
  });

  test("does not dispatch a new prompt when fresh Query retirement is unknown", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model"
    }), contextFor().context);
    runtime.sessions.clear();
    runtime.retirementFailure = true;
    managed.revision = "revision-two";
    await expect(adapter.send(textPrompt("not sent"), {
      ...contextFor(binding, { operationId: "unknown-fresh-retirement" }).context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    })).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(runtime.retiredQueries).toEqual([runtime.queries[0]]);
    expect(managed.activations).toEqual([]);
    await adapter.dispose();
  });

  test.each(["metadata", "history"] as const)(
    "rechecks %s after exact retirement before choosing a fresh restart",
    async (appears) => {
      const managed = managedProviderFixture();
      const runtime = new FakeSdkRuntime();
      const adapter = adapterFor(runtime, { managedProviders: managed.port });
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider", modelId: "configured-model"
      }), contextFor().context);
      runtime.sessions.clear();
      managed.revision = "revision-two";
      vi.spyOn(runtime, "retireQuery").mockImplementation(async (query) => {
        runtime.retiredQueries.push(query);
        if (appears === "metadata") {
          runtime.sessions.set(binding.nativeSessionId!, sessionInfo(binding.nativeSessionId!));
        } else {
          runtime.messages.set(binding.nativeSessionId!, [historyMessage(
            "user",
            randomUUID(),
            binding.nativeSessionId!,
            { role: "user", content: "persisted during retirement" }
          )]);
        }
      });
      const changing = adapter.setModel("configured-provider", "configured-model", contextFor(binding).context);
      if (appears === "metadata") {
        await expect(changing).resolves.toMatchObject({ modelId: "configured-model" });
        expect(runtime.queries).toHaveLength(2);
        expect(runtime.queries[1]!.params.options.resume).toBe(binding.nativeSessionId);
        expect(runtime.queries[1]!.params.options.sessionId).toBeUndefined();
      } else {
        await expect(changing).rejects.toMatchObject({
          publicError: { code: "MANAGED_PROVIDER_ROUTE_UNAVAILABLE", stateMayHaveChanged: true }
        });
        expect(runtime.queries).toHaveLength(1);
      }
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
      await adapter.dispose();
    }
  );

  test.each(["cancelled after retirement", "replacement startup failure"] as const)(
    "does not reconstruct or dispatch an unpersisted Session after %s",
    async (failure) => {
      const managed = managedProviderFixture();
      const runtime = new FakeSdkRuntime();
      const adapter = adapterFor(runtime, { managedProviders: managed.port });
      const binding = await adapter.createSession(createInput({
        providerId: "configured-provider", modelId: "configured-model"
      }), contextFor().context);
      runtime.sessions.clear();
      managed.revision = "revision-two";
      const cancellation = new AbortController();
      if (failure === "cancelled after retirement") {
        vi.spyOn(runtime, "retireQuery").mockImplementation(async (query) => {
          runtime.retiredQueries.push(query);
          cancellation.abort();
        });
      } else {
        runtime.queryFailure = new Error("The replacement Query could not start.");
      }
      await expect(adapter.setModel("configured-provider", "configured-model", {
        ...contextFor(binding).context,
        signal: cancellation.signal
      })).rejects.toMatchObject({
        publicError: { code: "MANAGED_PROVIDER_ROUTE_UNAVAILABLE", stateMayHaveChanged: true }
      });
      expect(runtime.queries).toHaveLength(1);
      expect(runtime.queries[0]!.closeCalls).toBe(1);
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
      expect(runtime.retiredQueries).toEqual([runtime.queries[0]]);
      expect(managed.activations).toEqual([]);
      await adapter.dispose();
    }
  );

  test("retires a fresh replacement whose first init frame does not confirm the selected route", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { model: "another-model" } });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model"
    }), contextFor().context);
    runtime.sessions.clear();
    managed.revision = "revision-two";
    const turn = contextFor(binding, { operationId: "mismatched-fresh-route" });
    await expect(adapter.send(textPrompt("must not continue on a mismatched route"), {
      ...turn.context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    })).rejects.toMatchObject({
      publicError: { code: "NATIVE_DISPATCH_UNKNOWN", stateMayHaveChanged: true }
    });
    expect(runtime.queries).toHaveLength(2);
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(runtime.queries[1]!.receivedInputs).toHaveLength(1);
    expect(runtime.queries[1]!.params.options.abortController.signal.aborted).toBe(true);
    expect(runtime.queries[1]!.closeCalls).toBe(1);
    expect(runtime.queries[1]!.interruptCalls).toBe(0);
    expect(turn.events).toEqual([]);
    expect(managed.activations).toHaveLength(1);
    expect(managed.activations[0]!.release).toHaveBeenCalledOnce();
    await adapter.dispose();
  });

  test("rejects a prepared route whose model belongs to another Provider before creating a Query", async () => {
    const managed = managedProviderFixture();
    const dispose = vi.fn();
    const port: ManagedProviderRuntimePort = { ...managed.port, prepare: async (owner) => {
      const route = await managed.port.prepare(owner);
      return { ...route, model: { ...route.model, providerId: "another-provider" }, dispose };
    } };
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: port });
    await expect(adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context))
      .rejects.toMatchObject({ publicError: { code: "MANAGED_PROVIDER_ROUTE_UNAVAILABLE", stateMayHaveChanged: false } });
    expect(dispose).toHaveBeenCalledOnce();
    expect(runtime.queries).toEqual([]);
    await adapter.dispose();
  });

  test("rejects invalid managed model limits before advertising the model or creating a Query", async () => {
    const managed = managedProviderFixture();
    const invalidModel = { ...managed.port.listModels()[0]!, contextWindow: -1 };
    const port: ManagedProviderRuntimePort = {
      ...managed.port,
      listModels: () => [invalidModel],
      prepare: async (owner) => {
        const route = await managed.port.prepare(owner);
        return { ...route, model: invalidModel };
      }
    };
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: port });
    expect((await adapter.describe()).models.some((model) => model.providerId === "configured-provider")).toBe(false);
    await expect(adapter.createSession(
      createInput({ providerId: "configured-provider", modelId: "configured-model" }),
      contextFor().context
    )).rejects.toMatchObject({
      publicError: { code: "MANAGED_PROVIDER_MODEL_LIMIT_INVALID", stateMayHaveChanged: false }
    });
    expect(runtime.queries).toEqual([]);
    await adapter.dispose();
  });

  test.each(["cancel", "close"])("releases a late managed request activation after %s without admitting native input", async (ending) => {
    const managed = managedProviderFixture();
    let finishActivation!: () => void;
    const release = vi.fn();
    let activationStarted = false;
    const port: ManagedProviderRuntimePort = { ...managed.port, prepare: async (owner) => {
      const route = await managed.port.prepare(owner);
      return { ...route, activate: async () => {
        activationStarted = true;
        await new Promise<void>((resolvePromise) => { finishActivation = resolvePromise; });
        return { release };
      } };
    } };
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { managedProviders: port });
    const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: "configured-model" }), contextFor().context);
    const cancellation = new AbortController();
    const source = contextFor(binding, { operationId: "cancelled-activation" });
    const sending = adapter.send(textPrompt("not admitted"), { ...source.context, signal: cancellation.signal,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" } });
    const rejected = expect(sending).rejects.toThrow();
    await vi.waitFor(() => expect(activationStarted).toBe(true));
    if (ending === "cancel") cancellation.abort();
    else await adapter.closeSession(binding, source.context);
    await rejected;
    finishActivation();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(source.events).toEqual([]);
    await adapter.dispose();
  });

  test("rejects a same-session start rewind without inventing an inclusive message or starting a Query", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    expect((await adapter.describe()).capabilities.get("session.rewind_to_start")?.supported).toBe(false);
    await expect(adapter.navigateTree({ kind: "session_start" }, false, contextFor().context, undefined, navigationAuthority)).rejects.toThrow();
    await adapter.dispose();
  });

  test("describes only authoritative Backend lifecycle state and the exact mature SDK", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);

    const descriptor = await adapter.describe();

    expect(descriptor.adapterKind).toBe("claude-agent-sdk-stdio");
    expect(descriptor.instanceGeneration).toBe(INSTANCE_GENERATION);
    expect(descriptor.version).toBe(`sdk-${CLAUDE_AGENT_SDK_VERSION}+cli-2.1.321`);
    expect(descriptor.installationState).toBe("installed");
    expect(descriptor.authenticationState).toBe("signed_out");
    expect(descriptor.models.map((model) => model.modelId)).toEqual(["model-a", "model-b"]);
    expect("installed" in descriptor).toBe(false);
    expect("authenticated" in descriptor).toBe(false);
    expect(descriptor.capabilities.get("turn.stream")?.supported).toBe(true);
    expect(descriptor.capabilities.get("session.discovery")?.supported).toBe(true);
    expect(descriptor.capabilities.get("session.catalog")?.supported).toBe(true);
    expect(descriptor.capabilities.get("session.clone")?.supported).toBe(true);
    expect(descriptor.capabilities.get("session.fork")?.supported).toBe(true);
    expect(descriptor.capabilities.get("provider.refresh")?.supported).toBe(true);
    expect(descriptor.capabilities.get("provider.model_refresh")?.supported).toBe(true);
    expect(descriptor.capabilities.get("background.tasks")?.supported).toBe(true);
    expect(descriptor.capabilities.get("background.tasks.cancel")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.list")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.detail")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.transcript")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.stop")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.steer")?.supported).toBe(false);
    expect(descriptor.capabilities.get("subagents.default_model")).toMatchObject({ supported: false, reason: "not_implemented" });
    expect(descriptor.providers).toEqual([expect.objectContaining({
      providerId: "claude-code",
      supportsLogin: false,
      supportsLogout: false,
      supportsRefresh: true,
      supportsModelRefresh: true
    })]);
    expect(descriptor.capabilities.get("turn.steer")?.supported).toBe(true);
    expect(descriptor.capabilities.get("workspace.extra_dirs")?.options).toEqual(["read_only", "read_write"]);
  });

  test.each(["2.1.280", "2.1.291", "2.1.293", "unknown"])("keeps same-turn input closed for an unverified CLI %s", async (version) => {
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { claude_code_version: version } });
    runtime.probeCliVersion = version;
    const adapter = adapterFor(runtime);
    expect((await adapter.describe()).capabilities.get("turn.steer")).toMatchObject({ supported: false, reason: "upstream_missing" });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    await adapter.send(textPrompt("Start"), contextFor(binding, { operationId: "start" }).context);
    await expect(adapter.send({ ...textPrompt("Adjust"), disposition: "steer" }, contextFor(binding, { operationId: "adjust" }).context))
      .rejects.toMatchObject({ publicError: { code: "BACKEND_CAPABILITY_UNAVAILABLE", stateMayHaveChanged: false } });
    expect(runtime.queries[0]!.receivedInputs).toHaveLength(1);
    await adapter.dispose();
  });

  test.each(["replay", "result"])("acknowledges same-turn input through an exact %s and keeps content and usage on the parent", async (ack) => {
    const runtime = new FakeSdkRuntime({ autoReplayInputs: false });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const parent = contextFor(binding, { operationId: "parent" });
    const adjustment = contextFor(binding, { operationId: "adjustment" });
    await adapter.send(textPrompt("Start"), parent.context);
    const query = runtime.queries[0]!;
    expect(query.params.options.extraArgs).toEqual({ "replay-user-messages": null });
    query.push(assistantMessage(binding.nativeSessionId!, randomUUID(), [{ type: "text", text: "Before adjustment." }]));
    let admitted = false;
    const sending = adapter.send({ ...textPrompt("Adjust in this turn"), disposition: "steer" }, adjustment.context)
      .then(() => { admitted = true; });
    await vi.waitFor(() => expect(query.receivedInputs).toHaveLength(2));
    expect(admitted).toBe(false);
    expect(runtime.queries).toHaveLength(1);
    expect(adjustment.events).toEqual([]);
    const native = query.receivedInputs[1]!;
    if (ack === "replay") {
      query.push({ ...native, isReplay: true, session_id: binding.nativeSessionId });
      await sending;
      query.push({ ...native, isReplay: true, session_id: binding.nativeSessionId });
      await expect(adapter.send({ ...textPrompt("Duplicate"), disposition: "steer" }, adjustment.context))
        .rejects.toMatchObject({ publicError: { code: "NATIVE_INPUT_ALREADY_DISPATCHED", stateMayHaveChanged: true } });
    }
    const result = {
      ...resultMessage(binding.nativeSessionId!, { result: "Finished", totalCostUsd: 0.1 }),
      user_message_uuid: ack === "result" ? native.uuid : query.receivedInputs[0]!.uuid,
      user_message_uuids: query.receivedInputs.map((message) => message.uuid), queued_turn_count: 0
    };
    query.push(result);
    await sending;
    await vi.waitFor(() => expect(parent.events.at(-1)).toEqual({ type: "done", outcome: "completed" }));
    query.push(result);
    expect(adjustment.events).toEqual([{ type: "done", outcome: "completed" }]);
    expect(parent.events.filter((event) => event.type === "usage")).toHaveLength(1);
    expect(parent.events.filter((event) => event.type === "message_complete")).toEqual([
      expect.objectContaining({ blocks: [{ kind: "text", text: "Before adjustment." }] })
    ]);
    await adapter.dispose();
  });

  test.each(["missing consumption", "queued backlog", "foreign consumption"])("retires an acknowledged steer with %s in its Result", async (failure) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const parent = contextFor(binding, { operationId: "parent" });
    const adjustment = contextFor(binding, { operationId: "adjustment" });
    await adapter.send(textPrompt("Start"), parent.context);
    await adapter.send({ ...textPrompt("Adjust"), disposition: "steer" }, adjustment.context);
    const query = runtime.queries[0]!;
    const ids = query.receivedInputs.map((message) => message.uuid);
    query.push({ ...resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.1 }),
      user_message_uuid: ids[0],
      user_message_uuids: failure === "missing consumption" ? ids.slice(0, 1)
        : failure === "foreign consumption" ? [...ids, randomUUID()] : ids,
      queued_turn_count: failure === "queued backlog" ? 1 : 0
    });
    await vi.waitFor(() => expect(query.closeCalls).toBe(1));
    expect(adjustment.events).toEqual([
      expect.objectContaining({ type: "error", terminal: true, error: expect.objectContaining({ stateMayHaveChanged: true }) }),
      { type: "done", outcome: "failed" }
    ]);
    expect(parent.events.at(-1)).toEqual({ type: "done", outcome: "failed" });
    expect(parent.events.some((event) => event.type === "message_complete")).toBe(false);
    await adapter.dispose();
  });

  test.each(["caller cancellation", "original Result"])("withdraws unread same-turn input on %s and leaves the Query usable", async (ending) => {
    const runtime = new FakeSdkRuntime({ pauseAfterFirstInput: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const parent = contextFor(binding, { operationId: "parent" });
    await adapter.send(textPrompt("Start"), parent.context);
    const query = runtime.queries[0]!;
    const cancellation = new AbortController();
    const sending = adapter.send({ ...textPrompt("Adjust"), disposition: "steer" }, {
      ...contextFor(binding, { operationId: "adjustment" }).context, signal: cancellation.signal
    });
    const rejected = expect(sending).rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    await vi.waitFor(async () => expect((await adapter.inspectSession(binding, parent.context)).pendingMessages).toBe(1));
    // Let preparation finish and place its input into the unread SDK slot.
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    if (ending === "caller cancellation") cancellation.abort();
    query.push(resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.1 }));
    await rejected;
    await vi.waitFor(() => expect(parent.events.at(-1)).toEqual({ type: "done", outcome: "completed" }));
    query.resumeInputs();
    await adapter.send(textPrompt("Next explicit prompt"), contextFor(binding, { operationId: "next" }).context);
    expect(query.receivedInputs.map((message) => message.message.content)).toEqual(["Start", "Next explicit prompt"]);
    expect(query.closeCalls).toBe(0);
    await adapter.dispose();
  });

  test.each(["timeout", "cancel", "stop", "close", "original Result"])("fences consumed but unacknowledged steer on %s including late replay", async (ending) => {
    const runtime = new FakeSdkRuntime({ autoReplayInputs: false, leaveOutputOpenOnClose: true });
    const adapter = adapterFor(runtime, { admissionTimeoutMs: ending === "timeout" ? 150 : 500 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const parent = contextFor(binding, { operationId: "parent" });
    await adapter.send(textPrompt("Start"), parent.context);
    const query = runtime.queries[0]!;
    const adjustment = contextFor(binding, { operationId: "adjustment" });
    const cancellation = new AbortController();
    const sending = adapter.send({ ...textPrompt("Adjust"), disposition: "steer" }, { ...adjustment.context, signal: cancellation.signal });
    const rejected = expect(sending).rejects.toMatchObject({ publicError: { code: "NATIVE_DISPATCH_UNKNOWN", stateMayHaveChanged: true } });
    await vi.waitFor(() => expect(query.receivedInputs).toHaveLength(2));
    if (ending === "cancel") cancellation.abort();
    if (ending === "stop") await adapter.abort(parent.context).catch(() => undefined);
    if (ending === "close") await adapter.closeSession(binding, parent.context);
    if (ending === "original Result") query.push({
      ...resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.1 }), user_message_uuid: query.receivedInputs[0]!.uuid
    });
    await rejected;
    await vi.waitFor(() => expect(query.closeCalls).toBe(1));
    const before = [...parent.events];
    query.push({ ...query.receivedInputs[1]!, isReplay: true, session_id: binding.nativeSessionId });
    query.push(resultMessage(binding.nativeSessionId!, { result: "Late", totalCostUsd: 1 }));
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(adjustment.events).toEqual([]);
    expect(parent.events).toEqual(before);
    expect(query.receivedInputs).toHaveLength(2);
    query.endOutput();
    await adapter.dispose();
  });

  test("waits for authoritative Stop before settling an acknowledged steer and rejects new input while stopping", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const parent = contextFor(binding, { operationId: "parent" });
    const adjustment = contextFor(binding, { operationId: "adjustment" });
    await adapter.send(textPrompt("Start"), parent.context);
    await adapter.send({ ...textPrompt("Adjust"), disposition: "steer" }, adjustment.context);
    const query = runtime.queries[0]!;
    let confirm!: () => void;
    query.interruptHandler = () => new Promise((resolvePromise) => { confirm = () => resolvePromise({ still_queued: [] }); });
    const stopping = adapter.abort(parent.context);
    await expect(adapter.send({ ...textPrompt("Too late"), disposition: "steer" }, contextFor(binding, { operationId: "late" }).context))
      .rejects.toMatchObject({ publicError: { code: "NATIVE_STEER_NOT_ACTIVE" } });
    query.push({ ...resultMessage(binding.nativeSessionId!, { result: "", totalCostUsd: 0.1, terminalReason: "aborted_tools" }),
      user_message_uuid: query.receivedInputs[0]!.uuid, queued_turn_count: 0 });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(parent.events.some((event) => event.type === "done")).toBe(false);
    confirm();
    await stopping;
    await vi.waitFor(() => expect(adjustment.events).toEqual([{ type: "done", outcome: "aborted" }]));
    expect(parent.events.at(-1)).toEqual({ type: "done", outcome: "aborted" });
    expect(query.closeCalls).toBe(0);
    await adapter.dispose();
  });

  test("settles acknowledged steer as unknown when Stop leaves native queued work", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const parent = contextFor(binding, { operationId: "parent" });
    const adjustment = contextFor(binding, { operationId: "adjustment" });
    await adapter.send(textPrompt("Start"), parent.context);
    await adapter.send({ ...textPrompt("Adjust"), disposition: "steer" }, adjustment.context);
    const query = runtime.queries[0]!;
    query.interruptHandler = async () => ({ still_queued: [query.receivedInputs[1]!.uuid] });
    await expect(adapter.abort(parent.context)).rejects.toMatchObject({ publicError: { code: "TURN_ABORT_UNKNOWN", stateMayHaveChanged: true } });
    expect(adjustment.events).toEqual([
      expect.objectContaining({ type: "error", error: expect.objectContaining({ code: "TURN_ABORT_UNKNOWN" }) }),
      { type: "done", outcome: "failed" }
    ]);
    expect(query.closeCalls).toBe(1);
    await adapter.dispose();
  });

  test("does not publish a second terminal when steer cancellation races an awaited Result publication", async () => {
    const runtime = new FakeSdkRuntime({ autoReplayInputs: false });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const parent = contextFor(binding, { operationId: "parent" });
    let release!: () => void;
    let publishing = false;
    const publication = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    const parentContext = { ...parent.context, emit: async (event: EventPayload) => {
      parent.events.push(event);
      if (event.type === "status") { publishing = true; await publication; }
    } };
    await adapter.send(textPrompt("Start"), parentContext);
    const query = runtime.queries[0]!;
    const cancellation = new AbortController();
    const sending = adapter.send({ ...textPrompt("Adjust"), disposition: "steer" }, {
      ...contextFor(binding, { operationId: "adjustment" }).context, signal: cancellation.signal
    });
    const rejected = expect(sending).rejects.toMatchObject({ publicError: { code: "NATIVE_DISPATCH_UNKNOWN" } });
    await vi.waitFor(() => expect(query.receivedInputs).toHaveLength(2));
    query.push({ ...resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0.1 }),
      user_message_uuid: query.receivedInputs[0]!.uuid,
      user_message_uuids: query.receivedInputs.map((message) => message.uuid), fast_mode_state: "on"
    });
    await vi.waitFor(() => expect(publishing).toBe(true));
    cancellation.abort();
    await rejected;
    release();
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(parent.events.filter((event) => event.type === "done")).toEqual([{ type: "done", outcome: "failed" }]);
    expect(parent.events.some((event) => event.type === "message_complete" || event.type === "usage")).toBe(false);
    await adapter.dispose();
  });

  test("rejects foreign ACK identities and concurrent operations without admitting another input", async () => {
    const runtime = new FakeSdkRuntime({ autoReplayInputs: false });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const parent = contextFor(binding, { operationId: "parent" });
    const adjustment = contextFor(binding, { operationId: "adjustment" });
    await adapter.send(textPrompt("Start"), parent.context);
    const query = runtime.queries[0]!;
    const sending = adapter.send({ ...textPrompt("Adjust"), disposition: "steer" }, adjustment.context);
    const rejected = expect(sending).rejects.toMatchObject({ publicError: { code: "NATIVE_DISPATCH_UNKNOWN", stateMayHaveChanged: true } });
    await vi.waitFor(() => expect(query.receivedInputs).toHaveLength(2));
    await expect(adapter.send({ ...textPrompt("Concurrent"), disposition: "steer" }, contextFor(binding, { operationId: "concurrent" }).context))
      .rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    query.push({ ...query.receivedInputs[1]!, uuid: randomUUID(), isReplay: true, session_id: binding.nativeSessionId });
    await rejected;
    expect(query.receivedInputs).toHaveLength(2);
    await adapter.dispose();
  });

  test("advertises Fast from the native catalog and acknowledges the initial session selection", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const descriptor = await adapter.describe();
    expect(descriptor.capabilities.get("model.fast_mode")?.supported).toBe(true);
    expect(descriptor.models.map((model) => model.supportsFastMode)).toEqual([true, false]);
    const binding = await adapter.createSession(createInput({ modelId: "model-a-20260801", fastMode: true }), contextFor().context);
    expect(runtime.queries[0]!.params.options.settings).toEqual({ apiKeyHelper: "", disableClaudeAiConnectors: true, fastMode: true });
    await expect(adapter.inspectSession(binding, contextFor(binding).context)).resolves.toMatchObject({ fastMode: true });
    await adapter.dispose();
    const unavailable = new FakeSdkRuntime();
    unavailable.probeInitialization = { ...initialization(), models: [initialization().models[1]!] };
    const unavailableAdapter = adapterFor(unavailable);
    expect((await unavailableAdapter.describe()).capabilities.get("model.fast_mode")?.supported).toBe(false);
    await unavailableAdapter.dispose();
  });

  test("snapshots committed subtask defaults for each Query while retaining existing runtimes", async () => {
    const runtime = new FakeSdkRuntime();
    let model: string | undefined = "model-a";
    const resolveSubagentModel = vi.fn(() => model);
    const adapter = adapterFor(runtime, {
      resolveSubagentModel,
      environment: { CLAUDE_CODE_SUBAGENT_MODEL: "external-model", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" }
    });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const first = runtime.queries[0]!;
      expect((await adapter.describe()).capabilities.get("subagents.default_model")?.supported).toBe(true);
      expect(resolveSubagentModel.mock.calls).toEqual([["claude-code"]]);
      expect(first.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBe("model-a");
      expect(first.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"]).toBeUndefined();
      expect(first.params.options.agents).toBeUndefined();
      expect(first.params.options.model).toBeUndefined();

      model = "model-b";
      await adapter.send(textPrompt("Use the committed runtime"), contextFor(binding, { operationId: "original-default" }).context);
      expect(resolveSubagentModel).toHaveBeenCalledTimes(1);
      expect(first.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBe("model-a");
      await adapter.closeSession(binding, contextFor(binding).context);
      const resumedBinding = { ...binding, generation: 2 };
      await adapter.resumeSession(binding, contextFor(resumedBinding, { generation: 2 }).context);
      expect(runtime.queries[1]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBe("model-b");
      await adapter.closeSession(resumedBinding, contextFor(resumedBinding, { generation: 2 }).context);

      model = undefined;
      await adapter.createSession(createInput(), contextFor().context);
      expect(runtime.queries[2]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBeUndefined();
      expect(runtime.queries[2]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"]).toBeUndefined();
      expect(resolveSubagentModel).toHaveBeenCalledTimes(3);
    } finally {
      await adapter.dispose();
    }
  });

  test("uses an exact bundled CLI binding for the first configured subtask default", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.probeCliVersion = undefined;
    runtime.bundledCliVersion = "2.1.321";
    const adapter = adapterFor(runtime, { resolveSubagentModel: () => "model-a" });
    try {
      await adapter.createSession(createInput(), contextFor().context);
      expect(runtime.probeInputs).toEqual([]);
      expect(runtime.queries[0]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBe("model-a");
    } finally {
      await adapter.dispose();
    }
  });

  test("does not trust a bundled CLI binding for an executable override", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.probeCliVersion = undefined;
    runtime.bundledCliVersion = "2.1.321";
    const adapter = adapterFor(runtime, {
      pathToClaudeCodeExecutable: "D:\\custom\\claude.exe",
      resolveSubagentModel: () => "model-a"
    });
    try {
      await expect(adapter.createSession(createInput(), contextFor().context)).rejects.toMatchObject({
        publicError: { code: "SUBAGENT_MODEL_DEFAULT_UNAVAILABLE" }
      });
      expect(runtime.probeInputs).toHaveLength(1);
      expect(runtime.queries).toEqual([]);
    } finally {
      await adapter.dispose();
    }
  });

  test.each([undefined, "2.1.258", "2.1.260", "2.1.280", "2.1.293"])("rejects a configured subtask default without exact native precedence (%s)", async (version) => {
    const runtime = new FakeSdkRuntime();
    runtime.probeCliVersion = version;
    let selectedModel: string | undefined = "model-a";
    const adapter = adapterFor(runtime, { resolveSubagentModel: () => selectedModel });
    try {
      expect((await adapter.describe()).capabilities.get("subagents.default_model")).toMatchObject({
        supported: false, reason: "upstream_missing"
      });
      await expect(adapter.createSession(createInput(), contextFor().context)).rejects.toMatchObject({
        publicError: { code: "SUBAGENT_MODEL_DEFAULT_UNAVAILABLE", stateMayHaveChanged: false }
      });
      expect(runtime.queries).toEqual([]);
      selectedModel = undefined;
      await adapter.createSession(createInput(), contextFor().context);
      expect(runtime.queries).toHaveLength(1);
      expect(runtime.queries[0]!.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBeUndefined();
    } finally {
      await adapter.dispose();
    }
  });

  test.each(["", " padded", "line\nmodel", "x".repeat(513)])("rejects a malformed configured subtask identifier before creating a Query", async (model) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { resolveSubagentModel: () => model });
    await expect(adapter.createSession(createInput(), contextFor().context)).rejects.toMatchObject({
      publicError: { code: "SUBAGENT_MODEL_INVALID", stateMayHaveChanged: false }
    });
    expect(runtime.queries).toEqual([]);
    await adapter.dispose();
  });

  test("rejects a removed subtask model in the actual Query catalog before sending input", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.queryInitialization = { ...initialization(), models: [initialization().models[1]!] };
    const adapter = adapterFor(runtime, { resolveSubagentModel: () => "model-a" });
    await expect(adapter.createSession(createInput(), contextFor().context)).rejects.toMatchObject({
      publicError: { code: "SUBAGENT_MODEL_UNAVAILABLE", recovery: expect.stringContaining("explicitly retry") }
    });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    await adapter.dispose();
  });

  test("fails subtask default admission when the Query reports a different native version", async () => {
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { claude_code_version: "2.1.260" } });
    const adapter = adapterFor(runtime, { resolveSubagentModel: () => "model-a", admissionTimeoutMs: 50 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const turn = contextFor(binding, { operationId: "changed-native-priority" });
    await expect(adapter.send(textPrompt("Keep explicit models authoritative"), turn.context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_DISPATCH_UNKNOWN", stateMayHaveChanged: true }
    });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.receivedInputs).toHaveLength(1);
    expect(runtime.queries[0]!.params.options.abortController.signal.aborted).toBe(true);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    expect(runtime.queries[0]!.interruptCalls).toBe(0);
    expect(turn.events).toEqual([]);
    await adapter.dispose();
  });

  test("keeps subtask setting read failures bounded and outside native startup", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { resolveSubagentModel: () => { throw new Error("private-read-detail"); } });
    const outcome = await adapter.createSession(createInput(), contextFor().context).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ publicError: { code: "SUBAGENT_MODEL_DEFAULT_READ_FAILED", stateMayHaveChanged: false } });
    expect(JSON.stringify(outcome)).not.toContain("private-read-detail");
    expect(runtime.queries).toEqual([]);
    await adapter.dispose();
  });

  test("uses the attached Query catalog rather than a stale probe capability for Fast selection", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.queryInitialization = {
      ...initialization(), models: initialization().models.map((model) => ({ ...model, supportsFastMode: false }))
    };
    const adapter = adapterFor(runtime);
    expect((await adapter.describe()).capabilities.get("model.fast_mode")?.supported).toBe(true);
    await expect(adapter.createSession(createInput({ modelId: "model-a", fastMode: true }), contextFor().context))
      .rejects.toMatchObject({ publicError: { code: "FAST_MODE_UNAVAILABLE" } });
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    await adapter.dispose();
  });

  test.each([undefined, "model-b"])("rejects a new Fast selection without model authority (%s) before sending input", async (modelId) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    await expect(adapter.createSession(createInput({ modelId, fastMode: true }), contextFor().context))
      .rejects.toMatchObject({ publicError: { code: "FAST_MODE_UNAVAILABLE" } });
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    await adapter.dispose();
  });

  test("serializes Fast ACKs with dispatch and model changes, clearing Fast before an incompatible model", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput({ modelId: "model-a" }), contextFor().context);
    const context = contextFor(binding).context;
    const query = runtime.queries[0]!;
    expect(query.params.options.settings).toEqual({ apiKeyHelper: "", disableClaudeAiConnectors: true, fastMode: false });
    await expect(adapter.setFastMode(true, { ...context, signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ publicError: { code: "NATIVE_CONTROL_ABORTED", stateMayHaveChanged: false } });
    expect(query.settingCalls).toEqual([]);
    let acknowledge!: () => void;
    query.settingsHandler = () => new Promise<void>((resolve) => { acknowledge = resolve; });
    const enabling = adapter.setFastMode(true, context);
    await eventually(() => query.settingCalls.length === 1);
    await expect(adapter.inspectSession(binding, context)).resolves.toMatchObject({ fastMode: false });
    await expect(adapter.send(textPrompt("wait for the control"), contextFor(binding, { operationId: "pending-fast" }).context))
      .rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    await expect(adapter.setModel("claude-code", "model-b", context)).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    acknowledge();
    await enabling;
    await expect(adapter.inspectSession(binding, context)).resolves.toMatchObject({ fastMode: true });
    const changingModel = adapter.setModel("claude-code", "model-b", context);
    await eventually(() => query.settingCalls.length === 2);
    expect(query.settingCalls[1]).toEqual({ fastMode: false });
    expect(query.modelCalls).toEqual([]);
    acknowledge();
    await changingModel;
    await expect(adapter.inspectSession(binding, context)).resolves.toMatchObject({ modelId: "model-b", fastMode: false });
    await expect(adapter.setFastMode(true, context)).rejects.toMatchObject({ publicError: { code: "FAST_MODE_UNAVAILABLE" } });
    query.settingsHandler = async () => {};
    await adapter.setFastMode(false, context);
    await adapter.setModel("claude-code", "model-a", context);
    await adapter.setFastMode(true, context);
    await adapter.send(textPrompt("Fast is now selected"), contextFor(binding, { operationId: "fast-turn" }).context);
    await expect(adapter.setFastMode(false, context)).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    await adapter.dispose();
  });

  test("restores a saved Fast selection through acknowledged controls after resume", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput({ modelId: "model-a", fastMode: true }), contextFor().context);
    await adapter.closeSession(binding, contextFor(binding).context);
    const resumedBinding = { ...binding, generation: 2 };
    const context = contextFor(resumedBinding, { generation: 2 }).context;
    await adapter.resumeSession(binding, context);
    const resumedQuery = runtime.queries[1]!;
    expect(resumedQuery.params.options.settings).toEqual({ apiKeyHelper: "", disableClaudeAiConnectors: true });
    await adapter.setModel("claude-code", "model-a", context);
    await adapter.setFastMode(true, context);
    expect(resumedQuery.settingCalls).toEqual([{ fastMode: true }]);
    await expect(adapter.inspectSession(resumedBinding, context)).resolves.toMatchObject({ fastMode: true, modelId: "model-a" });
    await adapter.dispose();
  });

  test("keeps the last ACK and blocks dispatch when a Fast control fails without a receipt", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput({ modelId: "model-a" }), contextFor().context);
    const context = contextFor(binding).context;
    const query = runtime.queries[0]!;
    query.settingsHandler = async () => { throw new Error("provider-secret-must-not-escape"); };
    const result = await adapter.setFastMode(true, context).catch((error: unknown) => error);
    expect(result).toMatchObject({ publicError: { code: "NATIVE_CONTROL_UNKNOWN", stateMayHaveChanged: true } });
    expect(JSON.stringify(result)).not.toContain("provider-secret-must-not-escape");
    await expect(adapter.inspectSession(binding, context)).resolves.toMatchObject({ fastMode: false });
    await expect(adapter.send(textPrompt("uncertain"), contextFor(binding, { operationId: "uncertain-fast" }).context))
      .rejects.toMatchObject({ publicError: { code: "NATIVE_CONTROL_UNKNOWN" } });
    expect(query.receivedInputs).toEqual([]);
    await adapter.dispose();
  });

  test.each(["cancel", "timeout", "retire"] as const)("does not install a late Fast ACK after %s", async (boundary) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { initializationTimeoutMs: 50 });
    const binding = await adapter.createSession(createInput({ modelId: "model-a" }), contextFor().context);
    const cancellation = new AbortController();
    const context = { ...contextFor(binding).context, signal: cancellation.signal };
    const query = runtime.queries[0]!;
    let acknowledge!: () => void;
    query.settingsHandler = () => new Promise<void>((resolve) => { acknowledge = resolve; });
    const pending = adapter.setFastMode(true, context).catch((error: unknown) => error);
    await eventually(() => query.settingCalls.length === 1);
    if (boundary === "cancel") cancellation.abort();
    if (boundary === "retire") await adapter.closeSession(binding, contextFor(binding).context);
    expect(await pending).toMatchObject({ publicError: { code: "NATIVE_CONTROL_UNKNOWN", stateMayHaveChanged: true } });
    acknowledge();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (boundary === "retire") {
      const replacement = await adapter.createSession(createInput({ modelId: "model-a" }), contextFor(undefined, { generation: 2 }).context);
      await expect(adapter.inspectSession(replacement, contextFor(replacement, { generation: 2 }).context))
        .resolves.toMatchObject({ fastMode: false });
    } else {
      await expect(adapter.inspectSession(binding, contextFor(binding).context)).resolves.toMatchObject({ fastMode: false });
      await expect(adapter.setFastMode(false, contextFor(binding).context)).rejects.toMatchObject({ publicError: { code: "NATIVE_CONTROL_UNKNOWN" } });
    }
    await adapter.dispose();
  });

  test("projects native Fast cooldown and disabled reasons without overwriting the selected session mode", async () => {
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { fast_mode_state: "on" } });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput({ modelId: "model-a", fastMode: true }), contextFor().context);
    const active = contextFor(binding, { operationId: "fast-cooldown" });
    await adapter.send(textPrompt("Check the current state"), active.context);
    await eventually(() => active.events.some((event) => event.type === "status" && event.key === "claude-code.fast-mode"));
    const query = runtime.queries[0]!;
    query.push({ ...resultMessage(binding.nativeSessionId!, { result: "Completed", totalCostUsd: 0 }), fast_mode_state: "cooldown" });
    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(active.events.filter((event) => event.type === "status" && event.key === "claude-code.fast-mode")).toEqual([
      expect.objectContaining({ key: "claude-code.fast-mode", text: expect.stringContaining("individual requests may still use standard speed") }),
      expect.objectContaining({ key: "claude-code.fast-mode", text: expect.stringContaining("cooling down") })
    ]);
    await expect(adapter.inspectSession(binding, contextFor(binding).context)).resolves.toMatchObject({ fastMode: true });
    const next = contextFor(binding, { operationId: "fast-disabled" });
    await adapter.send(textPrompt("Retry later"), next.context);
    query.push({ ...resultMessage(binding.nativeSessionId!, { result: "Completed again", totalCostUsd: 0 }), fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" });
    await eventually(() => next.events.some((event) => event.type === "done"));
    expect(next.events).toContainEqual(expect.objectContaining({ type: "status", key: "claude-code.fast-mode", text: expect.stringContaining("requires extra usage") }));
    await expect(adapter.inspectSession(binding, contextFor(binding).context)).resolves.toMatchObject({ fastMode: true });
    await adapter.dispose();
  });

  test("preserves a cooldown observation from native initialization until the first owned turn", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.queryInitialization = { ...initialization(), fast_mode_state: "cooldown" };
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput({ modelId: "model-a", fastMode: true }), contextFor().context);
    const active = contextFor(binding, { operationId: "initial-fast-cooldown" });
    await adapter.send(textPrompt("Continue"), active.context);
    await eventually(() => active.events.some((event) => event.type === "status" && event.key === "claude-code.fast-mode"));
    expect(active.events).toContainEqual(expect.objectContaining({ type: "status", text: expect.stringContaining("cooling down") }));
    await expect(adapter.inspectSession(binding, contextFor(binding).context)).resolves.toMatchObject({ fastMode: true });
    await adapter.dispose();
  });

  test("does not replay a pre-control Fast observation when later native frames omit optional state", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.queryInitialization = { ...initialization(), fast_mode_state: "cooldown" };
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput({ modelId: "model-a", fastMode: true }), contextFor().context);
    await adapter.setFastMode(false, contextFor(binding).context);
    const active = contextFor(binding, { operationId: "no-stale-fast-cooldown" });
    await adapter.send(textPrompt("Continue at the selected setting"), active.context);
    runtime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "Completed", totalCostUsd: 0 }));
    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(active.events.filter((event) => event.type === "status" && event.key === "claude-code.fast-mode")).toEqual([]);
    await expect(adapter.inspectSession(binding, contextFor(binding).context)).resolves.toMatchObject({ fastMode: false });
    await adapter.dispose();
  });

  test("keeps local catalog scanning available without an installed executable", async () => {
    const configDirectory = await mkdtemp(join(tmpdir(), "joko-claude-offline-profile-"));
    const adapter = adapterFor(new FakeSdkRuntime({ probeInstalled: false }), {
      environment: { CLAUDE_CONFIG_DIR: configDirectory }
    });
    try {
      const descriptor = await adapter.describe();
      expect(descriptor.installationState).toBe("not_installed");
      expect(descriptor.capabilities.get("session.catalog")).toEqual({
        key: "session.catalog",
        supported: true
      });
      expect(descriptor.capabilities.get("turn.stream")).toMatchObject({
        supported: false,
        reason: "upstream_missing"
      });
      await expect(adapter.scanNativeSessionCatalog()).resolves.toEqual({ entries: [], rejectedCount: 0 });
    } finally {
      await adapter.dispose();
      await rm(configDirectory, { recursive: true, force: true });
    }
  });

  test("discovers and replaces account, model, and CLI state without opening a task Query", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.probeInitialization = {
      models: [initialization().models[0]!],
      account: { email: "developer@example.test" }
    };
    runtime.probeCliVersion = "2.1.322";
    const probeCwd = resolve(process.cwd(), "probe-workspace");
    const adapter = adapterFor(runtime, { probeCwd });

    const first = await adapter.describe();
    expect(first.authenticationState).toBe("authenticated");
    expect(first.models.map((model) => model.modelId)).toEqual(["model-a"]);
    expect(first.capabilities.get("model.effort")?.supported).toBe(true);
    expect(first.version).toContain("cli-2.1.322");
    expect(first.capabilities.get("turn.steer")?.supported).toBe(false);
    expect(runtime.queries).toEqual([]);
    expect(runtime.probeInputs).toEqual([expect.objectContaining({
      cwd: probeCwd,
      settings: { apiKeyHelper: "" },
      settingSources: ["user", "project", "local"],
      initializationTimeoutMs: 500
    })]);

    runtime.probeInitialization = {
      models: [{
        value: "model-c",
        displayName: "Model C",
        description: "Replacement model"
      }],
      account: {}
    };
    runtime.probeCliVersion = "2.1.241";
    const replacement = await adapter.describe();

    expect(replacement.authenticationState).toBe("signed_out");
    expect(replacement.models.map((model) => model.modelId)).toEqual(["model-c"]);
    expect(replacement.capabilities.get("model.effort")?.supported).toBe(false);
    expect(replacement.version).toContain("cli-2.1.241");
  });

  test("dispatches immutable images, bounded files, and a source-qualified Artifact through the native content contract", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "joko-claude-input-"));
    const workspaceTarget = { ...target, workspaceRoot: await realpath(workspace) };
    const attachmentPath = join(workspaceTarget.workspaceRoot, "attached.txt");
    const mentionedPath = join(workspaceTarget.workspaceRoot, "mentioned.txt");
    const directoryPath = join(workspaceTarget.workspaceRoot, "source files");
    await writeFile(attachmentPath, "attachment");
    await writeFile(mentionedPath, "workspace reference");
    await mkdir(directoryPath);
    const image = imageAttachment();
    const readBlob = vi.fn(async () => ({ data: image.data, mimeType: "image/png" }));
    const resolveFile = vi.fn(async () => attachmentPath);
    const artifactBlob = { id: "mentioned-artifact", sha256: createHash("sha256").update("attachment").digest("hex"), byteLength: 10, mimeType: "text/plain" };
    const artifactSourceSessionId = "artifact-source-session";
    const assertArtifactCurrent = vi.fn();
    const resolveArtifactMention = vi.fn(async () => ({ blob: artifactBlob, path: attachmentPath, assertCurrent: assertArtifactCurrent }));
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: workspaceTarget.workspaceRoot } });
    const adapter = adapterFor(runtime, { readBlob, resolveFile, resolveArtifactMention });
    try {
      const descriptor = await adapter.describe();
      expect(descriptor.capabilities.get("input.image")?.supported).toBe(true);
      expect(descriptor.capabilities.get("input.file")?.supported).toBe(true);
      expect(descriptor.capabilities.get("input.mention")).toMatchObject({ supported: true, options: ["workspace_file", "workspace_directory", "workspace_directory_queue_edit", "workspace_line_range", "artifact"] });
      const binding = await adapter.createSession(createInput({ target: workspaceTarget }), contextFor(undefined, { target: workspaceTarget }).context);
      const active = contextFor(binding, { target: workspaceTarget, operationId: "mixed-input" });
      await adapter.send({
        ...textPrompt("Describe the image and compare the files."),
        images: [{ blob: image.blob }],
        files: [{ blob: { id: "file-artifact", sha256: createHash("sha256").update("attachment").digest("hex"), byteLength: 10, mimeType: "text/plain", fileName: "attached.txt" } }],
        mentions: [
          { kind: "workspace_file", label: "mentioned", reference: "mentioned.txt" },
          { kind: "workspace_directory", label: "sources", reference: "source files" },
          { kind: "workspace_file", label: "selected lines", reference: "mentioned.txt", lineRange: { startLine: 1, endLine: 1 } },
          { kind: "artifact", label: "prior output", reference: artifactBlob.id, sourceSessionId: artifactSourceSessionId }
        ]
      }, active.context);
      expect(runtime.queries[0]!.receivedInputs[0]!.message.content).toEqual([
        { type: "image", source: { type: "base64", media_type: "image/png", data: image.data.toString("base64") } },
        { type: "text", text: [
          "Describe the image and compare the files.",
          `Attached file: ${JSON.stringify({ name: "attached.txt", path: attachmentPath })}`,
          `Workspace file reference: ${JSON.stringify({ name: "mentioned", path: mentionedPath })}`,
          `Workspace directory reference: ${JSON.stringify({ name: "sources", path: directoryPath })}`,
          `Workspace file reference: ${JSON.stringify({ name: "selected lines", path: mentionedPath, lineRange: { startLine: 1, endLine: 1 } })}`,
          `Artifact reference: ${JSON.stringify({ name: "prior output", path: attachmentPath })}`
        ].join("\n\n") }
      ]);
      expect(resolveFile).toHaveBeenCalledWith(expect.objectContaining({ fileName: "attached.txt" }), active.context);
      expect(readBlob).toHaveBeenCalledOnce();
      expect(resolveArtifactMention).toHaveBeenCalledWith(
        artifactBlob.id,
        artifactSourceSessionId,
        active.context,
        expect.any(AbortSignal)
      );
      expect(assertArtifactCurrent).toHaveBeenCalled();
    } finally {
      await adapter.dispose();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("advertises exact loaded text resources and injects only approved content into the selected native input", async () => {
    let current = true;
    const assertCurrent = vi.fn(() => {
      if (!current) throw new Error("Private managed-resource location changed.");
    });
    const seed = textResourceSeed({ assertCurrent });
    const resolveTextResources: NonNullable<ClaudeCodeAdapterOptions["resolveTextResources"]> = vi.fn(
      async (_context, signal) => {
        signal.throwIfAborted();
        return [seed];
      }
    );
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { resolveTextResources });
    try {
      const descriptor = await adapter.describe();
      expect(descriptor.capabilities.get("runtime.resources")).toMatchObject({
        supported: true,
        options: ["skill", "prompt"]
      });
      expect(descriptor.capabilities.get("input.mention")?.options).toContain("resource");

      const creation = contextFor();
      const binding = await adapter.createSession(createInput(), creation.context);
      expect(resolveTextResources).toHaveBeenCalledWith(creation.context, expect.any(AbortSignal));
      const active = contextFor(binding, { operationId: "resource-input" });
      await expect(adapter.getResources(active.context)).resolves.toEqual([{
        id: seed.id,
        kind: seed.kind,
        name: seed.name,
        source: "managed",
        state: "loaded",
        revision: seed.revision,
        resourceVersion: seed.resourceVersion,
        runtimeGeneration: active.context.generation,
        version: seed.version
      }]);
      await adapter.send({
        ...textPrompt("Use the selected instructions."),
        mentions: [resourceMention(seed, active.context.generation)]
      }, active.context);
      const nativeContent = runtime.queries[0]!.receivedInputs[0]!.message.content;
      expect(nativeContent).toContain("Use the selected instructions.");
      expect(nativeContent).toContain(seed.content);
      expect(nativeContent).toContain(JSON.stringify(seed.name));
      expect(nativeContent).not.toContain(seed.id);
      expect(nativeContent).not.toContain(seed.revision);
      expect(nativeContent).not.toContain("managed-resources");
      expect(assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(5);

      const nativeUser = runtime.queries[0]!.receivedInputs[0]!;
      expect(adapter.nativeUserEntryIdForOperation(active.context.operationId!)).toBe(nativeUser.uuid);
      const foreignUserId = randomUUID();
      runtime.messages.set(binding.nativeSessionId!, [
        {
          ...nativeUser,
          session_id: binding.nativeSessionId!,
          parent_agent_id: null
        },
        historyMessage("user", foreignUserId, binding.nativeSessionId!, {
          role: "user",
          content: "An ordinary foreign native prompt remains visible."
        })
      ]);
      const history = await adapter.getNativeHistoryProjection(active.context);
      expect(history.events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          nativeEntryId: nativeUser.uuid,
          payload: { type: "message_complete", role: "user", blocks: [] }
        }),
        expect.objectContaining({
          nativeEntryId: foreignUserId,
          payload: {
            type: "message_complete",
            role: "user",
            blocks: [{ kind: "text", text: "An ordinary foreign native prompt remains visible." }]
          }
        })
      ]));
      expect(JSON.stringify(history)).not.toContain(seed.content);

      current = false;
      await expect(adapter.getResources(active.context)).resolves.toEqual([]);
    } finally {
      await adapter.dispose();
    }
  });

  test.each([true, false])("publishes only the observed native compact command in the local runtime catalog: %s", async (available) => {
    const runtime = new FakeSdkRuntime();
    runtime.queryInitialization = { ...initialization(), plugins_applied: false, commands: [
      { name: "help", description: "Another native command", argumentHint: "" },
      ...(available ? [{ name: "compact", description: "Native compact", argumentHint: "" }] : [])
    ] };
    const adapter = adapterFor(runtime);
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      await expect(adapter.getCommands(contextFor(binding).context)).resolves.toEqual(available ? [{
        name: "compact", description: "Compact the conversation context.", source: "backend", inputMode: "text", loaded: true
      }] : []);
    } finally { await adapter.dispose(); }
  });

  test.each([true, false])("attests a built-in native Skill only with an exact launch plugin acknowledgement: %s", async (acknowledged) => {
    const source = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-builtin-")));
    const body = "---\nname: joko-plugin-creator\ndescription: Create plugins\n---\nFollow references/packaging.md.\n";
    await writeFile(join(source, "SKILL.md"), body);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    const runtime = new FakeSdkRuntime(); runtime.queryInitialization = { ...initialization(), plugins_applied: acknowledged };
    const adapter = adapterFor(runtime, { resolveNativeSkills: async () => [{ sourcePath: source, resource: {
      id: "shipped-creator", kind: "skill", name: "joko-plugin-creator", source: "builtin", state: "approved", revision, resourceVersion: 1n,
      trustedBuiltin: { id: "plugin_creator", revision } }, assertCurrent: () => undefined }], resolveTextResources: async () => [] });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context), active = contextFor(binding).context;
      const commands = await adapter.getCommands(active), resources = await adapter.getResources(active);
      if (acknowledged) {
        expect(commands[0]).toMatchObject({ resourceId: "shipped-creator", source: "skill", loaded: true, builtinSkill: { id: "plugin_creator", revision } });
        expect(resources[0]?.id).toBe("shipped-creator");
      } else { expect(commands).toEqual([]); expect(resources).toEqual([]); }
    } finally { await adapter.dispose(); await rm(source, { recursive: true, force: true }); }
  });

  test.each([true, false])("projects the exact approved custom Skill only after plugin acknowledgement: %s", async (acknowledged) => {
    const sourcePath = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-palette-skill-")));
    const body = "---\nname: repo-audit\ndescription: Inspect source files\n---\nReview only the requested files.\n";
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    let approved = true;
    const assertCurrent = () => { if (!approved) throw new Error("The original approved Skill is retired."); };
    const seed = textResourceSeed({ id: "approved-repo-audit", name: "repo-audit", content: body, revision, resourceVersion: 4n, assertCurrent });
    const runtime = new FakeSdkRuntime();
    runtime.queryInitialization = { ...initialization(), plugins_applied: acknowledged };
    const adapter = adapterFor(runtime, {
      resolveNativeSkills: async () => [{ sourcePath, resource: { id: seed.id, kind: "skill", name: seed.name, source: "managed",
        state: "approved", revision, resourceVersion: seed.resourceVersion }, assertCurrent }],
      resolveTextResources: async () => [seed, textResourceSeed({ id: "text-only-skill", name: "text-only" })]
    });
    try {
      await writeFile(join(sourcePath, "SKILL.md"), body);
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "choose-ordinary-claude-skill" }).context;
      await expect(adapter.getCommands(active)).resolves.toEqual(acknowledged ? [{
        name: "repo-audit", description: "", source: "skill", inputMode: "resource_mention", loaded: true, resourceId: seed.id
      }] : []);
      if (!acknowledged) return;
      const text = "/repo-audit review src";
      await adapter.send({ ...textPrompt(text), mentions: [resourceMention(seed, active.generation)],
        mentionRanges: [{ start: 0, end: "/repo-audit".length, mentionIndex: 0 }] }, active);
      const native = runtime.queries[0]!.receivedInputs[0]!.message.content;
      expect(native).toContain("review src");
      expect(native).toContain(body);
      expect(native).not.toContain(sourcePath);
      approved = false;
      await expect(adapter.getCommands(active)).rejects.toMatchObject({ publicError: { code: "SKILL_RUNTIME_AUTHORITY_INVALID" } });
    } finally { await adapter.dispose(); await rm(sourcePath, { recursive: true, force: true }); }
  });

  test("loads complete native skill plugins and retains their files until Query retirement is confirmed", async () => {
    const source = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-skill-")));
    const body = "---\nname: report\ndescription: Prepare reports\n---\n" + "Full original instructions.\n".repeat(20_000);
    await writeFile(join(source, "SKILL.md"), body);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    let current = true;
    const assertCurrent = () => { if (!current) throw new Error("private source retired"); };
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, {
      resolveNativeSkills: async () => [{ sourcePath: source, resource: { id: "native-report", kind: "skill", name: "Report", source: "managed", state: "approved", revision, resourceVersion: 3n }, assertCurrent }],
      resolveTextResources: async () => [textResourceSeed({ kind: "skill", content: body, revision, resourceVersion: 3n, assertCurrent })]
    });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const plugin = runtime.queries[0]!.params.options.plugins![0]!;
      expect(plugin.type).toBe("local");
      const path = join(plugin.path, "skills", "skill-0", "SKILL.md");
      expect(await readFile(path, "utf8")).toBe(body);
      expect(plugin.path).not.toBe(source);
      const active = contextFor(binding, { operationId: "native-report-input" });
      current = false;
      await expect(adapter.send(textPrompt("Use the report skill."), active.context)).rejects.toMatchObject({ publicError: { code: "SKILL_RUNTIME_AUTHORITY_INVALID" } });
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
      current = true;
      runtime.retirementFailure = true;
      await expect(adapter.closeSession(binding, active.context)).rejects.toThrow("retirement");
      expect(await readFile(path, "utf8")).toBe(body);
      runtime.retirementFailure = false;
      await adapter.closeSession(binding, active.context);
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(source, "SKILL.md"), "utf8")).toBe(body);
      expect(runtime.retiredQueries).toContain(runtime.queries[0]);
    } finally { runtime.retirementFailure = false; await adapter.dispose(); await rm(source, { recursive: true, force: true }); }
  });

  test.each([
    ["revision", { discoveredRevision: "sha256:replacement" }],
    ["entity version", { resourceVersion: "8" }],
    ["runtime generation", { runtimeGeneration: 2 }]
  ] as const)("rejects a resource mention with a stale %s before native admission", async (_label, replacement) => {
    const seed = textResourceSeed();
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { resolveTextResources: async () => [seed] });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: `stale-resource-${_label}` });
      await expect(adapter.send({
        ...textPrompt(""),
        mentions: [{ ...resourceMention(seed, active.context.generation), ...replacement }]
      }, active.context)).rejects.toMatchObject({
        publicError: { code: "RESOURCE_MENTION_STALE", stateMayHaveChanged: false }
      });
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    } finally {
      await adapter.dispose();
    }
  });

  test("withdraws a text resource whose authority expires before the native input gate consumes it", async () => {
    let current = true;
    const assertCurrent = vi.fn(() => {
      if (!current) throw new Error("The approved record was replaced.");
    });
    const seed = textResourceSeed({ assertCurrent });
    const runtime = new FakeSdkRuntime({ pauseAfterFirstInput: true });
    const adapter = adapterFor(runtime, { resolveTextResources: async () => [seed] });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const query = runtime.queries[0]!;
      const first = contextFor(binding, { operationId: "resource-gate-first" });
      await adapter.send(textPrompt("Start"), first.context);
      query.push(resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0 }));
      await eventually(() => first.events.some((event) => event.type === "done"));

      const sending = adapter.send({
        ...textPrompt(""),
        mentions: [resourceMention(seed, 1)]
      }, contextFor(binding, { operationId: "resource-gate-second" }).context);
      const rejected = expect(sending).rejects.toMatchObject({
        publicError: { code: "RESOURCE_MENTION_STALE", stateMayHaveChanged: false }
      });
      await vi.waitFor(() => expect(assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(4));
      current = false;
      query.resumeInputs();
      await rejected;
      expect(query.receivedInputs.map((input) => input.message.content)).toEqual(["Start"]);
    } finally {
      await adapter.dispose();
    }
  });

  test("keeps approved text resources out of isolated review runtimes", async () => {
    const resolveTextResources: NonNullable<ClaudeCodeAdapterOptions["resolveTextResources"]> = vi.fn(async () => [textResourceSeed()]);
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { resolveTextResources });
    try {
      await adapter.describe();
      const creation = contextFor(undefined, { runtimePolicy: "review_read_only" });
      const binding = await adapter.createSession(createInput({
        runtimePolicy: "review_read_only",
        permissionMode: "ask"
      }), creation.context);
      const review = contextFor(binding, { runtimePolicy: "review_read_only" }).context;
      await expect(adapter.getResources(review)).resolves.toEqual([]);
      expect(resolveTextResources).not.toHaveBeenCalled();
    } finally {
      await adapter.dispose();
    }
  });

  test("refuses mismatched or retired Artifact authority before native admission", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "joko-claude-artifact-"));
    const path = join(workspace, "report.txt");
    await writeFile(path, "report");
    const blob = { id: "report", sha256: createHash("sha256").update("report").digest("hex"), byteLength: 6, mimeType: "text/plain" };
    const sourceSessionId = "artifact-source-session";
    let mode: "mismatch" | "retired" | "valid" = "mismatch";
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { resolveArtifactMention: async () => ({
      blob: mode === "mismatch" ? { ...blob, id: "different" } : blob, path,
      assertCurrent: () => { if (mode === "retired") throw new Error("Private authority details"); }
    }) });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const prompt = { ...textPrompt(""), mentions: [{
        kind: "artifact" as const,
        label: "report",
        reference: blob.id,
        sourceSessionId
      }] };
      await expect(adapter.send(prompt, contextFor(binding, { operationId: "mismatch" }).context))
        .rejects.toMatchObject({ publicError: { code: "ARTIFACT_REFERENCE_INVALID", stateMayHaveChanged: false } });
      mode = "retired";
      await expect(adapter.send(prompt, contextFor(binding, { operationId: "retired" }).context))
        .rejects.toMatchObject({ publicError: {
          code: "ARTIFACT_UNAVAILABLE",
          message: "The referenced Artifact changed in its source task while input was prepared.",
          stateMayHaveChanged: false
        } });
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
      mode = "valid";
      await adapter.send(prompt, contextFor(binding, { operationId: "valid" }).context);
      expect(runtime.queries[0]!.receivedInputs[0]!.message.content).toContain("Artifact reference:");
    } finally { await adapter.dispose(); await rm(workspace, { recursive: true, force: true }); }
  });

  test.each(["managed admission", "unread prompt", "unread steer"] as const)("withdraws an Artifact that is deleted while waiting for %s", async (waiting) => {
    const workspace = await mkdtemp(join(tmpdir(), "joko-claude-artifact-authority-"));
    const path = join(workspace, "report.txt");
    await writeFile(path, "report");
    const blob = { id: "report", sha256: createHash("sha256").update("report").digest("hex"), byteLength: 6, mimeType: "text/plain" };
    const sourceSessionId = "artifact-source-session";
    let deleted = false;
    const assertArtifactCurrent = vi.fn();
    const resolveArtifactMention: NonNullable<ClaudeCodeAdapterOptions["resolveArtifactMention"]> = async (
      _id,
      _sourceSessionId,
      _context,
      signal
    ) => ({
      blob, path, assertCurrent: () => {
        signal.throwIfAborted();
        assertArtifactCurrent();
        if (deleted) throw new Error("The canonical record was deleted.");
      }
    });
    const managed = managedProviderFixture();
    let finishActivation: (() => void) | undefined;
    const release = vi.fn();
    const port: ManagedProviderRuntimePort = { ...managed.port, prepare: async (owner) => ({
      ...await managed.port.prepare(owner), activate: async () => {
        await new Promise<void>((resolvePromise) => { finishActivation = resolvePromise; });
        return { release };
      }
    }) };
    const runtime = new FakeSdkRuntime({ pauseAfterFirstInput: waiting !== "managed admission", initialFrameOverrides: {
      ...(waiting === "managed admission" ? { model: "configured-model" } : {})
    } });
    const adapter = adapterFor(runtime, { resolveArtifactMention, ...(waiting === "managed admission" ? { managedProviders: port } : {}) });
    try {
      const selection = waiting === "managed admission" ? { providerId: "configured-provider", modelId: "configured-model" } : {};
      const binding = await adapter.createSession(createInput(selection), contextFor().context);
      const query = runtime.queries[0]!;
      const parent = contextFor(binding, { operationId: "first" });
      if (waiting !== "managed admission") {
        await adapter.send(textPrompt("Start"), parent.context);
        if (waiting === "unread prompt") {
          query.push(resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0 }));
          await eventually(() => parent.events.some((event) => event.type === "done"));
        }
      }
      const context = { ...contextFor(binding, { operationId: "artifact-input" }).context,
        ...(waiting === "managed admission" ? { modelSelection: { providerId: "configured-provider", modelId: "configured-model" } } : {}) };
      const sending = adapter.send({ ...textPrompt(""), ...(waiting === "unread steer" ? { disposition: "steer" as const } : {}),
        mentions: [{ kind: "artifact", label: "report", reference: blob.id, sourceSessionId }] }, context);
      const rejected = expect(sending).rejects.toMatchObject({ publicError: { code: "ARTIFACT_UNAVAILABLE", stateMayHaveChanged: false } });
      if (waiting === "managed admission") await vi.waitFor(() => expect(finishActivation).toBeTypeOf("function"));
      else await vi.waitFor(() => expect(assertArtifactCurrent).toHaveBeenCalled());
      deleted = true;
      if (waiting === "managed admission") finishActivation!();
      else query.resumeInputs();
      await rejected;
      expect(query.receivedInputs.map((entry) => entry.message.content)).toEqual(waiting === "managed admission" ? [] : ["Start"]);
      if (waiting === "managed admission") expect(release).toHaveBeenCalledOnce();
      if (waiting === "unread steer") {
        expect(query.closeCalls).toBe(0);
        query.push(resultMessage(binding.nativeSessionId!, { result: "Done", totalCostUsd: 0 }));
        await eventually(() => parent.events.some((event) => event.type === "done"));
        deleted = false;
        await adapter.send({ ...textPrompt(""), mentions: [{
          kind: "artifact",
          label: "report",
          reference: blob.id,
          sourceSessionId
        }] },
          contextFor(binding, { operationId: "current-artifact" }).context);
        expect(query.receivedInputs).toHaveLength(2);
      }
    } finally { await adapter.dispose(); await rm(workspace, { recursive: true, force: true }); }
  });

  test("uses the bound Claude model catalog image correction before its original Query reads a blob", async () => {
    const runtime = new FakeSdkRuntime(), image = imageAttachment(), readBlob = vi.fn(async () => ({ data: image.data, mimeType: image.blob.mimeType }));
    const adapter = adapterFor(runtime, { readBlob });
    try {
      const binding = await adapter.createSession(createInput({ modelId: "model-a" }), contextFor().context);
      const active = contextFor(binding, { operationId: "catalog-image" }).context;
      const input = { ...textPrompt("Check the original image"), images: [{ blob: image.blob }] };
      const disabled = vi.fn(() => false);
      await expect(adapter.send(input, { ...active, resolveModelImageInputOverride: disabled }))
        .rejects.toMatchObject({ publicError: { code: "MODEL_IMAGE_INPUT_DISABLED", stateMayHaveChanged: false } });
      expect(disabled).toHaveBeenCalledWith({ providerId: "claude-code", modelId: "model-a" });
      expect(readBlob).not.toHaveBeenCalled(); expect(runtime.queries[0]!.receivedInputs).toEqual([]);
      await adapter.send(input, { ...active, resolveModelImageInputOverride: () => true });
      expect(runtime.queries[0]!.receivedInputs[0]!.message.content).toContainEqual({ type: "image", source: {
        type: "base64", media_type: image.blob.mimeType, data: image.data.toString("base64") } });
    } finally { await adapter.dispose(); }
  });

  test.each([
    ["missing reader", {}, "IMAGE_RESOLVER_MISSING"],
    ["unavailable artifact", { readBlob: async () => { throw new Error("private storage location"); } }, "IMAGE_UNAVAILABLE"],
    ["changed bytes", { readBlob: async () => ({ data: Buffer.from("changed") }) }, "IMAGE_INTEGRITY_FAILED"],
    ["changed media type", { readBlob: async () => ({ data: imageAttachment().data, mimeType: "image/jpeg" }) }, "IMAGE_TYPE_UNSUPPORTED"]
  ] as const)("rejects image %s before native admission and keeps the task reusable", async (_label, resolvers, code) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, resolvers);
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "invalid-image" });
      await expect(adapter.send({ ...textPrompt(""), images: [{ blob: imageAttachment().blob }] }, active.context))
        .rejects.toMatchObject({ publicError: { code, stateMayHaveChanged: false } });
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
      await adapter.send(textPrompt("continue"), contextFor(binding, { operationId: "valid-text" }).context);
      expect(runtime.queries[0]!.receivedInputs[0]!.message.content).toBe("continue");
    } finally {
      await adapter.dispose();
    }
  });

  test("bounds image admission and rejects workspace escape before resolving native input", async () => {
    const runtime = new FakeSdkRuntime();
    const readBlob = vi.fn(async () => ({ data: imageAttachment().data }));
    const adapter = adapterFor(runtime, { readBlob });
    try {
      const descriptor = await adapter.describe();
      expect(descriptor.capabilities.get("input.file")?.supported).toBe(false);
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "bounded-input" });
      await expect(adapter.send({
        ...textPrompt(""), images: [{ blob: { ...imageAttachment().blob, byteLength: 5 * 1024 * 1024 + 1 } }]
      }, active.context)).rejects.toMatchObject({ publicError: { code: "IMAGE_TOO_LARGE" } });
      expect(readBlob).not.toHaveBeenCalled();
      await expect(adapter.send({
        ...textPrompt(""), mentions: [{ kind: "workspace_file", label: "outside", reference: "../outside.txt" }]
      }, active.context)).rejects.toMatchObject({ publicError: { code: "WORKSPACE_PATH_DENIED" } });
      await expect(adapter.send({
        ...textPrompt(""), mentions: [{
          kind: "resource",
          label: "unknown",
          reference: "resource://unknown",
          discoveredRevision: "sha256:unknown",
          resourceVersion: "1",
          runtimeGeneration: 1
        }]
      }, active.context)).rejects.toMatchObject({ publicError: { code: "MENTION_KIND_UNSUPPORTED" } });
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    } finally {
      await adapter.dispose();
    }
  });

  test("fences a late image preparation result after the native Session is closed", async () => {
    const runtime = new FakeSdkRuntime();
    let resolveImage!: (value: { readonly data: Uint8Array }) => void;
    const readBlob = vi.fn(() => new Promise<{ readonly data: Uint8Array }>((resolvePromise) => { resolveImage = resolvePromise; }));
    const adapter = adapterFor(runtime, { readBlob });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const sending = adapter.send({ ...textPrompt(""), images: [{ blob: imageAttachment().blob }] }, contextFor(binding, { operationId: "late-image" }).context);
    const rejected = expect(sending).rejects.toMatchObject({ publicError: { code: "BACKEND_GENERATION_MISMATCH" } });
    await eventually(() => readBlob.mock.calls.length === 1);
    await adapter.closeSession(binding, contextFor(binding).context);
    resolveImage({ data: imageAttachment().data });
    await rejected;
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    await adapter.dispose();
  });

  test("cancels input preparation before native admission and ignores a late attachment result", async () => {
    const runtime = new FakeSdkRuntime();
    let resolveImage!: (value: { readonly data: Uint8Array }) => void;
    const readBlob = vi.fn(() => new Promise<{ readonly data: Uint8Array }>((resolvePromise) => { resolveImage = resolvePromise; }));
    const adapter = adapterFor(runtime, { readBlob });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const sending = adapter.send({ ...textPrompt(""), images: [{ blob: imageAttachment().blob }] }, contextFor(binding, { operationId: "cancel-preparation" }).context);
      const rejected = expect(sending).rejects.toMatchObject({
        publicError: { code: "INPUT_PREPARATION_ABORTED", stateMayHaveChanged: false }
      });
      await eventually(() => readBlob.mock.calls.length === 1);
      await expect(adapter.inspectSession(binding, contextFor(binding).context)).resolves.toMatchObject({
        streaming: false, pendingMessages: 1
      });
      await expect(adapter.send(textPrompt("concurrent"), contextFor(binding, { operationId: "concurrent-input" }).context))
        .rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
      await expect(adapter.setModel("claude-code", "model-b", contextFor(binding).context))
        .rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
      await adapter.abort(contextFor(binding).context);
      await rejected;
      await expect(adapter.inspectSession(binding, contextFor(binding).context)).resolves.toMatchObject({
        streaming: false, pendingMessages: 0
      });
      resolveImage({ data: imageAttachment().data });
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
      expect(runtime.queries[0]!.interruptCalls).toBe(0);
      await adapter.send(textPrompt("continue"), contextFor(binding, { operationId: "after-cancel" }).context);
      expect(runtime.queries[0]!.receivedInputs.map((input) => input.message.content)).toEqual(["continue"]);
    } finally {
      await adapter.dispose();
    }
  });

  test("rejects altered file attachments and parent-directory links that escape the workspace", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "joko-claude-files-"));
    const originalWorkspace = `${workspace}-original`;
    const outside = await mkdtemp(join(tmpdir(), "joko-claude-outside-"));
    const workspaceTarget = { ...target, workspaceRoot: await realpath(workspace) };
    const file = join(workspaceTarget.workspaceRoot, "attachment.txt");
    await writeFile(file, "modified");
    await writeFile(join(outside, "outside.txt"), "outside");
    await symlink(outside, join(workspace, "linked-directory"), "junction");
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: workspaceTarget.workspaceRoot } });
    const adapter = adapterFor(runtime, { resolveFile: async () => file });
    try {
      const binding = await adapter.createSession(createInput({ target: workspaceTarget }), contextFor(undefined, { target: workspaceTarget }).context);
      const active = contextFor(binding, { target: workspaceTarget, operationId: "invalid-file" });
      await expect(adapter.send({
        ...textPrompt("Inspect"),
        files: [{ blob: { id: "file-artifact", sha256: createHash("sha256").update("original").digest("hex"), byteLength: 8, mimeType: "text/plain" } }]
      }, active.context)).rejects.toMatchObject({ publicError: { code: "FILE_INTEGRITY_FAILED" } });
      await expect(adapter.send({
        ...textPrompt("Inspect"),
        mentions: [{ kind: "workspace_file", label: "outside", reference: "linked-directory/outside.txt" }]
      }, active.context)).rejects.toMatchObject({ publicError: { code: "WORKSPACE_PATH_DENIED" } });
      for (const mention of [
        { kind: "workspace_directory", label: "linked", reference: "linked-directory" },
        { kind: "workspace_directory", label: "file", reference: "attachment.txt" },
        { kind: "workspace_file", label: "directory", reference: "." }
      ] as const) {
        await expect(adapter.send({ ...textPrompt("Inspect"), mentions: [mention] }, active.context))
          .rejects.toMatchObject({ publicError: { code: "FILE_UNSAFE" } });
      }
      for (const lineRange of [
        { startLine: 0, endLine: 1 },
        { startLine: 2, endLine: 1 },
        { startLine: 1, endLine: 1.5 },
        { startLine: 1, endLine: 0x1_0000_0000 }
      ]) {
        await expect(adapter.send({
          ...textPrompt("Inspect"),
          mentions: [{ kind: "workspace_file", label: "lines", reference: "attachment.txt", lineRange }]
        }, active.context)).rejects.toMatchObject({ publicError: { code: "WORKSPACE_LINE_RANGE_INVALID" } });
      }
      await rename(workspace, originalWorkspace);
      await symlink(outside, workspace, "junction");
      await expect(adapter.send({
        ...textPrompt("Inspect"),
        mentions: [{ kind: "workspace_file", label: "outside", reference: "outside.txt" }]
      }, active.context)).rejects.toMatchObject({ publicError: { code: "WORKSPACE_PATH_DENIED" } });
      expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    } finally {
      await adapter.dispose();
      await rm(workspace, { recursive: true, force: true });
      await rm(originalWorkspace, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("derives authentication only from explicit account or credential evidence", async () => {
    const cases = [
      { account: { subscriptionType: "pro" }, apiKeySource: "none", expected: "authenticated" },
      { account: { tokenSource: "oauth" }, apiKeySource: "none", expected: "authenticated" },
      { account: { apiKeySource: "environment" }, apiKeySource: "none", expected: "authenticated" },
      { account: {}, apiKeySource: "environment", expected: "authenticated" },
      { account: { apiProvider: "external" }, apiKeySource: "none", expected: "not_required" },
      { account: { tokenSource: "unknown", apiKeySource: "none" }, apiKeySource: "", expected: "signed_out" }
    ] as const;

    for (const item of cases) {
      const runtime = new FakeSdkRuntime();
      runtime.probeInitialization = { ...initialization(), account: item.account };
      runtime.probeApiKeySource = item.apiKeySource;
      const descriptor = await adapterFor(runtime).describe();
      expect(descriptor.authenticationState).toBe(item.expected);
    }
  });

  test("composes only Adapter-safe Host capabilities without Backend branching", async () => {
    const adapter = adapterFor(new FakeSdkRuntime(), {
      hostCapabilities: ["workspace.files"]
    });

    const descriptor = await adapter.describe();

    expect(descriptor.capabilities.get("workspace.files")?.supported).toBe(true);
    expect(descriptor.capabilities.get("session.export")?.supported).toBe(false);
    expect(descriptor.capabilities.get("session.ai_rename")?.supported).toBe(false);
    expect(descriptor.capabilities.get("tool.browser")?.supported).toBe(false);
    expect(descriptor.capabilities.get("tool.computer")?.supported).toBe(false);
    expect(descriptor.capabilities.get("tool.android")?.supported).toBe(false);
    expect(descriptor.capabilities.get("workspace.extra_dirs")?.supported).toBe(true);
    expect(() => adapterFor(new FakeSdkRuntime(), {
      hostCapabilities: ["session.export" as never]
    })).toThrow("Claude Code Host-composed capability is invalid");
  });

  test("advertises native auto-memory and snapshots its effective value for each standard Query", async () => {
    let enabled = true;
    const resolveNativeMemoryEnabled = vi.fn(() => enabled);
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { resolveNativeMemoryEnabled });

    expect((await adapter.describe()).capabilities.get("memory.native")).toEqual({
      key: "memory.native",
      supported: true,
      options: ["reset_local"]
    });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    expect(runtime.queries[0]!.params.options.settings).toMatchObject({
      autoMemoryEnabled: true,
      autoDreamEnabled: true
    });

    enabled = false;
    expect(runtime.queries[0]!.params.options.settings).toMatchObject({
      autoMemoryEnabled: true,
      autoDreamEnabled: true
    });
    await adapter.closeSession(binding, contextFor(binding).context);
    const resumedBinding = { ...binding, generation: 2 };
    await adapter.resumeSession(binding, contextFor(resumedBinding, { generation: 2 }).context);
    expect(runtime.queries[1]!.params.options.settings).toMatchObject({
      autoMemoryEnabled: false,
      autoDreamEnabled: false
    });
    expect(resolveNativeMemoryEnabled).toHaveBeenCalledTimes(2);
    await adapter.dispose();
  });

  test("disables native auto-memory and dream for a private-memory-restricted Session", async () => {
    const resolveNativeMemoryEnabled = vi.fn(() => true);
    const runtime = new FakeSdkRuntime(), adapter = adapterFor(runtime, { resolveNativeMemoryEnabled });
    const guest = { ...contextFor().context, privateMemoryDisabled: true as const };
    try {
      const binding = await adapter.createSession(createInput(), guest);
      expect(runtime.queries[0]!.params.options.settings).toMatchObject({ autoMemoryEnabled: false, autoDreamEnabled: false });
      await adapter.closeSession(binding, { ...guest, binding });
      await adapter.resumeSession(binding, { ...guest, generation: 2, binding: { ...binding, generation: 2 } });
      expect(runtime.queries[1]!.params.options.settings).toMatchObject({ autoMemoryEnabled: false, autoDreamEnabled: false });
      await adapter.createSession(createInput(), { ...contextFor().context, sessionId: "owner-private-memory-session" });
      expect(runtime.queries[2]!.params.options.settings).toMatchObject({ autoMemoryEnabled: true, autoDreamEnabled: true });
      expect(resolveNativeMemoryEnabled).toHaveBeenCalledOnce();
    } finally { await adapter.dispose(); }
  });

  test("reports and resets only regular native memory beneath the exact local profile", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-claude-native-memory-"));
    const configDirectory = join(root, "profile");
    const firstMemory = join(configDirectory, "projects", "first", "memory");
    const secondMemory = join(configDirectory, "projects", "second", "memory");
    const remoteResolve = vi.fn();
    const adapter = adapterFor(new FakeSdkRuntime(), {
      environment: { CLAUDE_CONFIG_DIR: configDirectory },
      resolveNativeMemoryEnabled: () => true,
      remoteRuntimes: { resolve: remoteResolve, close: async () => undefined }
    });
    try {
      await Promise.all([
        mkdir(join(firstMemory, "nested"), { recursive: true }),
        mkdir(secondMemory, { recursive: true })
      ]);
      await Promise.all([
        writeFile(join(firstMemory, "MEMORY.md"), "first"),
        writeFile(join(firstMemory, "notes.md"), "second"),
        writeFile(join(firstMemory, "ignored.txt"), "ignored"),
        writeFile(join(firstMemory, "nested", "ignored.md"), "nested"),
        writeFile(join(secondMemory, "topic.md"), "third"),
        writeFile(join(configDirectory, "projects", "first", "session.jsonl"), "history"),
        writeFile(join(configDirectory, "settings.json"), "settings")
      ]);

      expect((await adapter.describe()).capabilities.get("memory.native")).toEqual({
        key: "memory.native",
        supported: true,
        options: ["reset_local"]
      });
      await expect(adapter.readNativeMemoryStatus()).resolves.toEqual({
        entryCount: 3,
        sizeBytes: 16
      });
      await expect(adapter.resetNativeMemory()).resolves.toEqual({
        removedEntries: 3,
        removedTargets: 2
      });
      await expect(adapter.readNativeMemoryStatus()).resolves.toEqual({ entryCount: 0, sizeBytes: 0 });
      await expect(readFile(join(configDirectory, "projects", "first", "session.jsonl"), "utf8"))
        .resolves.toBe("history");
      await expect(readFile(join(configDirectory, "settings.json"), "utf8")).resolves.toBe("settings");
      expect(remoteResolve).not.toHaveBeenCalled();
    } finally {
      await adapter.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("treats a missing local profile as known empty memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-claude-native-memory-missing-"));
    const adapter = adapterFor(new FakeSdkRuntime(), {
      environment: { CLAUDE_CONFIG_DIR: join(root, "not-created") },
      resolveNativeMemoryEnabled: () => true
    });
    try {
      await expect(adapter.readNativeMemoryStatus()).resolves.toEqual({ entryCount: 0, sizeBytes: 0 });
      await expect(adapter.resetNativeMemory()).resolves.toEqual({ removedEntries: 0, removedTargets: 0 });
    } finally {
      await adapter.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects an aliased native memory directory without following or deleting it", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-claude-native-memory-alias-"));
    const outside = await mkdtemp(join(tmpdir(), "joko-claude-native-memory-outside-"));
    const configDirectory = join(root, "profile");
    const projectDirectory = join(configDirectory, "projects", "project");
    const adapter = adapterFor(new FakeSdkRuntime(), {
      environment: { CLAUDE_CONFIG_DIR: configDirectory },
      resolveNativeMemoryEnabled: () => true
    });
    try {
      await mkdir(projectDirectory, { recursive: true });
      await writeFile(join(outside, "MEMORY.md"), "must remain");
      await symlink(outside, join(projectDirectory, "memory"), "junction");

      await expect(adapter.readNativeMemoryStatus()).rejects.toMatchObject({
        publicError: { code: "CLAUDE_NATIVE_MEMORY_PATH_UNSAFE", stateMayHaveChanged: false }
      });
      await expect(adapter.resetNativeMemory()).rejects.toMatchObject({
        publicError: { code: "CLAUDE_NATIVE_MEMORY_PATH_UNSAFE", stateMayHaveChanged: false }
      });
      await expect(readFile(join(outside, "MEMORY.md"), "utf8")).resolves.toBe("must remain");
    } finally {
      await adapter.dispose();
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("rejects an aliased native memory project without following or deleting it", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-claude-native-project-alias-"));
    const outside = await mkdtemp(join(tmpdir(), "joko-claude-native-project-outside-"));
    const configDirectory = join(root, "profile");
    const adapter = adapterFor(new FakeSdkRuntime(), {
      environment: { CLAUDE_CONFIG_DIR: configDirectory },
      resolveNativeMemoryEnabled: () => true
    });
    try {
      await mkdir(join(configDirectory, "projects"), { recursive: true });
      await mkdir(join(outside, "memory"), { recursive: true });
      await writeFile(join(outside, "memory", "MEMORY.md"), "must remain");
      await symlink(outside, join(configDirectory, "projects", "project"), "junction");

      await expect(adapter.readNativeMemoryStatus()).rejects.toMatchObject({
        publicError: { code: "CLAUDE_NATIVE_MEMORY_PATH_UNSAFE", stateMayHaveChanged: false }
      });
      await expect(adapter.resetNativeMemory()).rejects.toMatchObject({
        publicError: { code: "CLAUDE_NATIVE_MEMORY_PATH_UNSAFE", stateMayHaveChanged: false }
      });
      await expect(readFile(join(outside, "memory", "MEMORY.md"), "utf8")).resolves.toBe("must remain");
    } finally {
      await adapter.dispose();
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test.each([
    {
      name: "a resolver failure",
      resolveNativeMemoryEnabled: () => { throw new Error("private-setting-failure"); },
      code: "NATIVE_MEMORY_SETTING_READ_FAILED"
    },
    {
      name: "an invalid resolver value",
      resolveNativeMemoryEnabled: () => "enabled" as never,
      code: "NATIVE_MEMORY_SETTING_INVALID"
    }
  ])("rejects $name before starting a native Query", async ({ resolveNativeMemoryEnabled, code }) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { resolveNativeMemoryEnabled });

    await expect(adapter.createSession(createInput(), contextFor().context)).rejects.toMatchObject({
      publicError: { code, stateMayHaveChanged: false }
    });
    expect(runtime.queries).toEqual([]);
    await adapter.dispose();
  });

  test.each(["task", "external_read"])("admits only original on-demand Claude tools and requests confirmation once (%s)", async purpose => {
    const server = "joko_" + createHash("sha256").update("project-snapshot").digest("hex").slice(0, 24);
    const tools = ["joko_project_query", "joko_request_worktree"].map(name => "mcp__" + server + "__" + name);
    const sdk = new FakeSdkRuntime({ initialFrameOverrides: { tools, mcp_servers: [{ name: server }] } });
    const mcpOpen = vi.fn((): never => { throw new Error("Unrelated MCP connection"); });
    const adapter = adapterFor(sdk, { mcpBridge: { open: mcpOpen } });
    const runtimePolicy = "review_read_only" as const, commit = "b".repeat(40);
    const launch = { ...contextFor(undefined, { runtimePolicy }).context, projectSnapshot: { commit } };
    const binding = await adapter.createSession(createInput({ runtimePolicy }), launch);
    const query = sdk.queries[0]!, options = query.params.options, id = binding.nativeSessionId!;
    expect(options).toMatchObject({
      tools: [], persistSession: true, settingSources: [], strictMcpConfig: true, agents: {}, skills: [],
      settings: { allowedMcpServers: [{ serverName: server }], autoMemoryEnabled: false },
      systemPrompt: { append: expect.stringContaining(commit) },
      mcpTools: [{ name: "joko_project_query", requiresNativeRoot: true }, { name: "joko_request_worktree",
        requiresNativeRoot: true, description: expect.stringContaining("user confirmation"),
        inputSchema: { properties: { purpose: { enum: ["task", "external_read"] } }, additionalProperties: false, required: [] }
      }]
    });
    expect(options.disallowedTools).toEqual(expect.arrayContaining(["Read", "Glob", "Grep", "Bash", "Write", "Agent"]));
    expect(options.disallowedTools).not.toContain("mcp__*");
    const turn = contextFor(binding, { runtimePolicy, operationId: "read-pin" });
    const invoke = vi.fn(async () => "pinned result");
    const active = { ...turn.context, projectSnapshot: { commit, invoke } };
    await adapter.send(textPrompt("inspect"), active);
    expect(mcpOpen).not.toHaveBeenCalled();
    const [read, checkout] = options.mcpTools!;
    await expect(options.canUseTool("Read", { file_path: process.cwd() }, permissionOptions("read", "plain")))
      .resolves.toMatchObject({ behavior: "deny" });
    await expect(options.canUseTool(tools[0]!, {}, permissionOptions("use", "managed"))).resolves.toMatchObject({ behavior: "allow" });
    const args = { operation: "snapshot_list", arguments_json: "{}" };
    const call = (toolUseId: string) => ({ toolUseId, signal: new AbortController().signal });
    const input = purpose === "task" ? {} : { purpose };
    const early = read!.call(args, call("list"));
    query.push(assistantMessage(id, randomUUID(), [
      { type: "tool_use", id: "list", name: tools[0], input: args },
      { type: "tool_use", id: "work", name: tools[1], input },
      { type: "tool_use", id: "again", name: tools[1], input }
    ]));
    await expect(early).resolves.toMatchObject({ isError: false, content: [{ text: "pinned result" }] });
    await expect(read!.call(args, call("list"))).rejects.toThrow("original native root call");
    await expect(checkout!.call({ purpose: "other" }, call("work"))).rejects.toThrow("original native root call");
    await expect(checkout!.call(input, call("work"))).resolves.toMatchObject({ isError: false });
    expect(invoke).toHaveBeenLastCalledWith({ kind: "checkout", callId: "work", confirmation: purpose }, expect.any(AbortSignal));
    await expect(checkout!.call(input, call("again"))).resolves.toMatchObject({ isError: true });
    query.push(resultMessage(id, { result: "", totalCostUsd: 0 }));
    await eventually(() => turn.events.some(event => event.type === "done"));
    await expect(checkout!.call(input, call("late"))).rejects.toThrow("active root tool owner");
    expect(invoke).toHaveBeenCalledTimes(2);
    await adapter.closeSession(binding, active);
    await adapter.resumeSession(binding, { ...launch, binding });
    expect(sdk.queries[1]!.params.options).toMatchObject({ resume: id, tools: [], persistSession: true });
    await adapter.closeSession(binding, { ...launch, binding });
    await adapter.resumeSession(binding, contextFor(binding).context);
    expect(sdk.queries[2]!.params.options).toMatchObject({ resume: id, tools: { preset: "claude_code" } });
    expect(sdk.queries[2]!.params.options.mcpTools).toBeUndefined();
    await adapter.dispose();
  });

  test("runs isolated review only through the immutable native safe profile", async () => {
    const runtime = new FakeSdkRuntime();
    const resolveSubagentModel = vi.fn(() => "model-b");
    const resolveNativeMemoryEnabled = vi.fn(() => { throw new Error("Review must not read mutable Memory settings."); });
    const mcpOpen = vi.fn((): never => { throw new Error("Review must not open a product Tool grant."); });
    const adapter = adapterFor(runtime, { resolveSubagentModel, resolveNativeMemoryEnabled, mcpBridge: { open: mcpOpen } });
    const descriptor = await adapter.describe();
    expect(descriptor.capabilities.get("review.isolated")).toEqual({
      key: "review.isolated",
      supported: true
    });

    const creation = contextFor(undefined, { runtimePolicy: "review_read_only" });
    const invalidReviewInputs: CreateNativeSessionInput[] = [createInput({
      runtimePolicy: "review_read_only",
      fastMode: true
    }), createInput({
      runtimePolicy: "review_read_only",
      nativeStart: { kind: "new", parentNativeReference: "claude-code:session:source" }
    }), createInput({
      runtimePolicy: "review_read_only",
      nativeStart: { kind: "attach", nativeReference: "claude-code:session:source" }
    }), createInput({
      runtimePolicy: "review_read_only",
      permissionMode: "auto"
    }), createInput({
      runtimePolicy: "review_read_only",
      appendSystemPrompt: "mutable reviewer instructions"
    })];
    for (const input of invalidReviewInputs) {
      await expect(adapter.createSession(input, creation.context)).rejects.toMatchObject({
        publicError: { code: "CLAUDE_CODE_REVIEW_PROFILE_INVALID" }
      });
    }
    await expect(adapter.createSession(createInput({ runtimePolicy: "review_read_only" }), contextFor().context))
      .rejects.toMatchObject({ publicError: { code: "CLAUDE_CODE_REVIEW_PROFILE_INVALID" } });

    const binding = await adapter.createSession(createInput({
      runtimePolicy: "review_read_only",
      permissionMode: "ask",
      nativeStart: { kind: "new" },
      modelId: "model-a",
      effort: "high"
    }), creation.context);
    const query = runtime.queries[0]!;
    expect(resolveSubagentModel).not.toHaveBeenCalled();
    expect(resolveNativeMemoryEnabled).not.toHaveBeenCalled();
    expect(query.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL"]).toBeUndefined();
    expect(query.params.options.env["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"]).toBeUndefined();
    expect(query.params.options).toMatchObject({
      additionalDirectories: [],
      agents: {},
      allowDangerouslySkipPermissions: false,
      disallowedTools: expect.arrayContaining(["Bash", "Write", "Edit", "Task", "mcp__*"]),
      extraArgs: {
        "safe-mode": null,
        "disable-slash-commands": null,
        "no-chrome": null
      },
      mcpServers: {},
      permissionMode: "default",
      persistSession: false,
      settingSources: [],
      settings: {
        allowedMcpServers: [],
        autoDreamEnabled: false,
        autoMemoryEnabled: false,
        disableAgentView: true,
        disableAllHooks: true,
        disableArtifact: true,
        disableBundledSkills: true,
        disableClaudeAiConnectors: true,
        disableRemoteControl: true,
        disableWorkflows: true,
        fastMode: false,
        includeGitInstructions: false,
        permissions: {
          additionalDirectories: [],
          defaultMode: "default",
          deny: expect.arrayContaining(["Read(**/.env)", "Read(**/.git/**)", "Read(**/node_modules/**)"]),
          disableBypassPermissionsMode: "disable"
        }
      },
      skills: [],
      strictMcpConfig: true,
      tools: ["Read", "Glob", "Grep"]
    });
    expect(query.params.options.forwardSubagentText).toBeUndefined();

    await expect(adapter.resumeSession(binding, contextFor(binding, {
      runtimePolicy: "review_read_only"
    }).context)).rejects.toMatchObject({
      publicError: { code: "CLAUDE_CODE_REVIEW_PROFILE_INVALID" }
    });
    const reviewTurn = contextFor(binding, {
      operationId: "isolated-review",
      runtimePolicy: "review_read_only"
    });
    const boundReview = reviewTurn.context;
    expect(adapter.supportsDetachedSessionDeletion(boundReview)).toBe(false);
    await expect(adapter.inspectSession(binding, boundReview)).resolves.toMatchObject({
      binding,
      permissionMode: "ask",
      fastMode: false
    });

    await adapter.send(textPrompt("Review the supplied evidence."), boundReview);
    expect(mcpOpen).not.toHaveBeenCalled();
    expect(query.receivedInputs).toHaveLength(1);
    await expect(query.params.options.canUseTool(
      "Read",
      { file_path: process.cwd() },
      permissionOptions("review-read", "review-read-tool")
    )).resolves.toMatchObject({ behavior: "allow" });
    await expect(query.params.options.canUseTool(
      "Read",
      { file_path: resolve(process.cwd(), "..") },
      permissionOptions("review-outside", "review-outside-tool")
    )).resolves.toMatchObject({ behavior: "deny" });
    await expect(query.params.options.canUseTool(
      "Read",
      { file_path: resolve(process.cwd(), ".git", "config") },
      permissionOptions("review-sensitive", "review-sensitive-tool")
    )).resolves.toMatchObject({ behavior: "deny" });
    await expect(query.params.options.canUseTool(
      "Bash",
      { command: "git status" },
      permissionOptions("review-shell", "review-shell-tool")
    )).resolves.toMatchObject({ behavior: "deny" });

    query.push(resultMessage(binding.nativeSessionId!, { result: "No blocking findings.", totalCostUsd: 0 }));
    await eventually(() => reviewTurn.events.some((event) => event.type === "done"));
    const deniedControls: readonly (() => Promise<unknown>)[] = [
      () => adapter.setFastMode(true, boundReview),
      () => adapter.setFastMode(false, boundReview),
      () => adapter.setModel("claude-code", "model-b", boundReview),
      () => adapter.setEffort("low", boundReview),
      () => adapter.setPermissionMode("auto", boundReview),
      () => adapter.setPlanMode(true, boundReview),
      () => adapter.setExtraDirectories([{ id: "extra", path: process.cwd(), access: "read_write" }], boundReview),
      () => adapter.getNativeHistoryProjection(boundReview),
      () => adapter.clone(boundReview, { sessionId: "derived-review", target: boundReview.target, recordBinding: vi.fn() }),
      () => adapter.deleteSession(binding, boundReview)
    ];
    for (const operation of deniedControls) {
      await expect(operation()).rejects.toMatchObject({
        publicError: { code: "CLAUDE_CODE_REVIEW_OPERATION_DENIED" }
      });
    }

    const abortContext = contextFor(binding, {
      operationId: "isolated-review-abort",
      runtimePolicy: "review_read_only"
    }).context;
    await adapter.send(textPrompt("Check one more invariant."), abortContext);
    await expect(adapter.abort(abortContext)).resolves.toBeUndefined();
    expect(query.interruptCalls).toBe(1);
    await expect(adapter.closeSession(binding, contextFor(binding, {
      runtimePolicy: "review_read_only"
    }).context)).resolves.toBeUndefined();
    expect(query.closeCalls).toBe(1);
    expect(runtime.sessions.has(binding.nativeSessionId!)).toBe(true);
  });

  test("fails review admission when the native init frame exposes an isolated surface", async () => {
    const runtime = new FakeSdkRuntime({
      initialFrameOverrides: { mcp_servers: [{ name: "unexpected" }] }
    });
    const adapter = adapterFor(runtime, { admissionTimeoutMs: 50 });
    await adapter.describe();
    const creation = contextFor(undefined, { runtimePolicy: "review_read_only" });
    const binding = await adapter.createSession(createInput({
      runtimePolicy: "review_read_only"
    }), creation.context);
    const turn = contextFor(binding, {
      operationId: "unsafe-review-init",
      runtimePolicy: "review_read_only"
    });

    await expect(adapter.send(textPrompt("Review."), turn.context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_DISPATCH_UNKNOWN", stateMayHaveChanged: true }
    });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.receivedInputs).toHaveLength(1);
    expect(runtime.queries[0]!.params.options.abortController.signal.aborted).toBe(true);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    expect(runtime.queries[0]!.interruptCalls).toBe(0);
    expect(turn.events).toEqual([]);
    await adapter.dispose();
  });

  test("does not advertise isolated review for a native CLI below the safe-profile floor", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.probeCliVersion = "2.1.238";
    const descriptor = await adapterFor(runtime).describe();
    expect(descriptor.capabilities.get("review.isolated")).toEqual({
      key: "review.isolated",
      supported: false,
      reason: "upstream_missing"
    });

    runtime.probeCliVersion = "2.1.240";
    const unauditedDescriptor = await adapterFor(runtime).describe();
    expect(unauditedDescriptor.capabilities.get("review.isolated")).toEqual({
      key: "review.isolated",
      supported: false,
      reason: "upstream_missing"
    });
    for (const key of ["background.tasks", "background.tasks.cancel", "subagents.list", "subagents.stop"]) {
      expect(descriptor.capabilities.get(key)).toEqual({ key, supported: false, reason: "upstream_missing" });
      expect(unauditedDescriptor.capabilities.get(key)).toEqual({ key, supported: false, reason: "upstream_missing" });
    }
  });

  test("keeps the configurable Backend instance ID separate from its Adapter kind", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = new ClaudeCodeAdapter({
      id: "claude-local-one",
      instanceGeneration: INSTANCE_GENERATION,
      runtime
    });
    const descriptor = await adapter.describe();
    expect(descriptor.id).toBe("claude-local-one");
    expect(descriptor.adapterKind).toBe("claude-agent-sdk-stdio");
    await expect(adapter.validateTarget(target)).rejects.toMatchObject({
      publicError: { code: "TARGET_BACKEND_MISMATCH" }
    });
    await expect(adapter.validateTarget({ ...target, backendId: "claude-local-one" })).resolves.toBeUndefined();
  });

  test("routes a remote Target through its exact runtime and rejects local path authority before native input", async () => {
    const remoteTarget: TargetDescriptor = {
      ...target,
      id: "target-remote",
      workspaceRoot: "/srv/project",
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote", hostId: "host-a", workspaceRoot: "/srv/project" }
    };
    const localRuntime = new FakeSdkRuntime();
    const remoteRuntime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: "/srv/project" } });
    remoteRuntime.supportsWorkspaceDerivation = false;
    const nativeSessionId = randomUUID();
    remoteRuntime.sessions.set(nativeSessionId, {
      ...sessionInfo(nativeSessionId),
      cwd: "/srv/project"
    });
    let authorityCurrent = true;
    const close = vi.fn(async () => undefined);
    const resolveRemote = vi.fn(async () => ({
      runtime: remoteRuntime,
      workspaceRoot: "/srv/project",
      remote: true,
      assertCurrent: () => { if (!authorityCurrent) throw new Error("Remote authority changed."); }
    }));
    const remoteRuntimes: ClaudeRemoteRuntimePort = { resolve: resolveRemote, close };
    const resolveFile = vi.fn(async () => { throw new Error("Remote files must not resolve locally."); });
    const adapter = adapterFor(localRuntime, { remoteRuntimes, resolveFile });

    await adapter.validateTarget(remoteTarget);
    expect(resolveRemote).toHaveBeenCalledWith(remoteTarget, undefined);
    await expect(adapter.listNativeSessions(remoteTarget)).resolves.toEqual([
      expect.objectContaining({ nativeReference: `claude-code:session:${nativeSessionId}` })
    ]);
    expect(remoteRuntime.listOptions).toEqual([expect.objectContaining({ dir: "/srv/project" })]);
    expect(localRuntime.listOptions).toEqual([]);

    const extraDirectories = [{ id: "ssh-extra", path: "/opt/Other", access: "read_write" as const }];
    const unreviewed = { ...contextFor(undefined, { target: remoteTarget }).context, extraDirectories };
    await expect(adapter.createSession(createInput({ target: remoteTarget }), unreviewed)).rejects.toMatchObject({
      publicError: { code: "REMOTE_EXTRA_DIRECTORIES_UNSUPPORTED" }
    });
    const validateSshExtraDirectories = vi.fn(async () => undefined);
    const assertExtraDirectoriesCurrent = vi.fn();
    const binding = await adapter.createSession(
      createInput({ target: remoteTarget }),
      { ...unreviewed, validateSshExtraDirectories, assertExtraDirectoriesCurrent }
    );
    expect(validateSshExtraDirectories).toHaveBeenCalledWith(extraDirectories, unreviewed.signal);
    expect(assertExtraDirectoriesCurrent).toHaveBeenCalledWith(extraDirectories);
    expect(remoteRuntime.queries[0]!.params.options.additionalDirectories).toEqual(["/opt/Other"]);
    validateSshExtraDirectories.mockRejectedValueOnce(new Error("Host changed"));
    await expect(adapter.setExtraDirectories(extraDirectories, { ...unreviewed, binding,
      validateSshExtraDirectories, assertExtraDirectoriesCurrent })).rejects.toThrow("Host changed");
    expect(remoteRuntime.queries[0]!.params.options.cwd).toBe("/srv/project");
    expect(localRuntime.queries).toEqual([]);
    const rejected = contextFor(binding, { target: remoteTarget, operationId: "remote-file" });
    await expect(adapter.send({
      ...textPrompt("Do not resolve this locally."),
      files: [{ blob: { id: "remote-file", sha256: "a".repeat(64), byteLength: 1, mimeType: "text/plain" } }]
    }, rejected.context)).rejects.toMatchObject({
      publicError: { code: "REMOTE_FILE_INPUT_UNSUPPORTED", stateMayHaveChanged: false }
    });
    expect(resolveFile).not.toHaveBeenCalled();
    expect(remoteRuntime.queries[0]!.receivedInputs).toEqual([]);

    const accepted = contextFor(binding, { target: remoteTarget, operationId: "remote-text" });
    await adapter.send(textPrompt("Run remotely."), accepted.context);
    expect(remoteRuntime.queries[0]!.receivedInputs[0]!.message.content).toBe("Run remotely.");
    remoteRuntime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
    await eventually(() => accepted.events.some((event) => event.type === "done"));

    authorityCurrent = false;
    await expect(adapter.send(textPrompt("Must not cross a stale lease."), contextFor(binding, {
      target: remoteTarget,
      operationId: "stale-remote"
    }).context)).rejects.toMatchObject({ publicError: { code: "BACKEND_GENERATION_MISMATCH" } });
    expect(remoteRuntime.queries[0]!.receivedInputs).toHaveLength(1);
    authorityCurrent = true;

    remoteRuntime.retirementFailure = true;
    await expect(adapter.closeSession(binding, contextFor(binding, { target: remoteTarget }).context))
      .rejects.toMatchObject({ publicError: { code: "REMOTE_QUERY_RETIREMENT_UNKNOWN", stateMayHaveChanged: true } });
    await expect(adapter.resumeSession(binding, contextFor(binding, { target: remoteTarget }).context))
      .rejects.toMatchObject({ publicError: { code: "BACKEND_GENERATION_MISMATCH" } });
    expect(remoteRuntime.queries).toHaveLength(1);
    remoteRuntime.retirementFailure = false;
    await adapter.closeSession(binding, contextFor(binding, { target: remoteTarget }).context);
    expect(remoteRuntime.retiredQueries).toEqual([remoteRuntime.queries[0], remoteRuntime.queries[0]]);
    await adapter.dispose();
    expect(close).toHaveBeenCalledOnce();
  });

  test("validates and resolves an exact Windows device-peer runtime without SSH identity fields", async () => {
    const peerTarget: TargetDescriptor = {
      ...target,
      id: "target-peer-win32",
      workspaceRoot: process.cwd(),
      remoteWorkspace: {
        kind: "device_peer",
        controllerDeviceId: "controller-device",
        targetDeviceId: "windows-device",
        workspaceRoot: "C:\\Joko\\Workspace"
      }
    };
    const peerRuntime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: peerTarget.remoteWorkspace!.workspaceRoot } });
    const resolve = vi.fn(async () => ({
      runtime: peerRuntime,
      workspaceRoot: peerTarget.remoteWorkspace!.workspaceRoot,
      remote: true,
      assertCurrent: () => undefined
    }));
    const adapter = adapterFor(new FakeSdkRuntime(), {
      remoteRuntimes: { resolve, close: async () => undefined }
    });

    await expect(adapter.validateTarget(peerTarget)).resolves.toBeUndefined();
    expect(resolve).toHaveBeenCalledWith(peerTarget, undefined);
    await expect(adapter.validateTarget({
      ...peerTarget,
      remoteWorkspace: {
        kind: "device_peer",
        controllerDeviceId: "controller-device",
        targetDeviceId: "controller-device",
        workspaceRoot: "C:\\Joko\\Workspace"
      }
    })).rejects.toMatchObject({ publicError: { code: "REMOTE_TARGET_INVALID" } });
    expect(resolve).toHaveBeenCalledTimes(1);

    const sourceTarget: TargetDescriptor = {
      ...peerTarget,
      id: "same-target",
      workspaceRoot: "/srv/source",
      remoteWorkspace: {
        kind: "ssh", hostTargetId: "source-a", hostId: "same-host-name", workspaceRoot: "/srv"
      }
    };
    const targetWithOtherSource: TargetDescriptor = {
      ...sourceTarget,
      workspaceRoot: "/srv/derived",
      remoteWorkspace: {
        kind: "ssh",
        hostTargetId: "source-b",
        hostId: "same-host-name",
        workspaceRoot: "/srv"
      }
    };
    const lifecycle: NativeSessionDerivationLifecycle = {
      operationId: "peer-authority-source-fence",
      kind: "clone",
      sourceSessionId: "source-session",
      sourceBinding: { opaqueRef: `claude-code:session:${randomUUID()}`, generation: 1 },
      sessionId: "derived-session",
      sourceTarget,
      target: targetWithOtherSource
    };
    expect(adapter.ownsNativeSessionDerivationLifecycle(lifecycle)).toBe(false);
    await adapter.dispose();
  });

  test("closes the remote runtime owner even when an SDK cleanup boundary fails", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.closeSessionOperationsFailure = true;
    const close = vi.fn(async () => undefined);
    const adapter = adapterFor(runtime, {
      remoteRuntimes: {
        resolve: async () => {
          throw new Error("Unexpected remote runtime resolution.");
        },
        close
      }
    });

    await expect(adapter.dispose()).rejects.toThrow("The controlled Session SDK cleanup failed.");
    expect(runtime.closeSessionOperationsCalls).toBe(1);
    expect(close).toHaveBeenCalledOnce();
  });

  test("preserves an unknown remote Query start outcome when the manager generation changes", async () => {
    const remoteTarget: TargetDescriptor = {
      ...target,
      id: "target-remote-manager-replacement",
      workspaceRoot: "/srv/project",
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote-manager-replacement", hostId: "host-a", workspaceRoot: "/srv/project" }
    };
    const runtime = new FakeSdkRuntime();
    runtime.queryFailure = Object.assign(new Error("manager generation changed"), {
      stateMayHaveChanged: true
    });
    const adapter = adapterFor(new FakeSdkRuntime(), {
      remoteRuntimes: {
        resolve: async () => ({
          runtime,
          workspaceRoot: "/srv/project",
          remote: true,
          assertCurrent: () => undefined
        }),
        close: async () => undefined
      }
    });

    await expect(adapter.createSession(
      createInput({ target: remoteTarget }),
      contextFor(undefined, { target: remoteTarget }).context
    )).rejects.toMatchObject({
      publicError: { code: "NATIVE_RUNTIME_START_FAILED", stateMayHaveChanged: true }
    });
    await adapter.dispose();
  });

  test("redacts probe diagnostics before they enter the Backend descriptor", async () => {
    const runtime = new FakeSdkRuntime({
      probeDiagnostic: "Bearer abcdefghijklmnopqrstuvwxyz and local-value"
    });
    const adapter = adapterFor(runtime, { redactValues: ["local-value"] });

    const descriptor = await adapter.describe();

    expect(descriptor.diagnostics.join("\n")).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(descriptor.diagnostics.join("\n")).not.toContain("local-value");
    expect(descriptor.diagnostics.join("\n")).toContain("[REDACTED]");
  });

  test("uses a bounded child environment for probes and Queries while redacting its sensitive values", async () => {
    const unrelatedName = "JOKO_CLAUDE_UNRELATED_TEST_VALUE";
    const originalUnrelated = process.env[unrelatedName];
    const originalApiKey = process.env.ANTHROPIC_API_KEY;
    process.env[unrelatedName] = "ambient-value-must-not-cross";
    process.env.ANTHROPIC_API_KEY = "inherited-api-secret";
    const runtime = new FakeSdkRuntime({
      probeDiagnostic: "inherited-api-secret explicit-config-value ambient-value-must-not-cross"
    });
    const adapter = adapterFor(runtime, {
      environment: {
        JOKO_EXPLICIT_CONFIG: "explicit-config-value"
      }
    });

    try {
      const descriptor = await adapter.describe();
      const probeEnvironment = runtime.probeInputs[0]!.env;
      expect(probeEnvironment.ANTHROPIC_API_KEY).toBe("inherited-api-secret");
      expect(probeEnvironment.JOKO_EXPLICIT_CONFIG).toBe("explicit-config-value");
      expect(probeEnvironment.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("joko/0.1.0");
      expect(probeEnvironment[unrelatedName]).toBeUndefined();
      expect(descriptor.diagnostics.join("\n")).not.toContain("inherited-api-secret");
      expect(descriptor.diagnostics.join("\n")).not.toContain("explicit-config-value");
      expect(descriptor.diagnostics.join("\n")).toContain("ambient-value-must-not-cross");

      const binding = await adapter.createSession(createInput(), contextFor().context);
      expect(runtime.queries[0]!.params.options.env).toEqual(probeEnvironment);
      await adapter.closeSession(binding, contextFor(binding).context);
    } finally {
      await adapter.dispose();
      restoreEnvironment(unrelatedName, originalUnrelated);
      restoreEnvironment("ANTHROPIC_API_KEY", originalApiKey);
    }
  });

  test("starts one isolated streaming Query and confirms per-turn native identity only after input", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const creation = contextFor();

    const binding = await adapter.createSession(createInput({
      name: "SDK session",
      modelId: "model-a",
      effort: "high",
      permissionMode: "bypassPermissions"
    }), {
      ...creation.context,
      appendSystemPrompt: "Use the product workflow.",
      extraDirectories: [{ id: "workspace-again", path: process.cwd(), access: "read_write" }]
    });

    expect(binding.nativeSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(runtime.queries).toHaveLength(1);
    const query = runtime.queries[0]!;
    expect(query.params.options.sessionId).toBe(binding.nativeSessionId);
    expect(query.params.options.resume).toBeUndefined();
    expect(query.params.options.model).toBe("model-a");
    expect(query.params.options.effort).toBe("high");
    expect(query.params.options.permissionMode).toBe("bypassPermissions");
    expect(query.params.options.allowDangerouslySkipPermissions).toBe(true);
    expect(query.params.options.includePartialMessages).toBe(true);
    expect(query.params.options.forwardSubagentText).toBe(true);
    expect(query.params.options.persistSession).toBe(true);
    expect(query.params.options.settingSources).toEqual(["user", "project", "local"]);
    expect(query.params.options.settings).toMatchObject({ apiKeyHelper: "", fastMode: false });
    expect(query.params.options.additionalDirectories).toEqual([process.cwd()]);
    expect(query.params.options.systemPrompt.append).toBe("Use the product workflow.");
    expect(query.params.options.title).toBe("SDK session");
    expect(query.params.options.env["CLAUDE_AGENT_SDK_CLIENT_APP"]).toBe("joko/0.1.0");

    const beforeTurn = await adapter.describe();
    expect(beforeTurn.version).toBe(`sdk-${CLAUDE_AGENT_SDK_VERSION}+cli-2.1.321`);
    expect(beforeTurn.models.map((model) => model.modelId)).toEqual(["model-a", "model-b"]);
    expect(beforeTurn.tools).toEqual([]);

    const active = contextFor(binding, { operationId: "first-identity-proof" });
    await adapter.send(textPrompt("confirm the turn"), active.context);
    expect(query.receivedInputs).toHaveLength(1);
    const afterTurnStart = await adapter.describe();
    expect(afterTurnStart.version).toContain("cli-2.1.321");
    expect(afterTurnStart.tools.map((tool) => tool.name)).toEqual(["Bash", "Edit", "Read"]);
    query.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
    await eventually(() => active.events.some((event) => event.type === "done"));

    await adapter.closeSession(binding, contextFor(binding).context);
    expect(query.closeCalls).toBe(1);
    expect(query.params.options.abortController.signal.aborted).toBe(true);
    expect(query.interruptCalls).toBe(0);
  });

  test.each(["error", "empty", "recover", "fresh request", "valid read", "schema failure", "refusal", "denial", "ambiguous"] as const)(
    "classifies the final Claude reply after an unparsed SDK tool input (%s)", async mode => {
      const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
      const adapter = adapterFor(runtime);
      const binding = await adapter.createSession(createInput(), contextFor().context);
      try {
        const turn = contextFor(binding, { operationId: "broken-tool" });
        await adapter.send(textPrompt("Check the output."), turn.context);
        const query = runtime.queries[0]!, id = binding.nativeSessionId!;
        const broken = { type: "tool_use", id: "read-id", name: "Read", input: { __unparsedToolInput: "private-fragment" } };
        await expect(query.params.options.canUseTool("Read", broken.input, permissionOptions("broken", "read-id")))
          .resolves.toMatchObject({ behavior: "deny" });
        const parse = "InputValidationError: private-fragment could not be parsed as JSON";
        query.push(streamEvent(id, { type: "message_start", message: { id: "bad", model: "model-a" } }));
        query.push(streamEvent(id, { type: "content_block_start", index: 0, content_block: { ...broken, input: {} } }));
        query.push(assistantMessage(id, "bad", [broken]));
        query.push({ type: "tool_progress", uuid: randomUUID(), session_id: id, parent_tool_use_id: null,
          tool_use_id: "read-id", tool_name: "Read", elapsed_time_seconds: 4 });
        query.push(userToolResult(id, "diagnostic", "read-id", [{ type: "text", text: parse }], true));
        if (mode === "fresh request") query.push(streamEvent(id, { type: "message_start", message: { id: "new", model: "model-a" } }));
        if (mode === "recover") query.push(assistantMessage(id, "answer", [{ type: "text", text: "Recovered" }]));
        if (mode === "valid read" || mode === "schema failure") {
          query.push(assistantMessage(id, "good", [{ ...broken, input: { file_path: "report.log" } }]));
          query.push(userToolResult(id, "actual", "read-id", mode === "valid read" ? "The log is intact" : "InputValidationError: missing file", mode === "schema failure"));
        }
        const forbidden = mode === "denial" || mode === "ambiguous";
        const failed = mode === "error" || mode === "fresh request" || forbidden;
        const result = mode === "denial" ? "User not allowed to access model" : mode === "ambiguous"
          ? "You do not have access to the model" : failed ? "API Error: Server error mid-response." : "";
        query.push({ ...resultMessage(id, { result, totalCostUsd: 0.02 }), is_error: failed,
          ...(mode === "refusal" ? { stop_reason: "refusal" } : {}),
          ...(forbidden ? { api_error_status: 403 } : {}) });
        await eventually(() => turn.events.some(event => event.type === "done"));
        expect(JSON.stringify(turn.events)).not.toContain("private-fragment");
        const actual = mode === "valid read" || mode === "schema failure";
        const tools = turn.events.filter(event => event.type === "tool_start" || event.type === "tool_update" || event.type === "tool_result");
        expect(tools.map(event => event.type)).toEqual(actual ? ["tool_start", "tool_result"] : []);
        if (actual) expect(tools[1]).toMatchObject({ isError: mode === "schema failure",
          output: mode === "valid read" ? "The log is intact" : "InputValidationError: missing file" });
        const code = mode === "fresh request" ? "CLAUDE_CODE_EXECUTION_FAILED" : mode === "refusal" ? "CONTENT_POLICY"
          : mode === "denial" ? "CLAUDE_CODE_MODEL_ACCESS_DENIED"
          : mode === "error" || mode === "empty" || mode === "ambiguous" ? "UPSTREAM_STREAM_INTERRUPTED" : undefined;
        expect(turn.events.filter(event => event.type === "error").map(event => event.error.code)).toEqual(code ? [code] : []);
        expect(turn.events.at(-1)).toMatchObject({ outcome: code ? "failed" : "completed" });
      } finally { await adapter.closeSession(binding, contextFor(binding).context); }
    });

  test.each(["thinking", "refusal", "zero", "result tail", "different result"] as const)(
    "classifies the final Claude reply and preserves the native result tail (%s)", async mode => {
      const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
      const adapter = adapterFor(runtime);
      try {
        const binding = await adapter.createSession(createInput(), contextFor().context);
        const turn = contextFor(binding, { operationId: "empty-reply" });
        const emit = vi.fn<AdapterContext["emit"]>(async (event, metadata) => turn.context.emit(event, metadata));
        await adapter.send(textPrompt("Continue the task."), { ...turn.context, emit });
        const query = runtime.queries[0]!, id = binding.nativeSessionId!;
        const prose = mode === "result tail" || mode === "different result";
        const assistant = assistantMessage(id, "native-answer", prose ? [{ type: "text", text: "First. " }] : [{ type: "thinking", thinking: "thinking only" }]);
        query.push(assistant);
        const final = resultMessage(id, { result: mode === "result tail" ? "First. Last." : mode === "different result" ? "Unrelated." : "", totalCostUsd: 0 });
        query.push(mode === "zero" ? { ...final, modelUsage: {}, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
          : mode === "refusal" ? { ...final, stop_reason: "refusal" } : final);
        await eventually(() => turn.events.some(event => event.type === "done"));
        const done = emit.mock.calls.find(([event]) => event.type === "done");
        expect(done?.[0]).toEqual({ type: "done", outcome: mode === "zero" || mode === "refusal" ? "failed" : "completed" });
        expect(done?.[1]?.fields["nativeReply"]).toBe(mode === "thinking" ? "empty" : prose ? "visible" : undefined);
        if (mode === "zero") expect(turn.events).toContainEqual(expect.objectContaining({ type: "error", terminal: true,
          error: expect.objectContaining({ code: "CLAUDE_CODE_EMPTY_RESPONSE" }) }));
        if (mode === "refusal") expect(turn.events).toContainEqual(expect.objectContaining({ type: "error", terminal: true,
          error: expect.objectContaining({ code: "CONTENT_POLICY", retryable: false }) }));
        if (prose) {
          const text = turn.events.flatMap(event => event.type === "message_complete" && event.role === "assistant"
            ? event.blocks.flatMap(block => block.kind === "text" ? [block.text] : []) : []).join("");
          expect(text).toBe(mode === "result tail" ? "First. Last." : "First. ");
        }
      } finally { await adapter.dispose(); }
    });

  test.each(["assistant stop", "assistant details", "result only", "result after prose"] as const)(
    "classifies the final Claude reply as a refusal without publishing the Result tail (%s)", async mode => {
      const runtime = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(runtime);
      try {
        const binding = await adapter.createSession(createInput(), contextFor().context);
        const turn = contextFor(binding, { operationId: "refused" });
        await adapter.send(textPrompt("Continue."), turn.context);
        const query = runtime.queries[0]!, id = binding.nativeSessionId!;
        const prefix = mode === "result only" ? "" : "Already shown. ";
        if (prefix) {
          const assistant = assistantMessage(id, randomUUID(), [{ type: "text", text: prefix }]);
          const stop = mode === "assistant details" ? { stop_details: { type: "refusal", category: "private category" } }
            : mode === "assistant stop" ? { stop_reason: "refusal" } : {};
          query.push({ ...assistant, message: { ...assistant.message, ...stop } });
          if (mode === "assistant details") {
            query.push(assistantMessage(id, randomUUID(), []));
            const child = assistantMessage(id, randomUUID(), []);
            query.push({ ...child, parent_tool_use_id: "child", message: { ...child.message, stop_reason: "end_turn" } });
            query.push({ ...child, uuid: randomUUID(), parent_agent_id: "child", message: { ...child.message, stop_reason: "end_turn" } });
          }
        }
        const result = resultMessage(id, { result: prefix + "private diagnostic", totalCostUsd: 0.02 });
        query.push(mode.startsWith("result") ? { ...result, stop_reason: "refusal" } : result);
        await eventually(() => turn.events.some(event => event.type === "done"));
        expect(turn.events.filter(event => event.type === "error" || event.type === "done")).toEqual([
          expect.objectContaining({ type: "error", terminal: true,
            error: expect.objectContaining({ code: "CONTENT_POLICY", retryable: false, stateMayHaveChanged: true }) }),
          { type: "done", outcome: "failed" }
        ]);
        expect(turn.events.filter(event => event.type === "usage")).toMatchObject([{ usage: { totalTokens: 18, cost: 0.02 } }]);
        const prose = turn.events.flatMap(event => event.type === "message_complete" && event.role === "assistant"
          ? event.blocks.flatMap(block => block.kind === "text" ? [block.text] : []) : []).join("");
        expect(prose).toBe(prefix);
        expect(JSON.stringify(turn.events)).not.toContain("private");

        const next = contextFor(binding, { operationId: "after-refusal" });
        await adapter.send(textPrompt("Try a new task."), next.context);
        query.push(resultMessage(id, { result: "An ordinary answer about refusal.", totalCostUsd: 0.04 }));
        await eventually(() => next.events.some(event => event.type === "done"));
        expect(next.events.at(-1)).toEqual({ type: "done", outcome: "completed" });
        expect(next.events).toContainEqual(expect.objectContaining({ type: "message_complete",
          blocks: [{ kind: "text", text: "An ordinary answer about refusal." }] }));
        expect(runtime.queries).toHaveLength(1);
      } finally { await adapter.dispose(); }
    });

  test.each(["denied", "recovered", "ordinary"] as const)("classifies the final Claude reply after a model denial (%s)", async mode => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(runtime);
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const turn = contextFor(binding, { operationId: "model-denial" });
      await adapter.send(textPrompt("Continue."), turn.context);
      const query = runtime.queries[0]!, id = binding.nativeSessionId!;
      const diagnostic = 'API Error: 403 {"error":{"type":"user_model_access_denied","message":"private-model"}}';
      if (mode !== "ordinary") {
        query.push({ ...assistantMessage(id, randomUUID(), [{ type: "text", text: diagnostic }]), error: "authentication_failed" });
      }
      const result = mode === "recovered" ? "Completed." : diagnostic;
      query.push({ ...resultMessage(id, { result, totalCostUsd: 0 }), is_error: mode === "denied" });
      await eventually(() => turn.events.some(event => event.type === "done"));
      expect(turn.events.at(-1)).toEqual({ type: "done", outcome: mode === "denied" ? "failed" : "completed" });
      expect(turn.events.filter(event => event.type === "error")).toEqual(mode === "denied" ? [
        expect.objectContaining({ terminal: true, error: expect.objectContaining({ code: "CLAUDE_CODE_MODEL_ACCESS_DENIED", retryable: false }) })
      ] : []);
      if (mode !== "ordinary") expect(JSON.stringify(turn.events)).not.toContain("private-model");
      if (mode !== "denied") expect(turn.events).toContainEqual(expect.objectContaining({ type: "message_complete", blocks: [{ kind: "text", text: result }] }));
    } finally { await adapter.dispose(); }
  });

  test.each(["filter", "error result", "assistant error", "recovered", "system", "foreign", "ordinary"] as const)(
    "classifies the final Claude reply from parent provider diagnostics (%s)", async mode => {
      const runtime = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(runtime);
      try {
        const binding = await adapter.createSession(createInput(), contextFor().context);
        const turn = contextFor(binding, { operationId: "provider-diagnostic" });
        await adapter.send(textPrompt("Continue."), turn.context);
        const query = runtime.queries[0]!, id = binding.nativeSessionId!;
        const diagnostic = 'API Error: 400 {"error":{"code":"content_filter","message":"private reason"}}';
        if (mode === "assistant error" || mode === "recovered") {
          query.push({ ...assistantMessage(id, randomUUID(), [{ type: "text", text: diagnostic }]), error: "api_error" });
        }
        if (mode === "system" || mode === "foreign") {
          query.push({ type: "system", subtype: "model_refusal_no_fallback", uuid: randomUUID(), session_id: id,
            api_refusal_category: "private category", ...(mode === "foreign" ? { refused_user_message_uuid: randomUUID() } : {}) });
        }
        const result = mode === "ordinary" ? "Output blocked by content filtering policy"
          : mode === "recovered" || mode === "foreign" ? "Completed." : diagnostic;
        query.push({ ...resultMessage(id, { result, totalCostUsd: 0.02 }),
          ...(mode === "filter" ? { stop_reason: "content_filter" } : {}),
          ...(mode === "error result" ? { is_error: true, api_error_status: 400 } : {}) });
        await eventually(() => turn.events.some(event => event.type === "done"));
        const success = mode === "ordinary" || mode === "recovered" || mode === "foreign";
        expect(turn.events.at(-1)).toEqual({ type: "done", outcome: success ? "completed" : "failed" });
        expect(turn.events.filter(event => event.type === "error")).toEqual(success ? [] : [
          expect.objectContaining({ terminal: true, error: expect.objectContaining({ code: "CONTENT_POLICY", retryable: false }) })
        ]);
        if (success) expect(turn.events).toContainEqual(expect.objectContaining({ type: "message_complete", blocks: [{ kind: "text", text: result }] }));
        expect(JSON.stringify(turn.events)).not.toContain("private");
      } finally { await adapter.dispose(); }
    });

  test.each(["child tool", "child agent", "superseded", "category only", "aborted"] as const)(
    "classifies the final Claude reply without treating a %s signal as a parent refusal", async mode => {
      const runtime = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(runtime);
      try {
        const binding = await adapter.createSession(createInput(), contextFor().context);
        const turn = contextFor(binding, { operationId: "not-refused" });
        await adapter.send(textPrompt("Continue."), turn.context);
        const query = runtime.queries[0]!, id = binding.nativeSessionId!;
        const assistant = assistantMessage(id, randomUUID(), []);
        query.push({ ...assistant,
          ...(mode === "child tool" ? { parent_tool_use_id: "child" } : mode === "child agent" ? { parent_agent_id: "child" } : {}),
          message: { ...assistant.message, stop_details: mode === "category only" ? { category: "refusal" } : { type: "refusal" } }
        });
        if (mode === "superseded") {
          const next = assistantMessage(id, randomUUID(), [{ type: "text", text: "Answer" }]);
          query.push({ ...next, message: { ...next.message, stop_reason: "end_turn" } });
        }
        if (mode === "aborted") await adapter.abort(turn.context);
        query.push(resultMessage(id, { result: "Answer", totalCostUsd: 0.02, terminalReason: mode === "aborted" ? "aborted_tools" : "completed" }));
        await eventually(() => turn.events.some(event => event.type === "done"));
        expect(turn.events.filter(event => event.type === "error" || event.type === "done")).toEqual([
          { type: "done", outcome: mode === "aborted" ? "aborted" : "completed" }
        ]);
      } finally { await adapter.dispose(); }
    });

  test("keeps one Query across turns and translates partial, assistant, and Result authority", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime, { redactValues: ["super-secret"] });
    const creation = contextFor();
    const binding = await adapter.createSession(createInput(), creation.context);
    const first = contextFor(binding, { operationId: "operation-one" });

    await adapter.send(textPrompt("first"), first.context);
    await expect(adapter.send(textPrompt("overlap"), contextFor(binding, { operationId: "overlap" }).context))
      .rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    const query = runtime.queries[0]!;
    query.push(streamEvent(binding.nativeSessionId!, { type: "message_start", message: { id: "m1" } }));
    query.push(streamEvent(binding.nativeSessionId!, {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" }
    }));
    query.push(streamEvent(binding.nativeSessionId!, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "super-" }
    }));
    query.push(streamEvent(binding.nativeSessionId!, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "secret" }
    }));
    query.push(streamEvent(binding.nativeSessionId!, { type: "content_block_stop", index: 0 }));
    query.push(assistantMessage(binding.nativeSessionId!, "assistant-1", [
      { type: "text", text: "super-secret" },
      { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "README.md" } }
    ]));
    query.push(userToolResult(binding.nativeSessionId!, "tool-result-1", "tool-1", "file text", false));
    query.push(resultMessage(binding.nativeSessionId!, { result: "super-secret", totalCostUsd: 0.25 }));

    await eventually(() => first.events.some((event) => event.type === "done"));
    expect(first.events).toContainEqual(expect.objectContaining({ type: "text_delta", delta: "[REDACTED]" }));
    expect(first.events).toContainEqual(expect.objectContaining({
      type: "tool_start",
      callId: "tool-1",
      name: "Read"
    }));
    expect(first.events).toContainEqual(expect.objectContaining({
      type: "tool_result",
      callId: "tool-1",
      output: "file text",
      isError: false
    }));
    const complete = first.events.find((event) => event.type === "message_complete");
    expect(complete).toMatchObject({
      type: "message_complete",
      role: "assistant",
      generationDurationMs: 90,
      generationReliable: true
    });
    expect(JSON.stringify(complete)).not.toContain("super-secret");
    expect(first.events.at(-1)).toEqual({ type: "done", outcome: "completed" });

    const second = contextFor(binding, { operationId: "operation-two" });
    await adapter.send(textPrompt("second"), second.context);
    query.push(assistantMessage(binding.nativeSessionId!, "assistant-2", [{ type: "text", text: "second answer" }]));
    query.push(resultMessage(binding.nativeSessionId!, { result: "second answer", totalCostUsd: 0.4 }));
    await eventually(() => second.events.some((event) => event.type === "done"));
    expect(runtime.queries).toHaveLength(1);
    expect(query.receivedInputs.map((message) => message.message.content)).toEqual(["first", "second"]);

    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("reads only an active local SDK-registered background output tail without publishing its path", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-native-task-output-")), outputFile = join(directory, "native.output");
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(runtime);
    try {
      await writeFile(outputFile, "older line\ncurrent line\n");
      const binding = await adapter.createSession(createInput(), contextFor().context), active = contextFor(binding, { operationId: "native-output" });
      await adapter.send(textPrompt("run background command"), active.context);
      const query = runtime.queries[0]!;
      query.push({ ...taskStarted(binding.nativeSessionId!, "output-task", "output-tool", { taskType: "local_bash", description: "Background command" }), output_file: outputFile });
      await eventually(() => active.events.some(event => event.type === "background_task"));
      const taskId = active.events.find((event): event is Extract<EventPayload, { type: "background_task" }> => event.type === "background_task")!.taskId;
      await expect(adapter.getBackgroundTaskOutput(active.context, taskId, 13)).resolves.toMatchObject({ status: "available", text: "current line\n", truncated: true });
      await expect(adapter.getBackgroundTaskOutput(active.context, "other-task", 13)).resolves.toMatchObject({ status: "unavailable" });
      expect(JSON.stringify(active.events)).not.toContain(outputFile);
      query.push(taskNotification(binding.nativeSessionId!, "output-task", "output-tool", { status: "completed", summary: "Done", outputFile, totalTokens: 0, toolUses: 0, durationMs: 1 }));
      await eventually(() => active.events.some(event => event.type === "background_task" && event.state === "completed"));
      await expect(adapter.getBackgroundTaskOutput(active.context, taskId, 13)).resolves.toMatchObject({ status: "unavailable" });
    } finally { await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });

  test("reads an owned persisted workflow after terminal notification, runtime close and Adapter restart without creating a query", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-native-workflow-")), configurationDirectory = join(root, "config");
    const workspace = { ...target, workspaceRoot: root }, runtime = new FakeSdkRuntime({ autoAdmitTurns: true, initialFrameOverrides: { cwd: root } });
    const adapter = adapterFor(runtime, { environment: { CLAUDE_CONFIG_DIR: configurationDirectory }, redactValues: ["workflow-private-marker"] });
    const restartedRuntime = new FakeSdkRuntime(), restarted = adapterFor(restartedRuntime, { environment: { CLAUDE_CONFIG_DIR: configurationDirectory }, redactValues: ["workflow-private-marker"] });
    try {
      const initial = contextFor(undefined, { target: workspace });
      const binding = await adapter.createSession(createInput({ target: workspace }), initial.context);
      const active = contextFor(binding, { target: workspace, operationId: "original-workflow" });
      await adapter.send(textPrompt("run workflow"), active.context);
      const query = runtime.queries[0]!;
      query.push(taskStarted(binding.nativeSessionId!, "persisted-workflow", "workflow-tool", { taskType: "local_workflow", description: "Review evidence" }));
      await eventually(() => active.events.some(event => event.type === "background_task"));
      const taskId = active.events.find((event): event is Extract<EventPayload, { type: "background_task" }> => event.type === "background_task")!.taskId;
      const directory = join(configurationDirectory, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"), binding.nativeSessionId!, "workflows");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "wf_original.json"), JSON.stringify({ taskId: "persisted-workflow", runId: "workflow-run", status: "done",
        phases: [{ title: "Review", detail: "Original evidence" }], workflowProgress: [{ type: "workflow_agent", label: "Reviewer", state: "done",
          phaseIndex: 1, attempt: 2, resultPreview: "workflow-private-marker found", model: "actual-native-model", durationMs: 200 }], logs: ["workflow-private-marker log"] }));
      const read = { sessionId: active.context.sessionId, target: workspace, bindings: [binding], taskId, maximumBytes: 16_384, assertCurrent() {} };
      expect((await adapter.getBackgroundWorkflowProgress(read)).workflow?.agents[0]).toMatchObject({ label: "Reviewer", state: "done", model: "actual-native-model", attempt: 2 });
      query.push(taskNotification(binding.nativeSessionId!, "persisted-workflow", "workflow-tool", { status: "completed", summary: "Reviewed", outputFile: join(root, "workflow.output"), totalTokens: 0, toolUses: 0, durationMs: 200 }));
      await eventually(() => active.events.some(event => event.type === "background_task" && event.state === "completed"));
      expect((await adapter.getBackgroundWorkflowProgress(read)).status).toBe("available");
      await adapter.closeSession(binding, contextFor(binding, { target: workspace }).context);
      const result = await restarted.getBackgroundWorkflowProgress(read);
      expect(result.workflow?.status).toBe("done"); expect(JSON.stringify(result)).not.toContain("workflow-private-marker");
      const profile = await readClaudeWorkflowProgressFromProfile(read, { configurationDirectory, redactValues: ["workflow-private-marker"] });
      expect(profile.workflow?.agents[0]?.attempt).toBe(2); expect(JSON.stringify(profile)).not.toContain("workflow-private-marker");
      expect(restartedRuntime.queries).toHaveLength(0);
      expect((await restarted.getBackgroundWorkflowProgress({ ...read, bindings: [] })).status).toBe("unavailable");
      expect((await restarted.getBackgroundWorkflowProgress({ ...read, target: { ...workspace, workspaceRoot: join(root, "other-workspace") } })).status).toBe("unavailable");
      const abort = new AbortController(); abort.abort();
      await expect(restarted.getBackgroundWorkflowProgress({ ...read, signal: abort.signal })).rejects.toThrow();
    } finally { await adapter.dispose(); await restarted.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  test("projects native task lifecycle and child work without mixing child text into the parent turn", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime, { redactValues: ["task-secret"] });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "native-delegated-task" });
    await adapter.send(textPrompt("delegate safely"), active.context);
    const query = runtime.queries[0]!;
    const rawTaskId = "native-task-raw-one";
    const parentToolUseId = "agent-tool-one";
    const childToolUseId = "child-read-one";

    query.push(assistantMessage(binding.nativeSessionId!, "parent-agent-tool", [{
      type: "tool_use",
      id: parentToolUseId,
      name: "Agent",
      input: { prompt: "inspect task-secret" }
    }]));
    query.push(childAssistantMessage(binding.nativeSessionId!, "child-before-start", parentToolUseId, [
      { type: "text", text: "child answer task-secret" },
      { type: "tool_use", id: childToolUseId, name: "Read", input: { file_path: "task-secret.txt" } }
    ], "child-model"));
    query.push(taskStarted(binding.nativeSessionId!, rawTaskId, parentToolUseId, {
      taskType: "local_agent",
      description: "Repository investigator",
      prompt: "Inspect task-secret"
    }));
    query.push(taskProgress(binding.nativeSessionId!, rawTaskId, parentToolUseId, {
      totalTokens: 33,
      toolUses: 1,
      durationMs: 250,
      lastToolName: "Read",
      summary: "Inspecting task-secret"
    }));
    query.push(childToolProgress(binding.nativeSessionId!, parentToolUseId, childToolUseId, "Read", 5));
    query.push(childUserToolResult(
      binding.nativeSessionId!,
      "child-tool-result",
      parentToolUseId,
      childToolUseId,
      "child tool output task-secret",
      false
    ));

    await eventually(() => active.events.some((event) => event.type === "subagent_transcript"));
    const runningTask = active.events.find((event): event is Extract<EventPayload, { type: "background_task" }> =>
      event.type === "background_task" && event.state === "running");
    expect(runningTask?.taskId).toMatch(/^claude-task-[a-f0-9]{32}$/);
    const publicTaskId = runningTask!.taskId;
    const runningRun = active.events.find((event): event is Extract<EventPayload, { type: "subagent_run" }> =>
      event.type === "subagent_run" && event.run.id === publicTaskId);
    const childId = runningRun?.run.children?.[0]?.id;
    expect(childId).toBe(`${publicTaskId}:child`);

    query.push({ type: "system", subtype: "task_updated", task_id: rawTaskId, tool_use_id: parentToolUseId,
      patch: { status: "completed" }, session_id: binding.nativeSessionId!, uuid: randomUUID() });
    await eventually(() => active.events.some((event) =>
      event.type === "background_task" && event.taskId === publicTaskId && event.state === "completed"));
    query.push(assistantMessage(binding.nativeSessionId!, "parent-finish", [{ type: "text", text: "parent answer" }]));
    const foregroundResult = resultMessage(binding.nativeSessionId!, { result: "parent answer", totalCostUsd: 0.2 });
    query.push(foregroundResult);
    query.push(foregroundResult);
    await eventually(() => active.events.some((event) => event.type === "usage"));
    expect(active.events.some((event) => event.type === "done")).toBe(false);
    query.push(taskNotification(binding.nativeSessionId!, rawTaskId, parentToolUseId, {
      status: "completed",
      summary: "Finished task-secret",
      outputFile: "C:\\private\\must-not-project.txt",
      totalTokens: 40,
      toolUses: 2,
      durationMs: 500
    }));
    await eventually(() => active.events.some((event) => event.type === "background_task"
      && event.taskId === publicTaskId && event.detail === "Finished [REDACTED]"));
    query.push(assistantMessage(binding.nativeSessionId!, "parent-continuation", [{
      type: "text",
      text: "continued parent answer"
    }]));
    query.push(automaticContinuationResult(binding.nativeSessionId!, "continued parent answer", 0.3));
    await eventually(() => active.events.some((event) => event.type === "done"));

    const transcript = active.events
      .filter((event): event is Extract<EventPayload, { type: "subagent_transcript" }> =>
        event.type === "subagent_transcript" && event.subagentRunId === publicTaskId)
      .map((event) => event.entry);
    expect(transcript.map((entry) => [entry.role, entry.toolPhase])).toEqual(expect.arrayContaining([
      ["parent", undefined],
      ["subagent", undefined],
      ["tool", "start"],
      ["tool", "update"],
      ["tool", "end"],
      ["system", undefined]
    ]));
    const terminalRun = active.events
      .filter((event): event is Extract<EventPayload, { type: "subagent_run" }> =>
        event.type === "subagent_run" && event.run.id === publicTaskId)
      .at(-1)?.run;
    expect(terminalRun).toMatchObject({
      state: "completed",
      route: { providerId: "claude-code", modelId: "child-model" },
      usage: { totalTokens: 40, toolUses: 2, durationMs: 500, accountingIncludedInParent: true },
      returnedResult: "child answer [REDACTED]",
      capabilities: { stop: false, viewFullTranscript: true, parentContext: "live" }
    });
    const parentComplete = active.events.find((event) => event.type === "message_complete");
    expect(JSON.stringify(parentComplete)).not.toContain("child answer");
    expect(active.events.filter((event) => event.type === "message_complete")).toHaveLength(2);
    expect(active.events.filter((event) => event.type === "done")).toHaveLength(1);
    expect(JSON.stringify(active.events)).not.toContain(rawTaskId);
    expect(JSON.stringify(active.events)).not.toContain("must-not-project.txt");
    expect(JSON.stringify(active.events)).not.toContain("task-secret");

    const beforeLateProgress = active.events.length;
    query.push(taskProgress(binding.nativeSessionId!, rawTaskId, parentToolUseId, {
      totalTokens: 99,
      toolUses: 9,
      durationMs: 999,
      summary: "late running frame"
    }));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    expect(active.events).toHaveLength(beforeLateProgress);
    query.push(taskNotification(binding.nativeSessionId!, rawTaskId, parentToolUseId, {
      status: "failed",
      summary: "late terminal override",
      outputFile: "C:\\private\\late.txt",
      totalTokens: 100,
      toolUses: 10,
      durationMs: 1_000
    }));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    expect(active.events).toHaveLength(beforeLateProgress);
    await adapter.cancelBackgroundTask(active.context, publicTaskId);
    expect(query.stopTaskCalls).toEqual([]);
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("withholds Claude child memory inputs and matching results without crossing task or root call IDs", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(runtime);
    const storeArtifact = vi.fn<AdapterContext["storeArtifact"]>();
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "child-memory" }), session = binding.nativeSessionId!;
      await adapter.send(textPrompt("Delegate"), { ...active.context, artifactCapacityBytes: 512 * 1024, storeArtifact });
      const query = runtime.queries[0]!, id = "same-id";
      const name = "mcp__" + claudeMcpServerName("joko_memory") + "__memory_read";
      const other = "mcp__" + claudeMcpServerName("another_memory") + "__memory_read";
      const call = childAssistantMessage(session, randomUUID(), "agent-a", [
        { type: "text", text: "Checking" },
        { type: "tool_use", id, name, input: { entry: "sentinel-input" } },
        { type: "tool_use", id: "failed", name, input: { entry: "sentinel-failed" } }
      ]);
      const reply = childUserToolResult(session, randomUUID(), "agent-a", id, "sentinel-body" + " row".repeat(10_000), false);
      const original = structuredClone([call, reply]);
      query.push(assistantMessage(session, randomUUID(), [
        { type: "tool_use", id: "agent-a", name: "Agent", input: {} },
        { type: "tool_use", id: "agent-b", name: "Agent", input: {} },
        { type: "tool_use", id, name: other, input: { entry: "root" } }
      ]));
      query.push(call); // Buffered until the native task identity arrives.
      query.push(taskStarted(session, "task-a", "agent-a", { taskType: "local_agent", description: "First" }));
      query.push(taskStarted(session, "task-b", "agent-b", { taskType: "local_agent", description: "Second" }));
      query.push(childAssistantMessage(session, randomUUID(), "agent-b", [{ type: "tool_use", id, name: other, input: { entry: "ordinary" } }]));
      query.push(userToolResult(session, randomUUID(), id, "root result", false));
      query.push(childUserToolResult(session, randomUUID(), "agent-b", id, "ordinary result", false));
      query.push(childUserToolResult(session, randomUUID(), "agent-b", "failed", "unmatched", false));
      query.push(childUserToolResult(session, randomUUID(), "agent-a", "failed", "sentinel-error", true));
      query.push(reply);
      query.push(childAssistantMessage(session, randomUUID(), "agent-a", [{ type: "tool_use", id, name: other, input: {} }]));
      query.push(childUserToolResult(session, randomUUID(), "agent-a", id, "reused after end", false));
      query.push({ ...reply, uuid: randomUUID() }); // Late replay of the first result, not a duplicate frame UUID.
      query.push(childUserToolResult(session, randomUUID(), "agent-b", id, "still ordinary", false));
      await eventually(() => active.events.some(event => event.type === "subagent_transcript" && event.entry.content === "still ordinary"));
      const entries = active.events.filter(event => event.type === "subagent_transcript").map(event => event.entry);
      expect(entries.filter(entry => entry.toolPhase === "start" && entry.toolName === name).map(entry => entry.toolInputJson))
        .toEqual(["[private memory payload withheld]", "[private memory payload withheld]"]);
      expect(entries).toContainEqual(expect.objectContaining({ childTitle: "Second", toolName: other, toolInputJson: '{"entry":"ordinary"}' }));
      expect(entries.filter(entry => entry.toolPhase === "end").map(entry =>
        [entry.childTitle, entry.toolCallId, entry.toolName, entry.content, entry.isError])).toEqual([
        ["Second", id, other, "ordinary result", false],
        ["Second", "failed", "Tool", "unmatched", false],
        ["First", "failed", name, "[private memory result withheld]", true],
        ["First", id, name, "[private memory result withheld]", false],
        ["First", id, "Tool", "[ambiguous tool result withheld]", false],
        ["First", id, "Tool", "[ambiguous tool result withheld]", false],
        ["Second", id, other, "still ordinary", false]
      ]);
      expect(active.events).toContainEqual(expect.objectContaining({ type: "tool_result", callId: id, name: other, output: "root result" }));
      expect(JSON.stringify(active.events)).not.toContain("sentinel-");
      expect(storeArtifact).not.toHaveBeenCalled();
      expect([call, reply]).toEqual(original);
    } finally { await adapter.dispose(); }
  });

  test("joins child memory by native identity, never a shared redacted ID or malformed identifier", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const name = "mcp__" + claudeMcpServerName("joko_memory") + "__memory_search";
    const adapter = adapterFor(runtime, { redactValues: ["private-id", "ordinary-id", name] });
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "child-redaction" }), session = binding.nativeSessionId!;
      await adapter.send(textPrompt("Delegate"), active.context);
      const query = runtime.queries[0]!;
      query.push(taskStarted(session, "task", "agent", { taskType: "local_agent", description: "Child" }));
      query.push(childAssistantMessage(session, randomUUID(), "agent", [
        { type: "tool_use", id: "private-id", name, input: { query: "sentinel-private" } },
        { type: "tool_use", id: "ordinary-id", name: "Read", input: { path: "visible" } },
        { type: "tool_use", id: "", name, input: { query: "sentinel-malformed" } }
      ]));
      query.push(childUserToolResult(session, randomUUID(), "agent", "private-id", "sentinel-result", false));
      query.push(childUserToolResult(session, randomUUID(), "agent", "ordinary-id", "ordinary", false));
      query.push(childUserToolResult(session, randomUUID(), "agent", "", "unmatched", false));
      await eventually(() => active.events.some(event => event.type === "subagent_transcript" && event.entry.content === "unmatched"));
      const entries = active.events.filter(event => event.type === "subagent_transcript").map(event => event.entry);
      expect(entries.filter(entry => entry.toolPhase === "start").map(entry => entry.toolInputJson)).toEqual([
        "[private memory payload withheld]", '{"path":"visible"}', "[private memory payload withheld]"
      ]);
      const ends = entries.filter(entry => entry.toolPhase === "end");
      expect(ends[0]?.toolCallId).toBe("[REDACTED]");
      expect(ends[1]?.toolCallId).toBe(ends[0]?.toolCallId);
      expect(ends.map(entry => [entry.toolName, entry.content])).toEqual([
        ["[REDACTED]", "[private memory result withheld]"], ["Read", "ordinary"], ["Tool", "unmatched"]
      ]);
      expect(JSON.stringify(active.events)).not.toContain("sentinel-");
    } finally { await adapter.dispose(); }
  });

  test.each([true, false])("does not attribute overlapping child IDs to either tool when memory starts first: %s", async memoryFirst => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(runtime);
    try {
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const active = contextFor(binding, { operationId: "child-conflict" }), session = binding.nativeSessionId!;
      await adapter.send(textPrompt("Delegate"), active.context);
      const query = runtime.queries[0]!, id = "conflict";
      const memory = "mcp__" + claudeMcpServerName("joko_memory") + "__memory_review";
      query.push(taskStarted(session, "task", "agent", { taskType: "local_agent", description: "Child" }));
      for (const name of memoryFirst ? [memory, "Read"] : ["Read", memory]) {
        query.push(childAssistantMessage(session, randomUUID(), "agent", [{ type: "tool_use", id, name, input: {} }]));
      }
      query.push(childUserToolResult(session, randomUUID(), "agent", id, "sentinel-one", false));
      query.push(childUserToolResult(session, randomUUID(), "agent", id, "sentinel-two", true));
      const results = () => active.events.filter(event => event.type === "subagent_transcript").map(event => event.entry)
        .filter(entry => entry.toolPhase === "end");
      await eventually(() => results().length === 2);
      expect(results().map(entry => [entry.toolName, entry.content, entry.isError])).toEqual([
        ["Tool", "[ambiguous tool result withheld]", false], ["Tool", "[ambiguous tool result withheld]", true]
      ]);
      expect(JSON.stringify(active.events)).not.toContain("sentinel-");
    } finally { await adapter.dispose(); }
  });

  test.each([
    ["zero", 0, 40],
    ["missing", undefined, 40],
    ["authoritative", 100, 100]
  ] as const)("fills a native child notification from its own completed requests (%s)", async (_, reported, expected) => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    try {
      const active = contextFor(binding, { operationId: "native-child-usage" });
      await adapter.send(textPrompt("Inspect the project"), active.context);
      const session = binding.nativeSessionId!;
      const query = runtime.queries[0]!;
      const tool = "original-agent";
      query.push(assistantMessage(session, "parent", [{ type: "tool_use", id: tool, name: "Agent", input: { prompt: "Inspect" } }]));
      const request = (parent: string, id: string, input: number, output: number, close = true) => {
        query.push(childStreamEvent(session, parent, { type: "message_start", message: { id, model: "model-a",
          usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } } }));
        query.push(childStreamEvent(session, parent, { type: "message_delta", usage: { output_tokens: output } }));
        if (close) query.push(childStreamEvent(session, parent, { type: "message_stop" }));
      };
      request(tool, "first", 10, 7);
      request("sibling-agent", "sibling", 900, 88);
      request(tool, "second", 20, 8);
      request(tool, "second", 20, 8);
      request(tool, "broken", 500, -1);
      request(tool, "unfinished", 500, 300, false);
      const notification = taskNotification(session, "child-result", tool, {
        status: "completed", summary: "Done", outputFile: "", totalTokens: reported ?? 0, toolUses: 2, durationMs: 125
      });
      query.push({ ...notification, task_type: "local_agent", ...(reported === undefined ? { usage: undefined } : {}) });
      await eventually(() => active.events.some(event => event.type === "subagent_run" && event.run.state === "completed"));
      const completed = active.events.find(event => event.type === "subagent_run" && event.run.state === "completed");
      expect(completed).toMatchObject({ run: { usage: { totalTokens: expected, accountingIncludedInParent: true,
        ...(reported === undefined ? {} : { toolUses: 2, durationMs: 125 }) } } });
      expect(active.events.filter(event => event.type === "usage")).toHaveLength(0);
    } finally {
      await adapter.closeSession(binding, contextFor(binding).context);
    }
  });

  test.each(["missing", "partial", "complete", "before notification", "different parent", "estimated prompt"])(
    "joins a managed child request once before its original Result (%s)", async mode => {
      const managed = managedProviderFixture();
      const model = "configured-model";
      const receipt = { modelId: model, requestId: "msg-private", requestedAt: 1_750_000_000_000, fastMode: false,
        inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, cacheWrite1hTokens: 1, totalTokens: 18 };
      const read = vi.fn(() => [mode === "estimated prompt" ? { ...receipt, promptEstimate: {
        inputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0
      } } : receipt]);
      const port: ManagedProviderRuntimePort = { ...managed.port, prepare: async owner => {
        const route = await managed.port.prepare(owner);
        return { ...route, activate: async input => ({ ...await route.activate(input), claudeChildRequests: read }) };
      } };
      const runtime = new FakeSdkRuntime({ autoAdmitTurns: true, initialFrameOverrides: { model } });
      const adapter = adapterFor(runtime, { managedProviders: port });
      const binding = await adapter.createSession(createInput({ providerId: "configured-provider", modelId: model }), contextFor().context);
      try {
        const session = binding.nativeSessionId!;
        const turn = contextFor(binding, { operationId: "managed-child-receipts" });
        await adapter.send(textPrompt("Delegate"), { ...turn.context,
          modelSelection: { providerId: "configured-provider", modelId: model } });
        const query = runtime.queries[0]!, tool = "original-tool";
        query.push(assistantMessage(session, "root", [{ type: "tool_use", id: tool, name: "Agent", input: { prompt: "Check" } }]));
        const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 };
        if (mode === "complete") {
          query.push(childStreamEvent(session, tool, { type: "message_start", message: { id: receipt.requestId, model, usage } }));
          query.push(childStreamEvent(session, tool, { type: "message_delta", usage: { output_tokens: 5 } }));
          query.push(childStreamEvent(session, tool, { type: "message_stop" }));
        } else if (mode === "before notification") {
          query.push(taskStarted(session, "original-task", tool, { taskType: "remote_agent", description: "Checking" }));
        } else if (mode !== "missing") {
          const child = childAssistantMessage(session, "fragment", mode === "different parent" ? "sibling" : tool, [], model);
          query.push({ ...child, message: { ...child.message, id: receipt.requestId, usage: mode === "estimated prompt"
            ? { ...usage, input_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } : usage } });
        }
        if (mode !== "before notification") query.push({ ...taskNotification(session, "original-task", tool, {
          status: "completed", summary: "Done", outputFile: "", totalTokens: 0, toolUses: 0, durationMs: 111
        }), task_type: "remote_agent" });
        query.push(assistantMessage(session, "answer", [{ type: "text", text: "Done" }]));
        query.push({ ...resultMessage(session, { result: "Done", totalCostUsd: 0.02 }), modelUsage: {
          [model]: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 2, cacheCreationInputTokens: 1, costUSD: 0.02 }
        } });
        await eventually(() => turn.events.some(event => event.type === "done"));
        expect(read).toHaveBeenCalledWith(session, "original-task");
        const completed = turn.events.find(event => event.type === "subagent_run" && event.run.state === "completed");
        if (mode !== "before notification") expect(completed).toMatchObject({ run: { usage: { totalTokens: mode === "different parent" ? 0 : 18, accountingIncludedInParent: true } } });
        const reports = turn.events.filter(event => event.type === "usage");
        expect(reports).toHaveLength(1);
        const requests = reports[0]!.usage.nativeAccounting?.requests;
        if (mode === "different parent") expect(requests).toBeUndefined();
        else {
          expect(reports[0]!.usage).toMatchObject({ totalTokens: 18, cost: 0.02 });
          expect(requests).toHaveLength(1);
          expect(requests![0]).not.toHaveProperty("promptEstimate");
          expect(requests![0]).toMatchObject({ requestId: receipt.requestId, totalTokens: 18,
            ...(mode === "complete" ? {} : { requestedAt: receipt.requestedAt, cacheWrite1hTokens: 1 }) });
        }
      } finally { await adapter.closeSession(binding, contextFor(binding).context); }
    });

  test("publishes buffered native child messages before the first task notification closes the transcript", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "native-child-before-notification" });
    await adapter.send(textPrompt("Inspect the project"), active.context);
    const nativeSessionId = binding.nativeSessionId!;
    const query = runtime.queries[0]!;
    const toolId = "agent-child-before-notification";
    query.push(assistantMessage(nativeSessionId, "parent-delegation", [{ type: "tool_use", id: toolId, name: "Agent", input: { prompt: "Inspect" } }]));
    query.push(childAssistantMessage(nativeSessionId, "child-incomplete", toolId, [
      { type: "tool_use", name: "Read", id: "child-call", input: { __unparsedToolInput: "discarded child fragment" } }
    ], "child-model"));
    query.push(childUserToolResult(nativeSessionId, "invalid-child-input", toolId, "child-call",
      "InputValidationError: discarded child fragment could not be parsed as JSON", true));
    query.push(childAssistantMessage(nativeSessionId, "buffered-child-answer", toolId, [{ type: "text", text: "Child answer" }], "child-model"));
    query.push({ ...taskNotification(nativeSessionId, "native-child-result", toolId, {
      status: "completed", summary: "Child finished", outputFile: "", totalTokens: 1, toolUses: 0, durationMs: 1
    }), task_type: "local_agent" });

    await eventually(() => active.events.some((event) => event.type === "subagent_transcript" && event.entry.role === "system"));
    const transcript = active.events.filter((event) => event.type === "subagent_transcript").map((event) => event.entry);
    expect(transcript.map((entry) => entry.role)).toEqual(["parent", "subagent", "system"]);
    expect(transcript[1]?.content).toBe("Child answer");
    expect(JSON.stringify(active.events)).not.toContain("discarded child fragment");
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test.each([
    ["local_agent", true],
    ["local_workflow", true],
    ["local_bash", false],
    ["remote_agent", false]
  ] as const)("stops only model-backed native work before abort for %s", async (taskType, stopped) => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: `abort-${taskType}` });
    await adapter.send(textPrompt("start work"), active.context);
    const query = runtime.queries[0]!;
    const toolUseId = `tool-${taskType}`;
    query.push(assistantMessage(binding.nativeSessionId!, `assistant-${taskType}`, [{
      type: "tool_use",
      id: toolUseId,
      name: taskType === "local_agent" ? "Agent" : "Bash",
      input: {}
    }]));
    query.push(taskStarted(binding.nativeSessionId!, `task-${taskType}`, toolUseId, {
      taskType,
      description: taskType
    }));
    await eventually(() => active.events.some((event) => event.type === "background_task"));

    await adapter.abort(active.context);

    expect(query.stopTaskCalls).toEqual(stopped ? [`task-${taskType}`] : []);
    expect(query.interruptCalls).toBe(1);
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("confirms an async managed wake-task stop before its foreground Result without waiting for a provider echo", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({
      autoAdmitTurns: true,
      initialFrameOverrides: { model: "configured-model", effort: "low" }
    });
    const adapter = adapterFor(runtime, {
      managedProviders: managed.port,
      resolveSubagentModel: () => "compatible-model"
    });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider",
      modelId: "configured-model",
      effort: "low"
    }), contextFor().context);
    const active = contextFor(binding, { operationId: "stop-awaiting-native-task" });
    const managedContext = {
      ...active.context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    };
    await adapter.send(textPrompt("start delegated work"), managedContext);
    const query = runtime.queries[0]!;
    const delegate = query.params.options.managedAgentTool;
    if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
    await expect(delegate({
      description: "Inspector",
      prompt: "Inspect until stopped.",
      subagent_type: "general-purpose",
      run_in_background: true
    }, { toolUseId: "wake-tool-without-stop-echo", signal: new AbortController().signal }))
      .resolves.toMatchObject({ text: expect.stringContaining("managed-agent-") });
    expect(managed.subtaskActivations[0]!.release).not.toHaveBeenCalled();
    await eventually(() => active.events.some((event) => event.type === "background_task"));
    const publicTaskId = active.events.find((event): event is Extract<EventPayload, { type: "background_task" }> =>
      event.type === "background_task")!.taskId;

    await adapter.controlSubagent({
      runId: publicTaskId,
      childId: `${publicTaskId}:child`,
      action: "stop"
    }, managedContext);

    expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce();
    query.push(resultMessage(binding.nativeSessionId!, { result: "Delegated work stopped", totalCostUsd: 0.1 }));
    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(runtime.queries[1]!.interruptCalls).toBe(1);
    expect(query.stopTaskCalls).toEqual([]);
    expect(active.events.filter((event) => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);
    expect(active.events.filter((event): event is Extract<EventPayload, { type: "background_task" }> =>
      event.type === "background_task" && event.taskId === publicTaskId).at(-1)).toMatchObject({ state: "aborted" });
    await adapter.cancelBackgroundTask(active.context, publicTaskId);
    expect(runtime.queries[1]!.interruptCalls).toBe(1);
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("globally interrupts every managed child after synchronously revoking its exact HTTP leases", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({
      autoAdmitTurns: true,
      initialFrameOverrides: { model: "configured-model", effort: "low" }
    });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider",
      modelId: "configured-model",
      effort: "low"
    }), contextFor().context);
    const active = contextFor(binding, { operationId: "abort-managed-child" });
    const managedContext = {
      ...active.context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    };
    await adapter.send(textPrompt("delegate and stop everything"), managedContext);
    const parent = runtime.queries[0]!;
    const delegate = parent.params.options.managedAgentTool;
    if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
    await expect(delegate({
      description: "Long child",
      prompt: "Continue until globally stopped.",
      model: "second-model",
      run_in_background: true
    }, { toolUseId: "global-managed-stop", signal: new AbortController().signal }))
      .resolves.toMatchObject({ text: expect.stringContaining("managed-agent-") });
    const child = runtime.queries[1]!;
    let confirmChildStop!: () => void;
    child.interruptHandler = () => new Promise((resolvePromise) => {
      confirmChildStop = () => resolvePromise({ still_queued: [] });
    });

    const stopping = adapter.abort(managedContext);
    expect(managed.activations[0]!.release).toHaveBeenCalledOnce();
    expect(managed.subtaskActivations[0]!.release).toHaveBeenCalledOnce();
    expect(() => managed.subtaskActivations[0]!.input.assertCurrent()).toThrow();
    await vi.waitFor(() => expect(confirmChildStop).toBeTypeOf("function"));
    confirmChildStop();
    await stopping;

    expect(child.interruptCalls).toBe(1);
    expect(parent.stopTaskCalls).toEqual([]);
    parent.push(resultMessage(binding.nativeSessionId!, {
      result: "",
      totalCostUsd: 0,
      terminalReason: "aborted_tools"
    }));
    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(active.events.at(-1)).toEqual({ type: "done", outcome: "aborted" });
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("routes a projected nested native task stop back to its child's original SDK task identity", async () => {
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({
      autoAdmitTurns: true,
      initialFrameOverrides: { model: "configured-model", effort: "low" }
    });
    const adapter = adapterFor(runtime, { managedProviders: managed.port });
    const binding = await adapter.createSession(createInput({
      providerId: "configured-provider",
      modelId: "configured-model",
      effort: "low"
    }), contextFor().context);
    const active = contextFor(binding, { operationId: "nested-native-stop" });
    const managedContext = {
      ...active.context,
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    };
    await adapter.send(textPrompt("delegate nested work"), managedContext);
    const parent = runtime.queries[0]!;
    const delegate = parent.params.options.managedAgentTool;
    if (delegate === undefined) throw new Error("Expected the managed Agent replacement.");
    const delegated = delegate({
      description: "Nested task owner",
      prompt: "Start nested native work.",
      subagent_type: "general-purpose",
      model: "second-model"
    }, { toolUseId: "nested-native-owner", signal: new AbortController().signal });
    await vi.waitFor(() => expect(runtime.queries).toHaveLength(2));
    const child = runtime.queries[1]!;
    const childAssistant = assistantMessage(child.params.options.sessionId!, "nested-native-assistant", [{
      type: "tool_use",
      id: "nested-native-tool",
      name: "Agent",
      input: { prompt: "nested" }
    }]);
    child.push({ ...childAssistant, message: { ...childAssistant.message, model: "second-model" } });
    child.push(taskStarted(child.params.options.sessionId!, "child-native-raw", "nested-native-tool", {
      taskType: "local_agent",
      description: "Nested native task"
    }));
    await eventually(() => active.events.some((event) => event.type === "subagent_run"
      && event.run.title === "Nested native task"));
    const nested = active.events.find((event): event is Extract<EventPayload, { type: "subagent_run" }> =>
      event.type === "subagent_run" && event.run.title === "Nested native task")!;

    await adapter.controlSubagent({
      runId: nested.run.id,
      childId: `${nested.run.id}:child`,
      action: "stop"
    }, managedContext);

    expect(child.stopTaskCalls).toEqual(["child-native-raw"]);
    expect(parent.stopTaskCalls).toEqual([]);
    child.push(resultMessage(child.params.options.sessionId!, {
      result: "Nested child completed.",
      totalCostUsd: 0
    }));
    await expect(delegated).resolves.toEqual({ text: "Nested child completed." });
    parent.push(resultMessage(binding.nativeSessionId!, { result: "Parent completed.", totalCostUsd: 0 }));
    await eventually(() => active.events.some((event) => event.type === "done"));
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test.each([false, true])("settles a completed workflow without an automatic continuation (notification before result: %s)", async (earlyNotification) => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime, { nativeContinuationGraceMs: 10 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "missing-workflow-continuation" });
    await adapter.send(textPrompt("run workflow"), active.context);
    const query = runtime.queries[0]!;
    const rawTaskId = "workflow-without-continuation";
    const toolUseId = "workflow-tool";
    query.push(assistantMessage(binding.nativeSessionId!, "workflow-parent-tool", [{
      type: "tool_use",
      id: toolUseId,
      name: "Bash",
      input: { command: "workflow" }
    }]));
    query.push(taskStarted(binding.nativeSessionId!, rawTaskId, toolUseId, {
      taskType: "local_workflow",
      description: "Workflow"
    }));
    const notification = taskNotification(binding.nativeSessionId!, rawTaskId, toolUseId, {
      status: "completed",
      summary: "Workflow completed",
      outputFile: "C:\\private\\workflow.txt",
      totalTokens: 20,
      toolUses: 1,
      durationMs: 200
    });
    if (earlyNotification) query.push(notification);
    query.push(resultMessage(binding.nativeSessionId!, { result: "Workflow is running", totalCostUsd: 0.1 }));
    if (!earlyNotification) {
      await eventually(() => active.events.some((event) => event.type === "usage"));
      expect(active.events.some((event) => event.type === "done")).toBe(false);
      query.push(notification);
    }

    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(active.events.filter((event) => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("globally stops an awaiting workflow and closes the product turn as aborted", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "abort-awaiting-workflow" });
    await adapter.send(textPrompt("start a workflow"), active.context);
    const query = runtime.queries[0]!;
    const rawTaskId = "workflow-stopped-globally";
    const toolUseId = "workflow-global-tool";
    query.push(taskStarted(binding.nativeSessionId!, rawTaskId, toolUseId, {
      taskType: "local_workflow",
      description: "Long workflow"
    }));
    query.push(resultMessage(binding.nativeSessionId!, { result: "Workflow is still running", totalCostUsd: 0.1 }));
    await eventually(() => active.events.some((event) => event.type === "usage"));
    expect(active.events.some((event) => event.type === "done")).toBe(false);

    let confirmInterrupt!: (receipt: { readonly still_queued: readonly string[] }) => void;
    query.interruptHandler = async () => new Promise(resolve => { confirmInterrupt = resolve; });
    const stopping = adapter.abort(active.context);
    await eventually(() => query.interruptCalls === 1);
    query.push(assistantMessage(binding.nativeSessionId!, "late-workflow-frame", [{ type: "text", text: "Buffered continuation" }]));
    query.push(resultMessage(binding.nativeSessionId!, { result: "Late reply", totalCostUsd: 0.1 }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(active.events.some(event => event.type === "done")).toBe(false);
    confirmInterrupt({ still_queued: [] });
    await stopping;

    expect(query.stopTaskCalls).toEqual([rawTaskId]);
    expect(query.interruptCalls).toBe(1);
    expect(active.events.filter((event) => event.type === "done")).toEqual([{ type: "done", outcome: "aborted" }]);
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("measures parent-only generation time when a child stream is present", async () => {
    const ticks = [100, 200];
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime, { now: () => ticks.shift() ?? 200 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "parent-generation-only" });
    await adapter.send(textPrompt("measure"), active.context);
    const query = runtime.queries[0]!;
    query.push(streamEvent(binding.nativeSessionId!, {
      type: "message_start",
      message: {
        id: "message-parent-stream",
        usage: {
          input_tokens: 11,
          output_tokens: 0,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 2
        }
      }
    }));
    query.push(streamEvent(binding.nativeSessionId!, {
      type: "message_delta",
      usage: { output_tokens: 7 }
    }));
    query.push(streamEvent(binding.nativeSessionId!, { type: "message_stop" }));
    query.push(childStreamEvent(binding.nativeSessionId!, "unmapped-agent-tool", {
      type: "message_start",
      message: { id: "child-stream", usage: { input_tokens: 100, output_tokens: 0 } }
    }));
    query.push(assistantMessage(binding.nativeSessionId!, "parent-stream", [{ type: "text", text: "parent" }]));
    query.push(resultMessage(binding.nativeSessionId!, { result: "parent", totalCostUsd: 1 }));

    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(active.events.find((event) => event.type === "message_complete")).toMatchObject({
      type: "message_complete",
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        totalTokens: 23,
        cost: 0
      },
      generationDurationMs: 100,
      generationReliable: true
    });
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test.each([
    ["missing origin", { origin: null }],
    ["non-human origin", { origin: { kind: "peer", from: "another-session" } }],
    ["missing user UUID", { origin: { kind: "human" }, user_message_uuid: null }],
    ["mismatched user UUID", { origin: { kind: "human" }, user_message_uuid: randomUUID() }]
  ])("fails closed when a Result has %s", async (_label, ownership) => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: `ownership-${_label}` });
    await adapter.send(textPrompt("owned turn"), active.context);
    const query = runtime.queries[0]!;

    query.push({
      ...resultMessage(binding.nativeSessionId!, { result: "must not project", totalCostUsd: 0 }),
      ...ownership
    });

    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(active.events).toContainEqual(expect.objectContaining({
      type: "error",
      error: expect.objectContaining({ code: "NATIVE_TURN_OWNERSHIP_GAP" }),
      terminal: true
    }));
    expect(active.events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "failed" }
    ]);
    expect(query.closeCalls).toBe(1);
  });

  test("emits one terminal boundary when the native stream repeats a Result", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "duplicate-result" });
    await adapter.send(textPrompt("once"), active.context);
    const query = runtime.queries[0]!;
    const result = resultMessage(binding.nativeSessionId!, { result: "once", totalCostUsd: 0 });

    query.push(result);
    query.push({ ...result, uuid: randomUUID() });

    await eventually(() => active.events.some((event) => event.type === "done"));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    expect(active.events.filter((event) => event.type === "done")).toHaveLength(1);
    expect(active.events.filter((event) => event.type === "message_complete")).toHaveLength(1);
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("rejects an unknown future permission mode before admitting turn output", async () => {
    const runtime = new FakeSdkRuntime({ initialPermissionMode: "future-mode" });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "unknown-permission-mode" });

    await expect(adapter.send(textPrompt("must fail closed"), active.context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_DISPATCH_UNKNOWN", stateMayHaveChanged: true }
    });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.receivedInputs).toHaveLength(1);
    expect(runtime.queries[0]!.params.options.abortController.signal.aborted).toBe(true);
    expect(active.events).toEqual([]);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    expect(runtime.queries[0]!.interruptCalls).toBe(0);
    await adapter.dispose();
  });

  test("bounds prompt and streamed content retained by the Adapter", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    await expect(adapter.send(
      textPrompt("x".repeat(1024 * 1024 + 1)),
      contextFor(binding, { operationId: "oversized-input" }).context
    )).rejects.toMatchObject({ publicError: { code: "PROMPT_TOO_LARGE" } });
    const active = contextFor(binding, { operationId: "bounded-stream" });
    await adapter.send(textPrompt("bounded"), active.context);
    const query = runtime.queries[0]!;
    query.push(streamEvent(binding.nativeSessionId!, { type: "message_start", message: { id: "bounded" } }));
    query.push(streamEvent(binding.nativeSessionId!, {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" }
    }));
    query.push(streamEvent(binding.nativeSessionId!, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "z".repeat(128 * 1024) }
    }));
    query.push(streamEvent(binding.nativeSessionId!, { type: "content_block_stop", index: 0 }));
    query.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));

    await eventually(() => active.events.some((event) => event.type === "done"));
    const delta = active.events.find((event) => event.type === "text_delta");
    expect(delta).toMatchObject({ type: "text_delta" });
    expect(delta?.type === "text_delta" ? delta.delta.length : 0).toBeLessThanOrEqual(64 * 1024);
    expect(delta?.type === "text_delta" ? delta.delta : "").toContain("[Truncated]");
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test.each([false, true])("publishes ordinary prose before a Claude block stops (stream ends early=%s)", async interrupted => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "live-prose" });
    await adapter.send(textPrompt("Report the sample counts"), active.context);
    const query = runtime.queries[0]!;
    const nativeId = binding.nativeSessionId!;
    const publishedText = () => active.events.flatMap(event => event.type === "text_delta" ? [event.delta] : []).join("");
    query.push(streamEvent(nativeId, { type: "message_start", message: { id: "prose" } }));
    query.push(streamEvent(nativeId, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
    query.push(streamEvent(nativeId, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The sample " } }));
    await eventually(() => publishedText() === "The sample ");
    query.push(streamEvent(nativeId, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "counts are 17, 24, and 31." } }));
    await eventually(() => publishedText() === "The sample counts are 17, 24, and ");

    if (interrupted) {
      query.close();
    } else {
      query.push(streamEvent(nativeId, { type: "content_block_stop", index: 0 }));
      query.push(resultMessage(nativeId, { result: "The sample counts are 17, 24, and 31.", totalCostUsd: 0 }));
    }
    await eventually(() => active.events.some(event => event.type === "done"));
    expect(publishedText()).toBe("The sample counts are 17, 24, and 31.");
    expect(active.events.filter(event => event.type === "message_complete")).toHaveLength(interrupted ? 0 : 1);
    expect(active.events.at(-1)).toEqual({ type: "done", outcome: interrupted ? "failed" : "completed" });
    await adapter.dispose();
  });

  test.each([
    { fragments: ["Example ", "sensitive ", "pair. "], secret: "sensitive pair", redacted: "Example [REDACTED]. " },
    { fragments: ["Example Bear", "er \t", "abcdefghijklmnop "], secret: "unused", redacted: "Example Bearer \t[REDACTED] " }
  ])("keeps a potentially sensitive split phrase private until full Claude block projection", ({ fragments, secret, redacted }) => {
    const buffer = new PartialMessageBuffer("fixture");
    const projection = new SafeProjection([], () => [secret]);
    const live = fragments.flatMap(text => {
      const delta = buffer.accept({ event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } }, projection);
      return delta === undefined ? [] : [delta.delta];
    });
    expect(live).toEqual(["Example "]);
    expect(buffer.interruptedPlainText(projection)).toEqual([]);
    const tail = buffer.accept({ event: { type: "content_block_stop", index: 0 } }, projection);
    expect(live.join("") + tail?.delta).toBe(redacted);
  });

  test("retires a native stream that exceeds the per-message content-block limit", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "event-limit" });
    await adapter.send(textPrompt("many blocks"), active.context);
    const query = runtime.queries[0]!;
    query.push(assistantMessage(
      binding.nativeSessionId!,
      "too-many-blocks",
      Array.from({ length: 257 }, () => ({ type: "text", text: "x" }))
    ));

    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(active.events).toContainEqual(expect.objectContaining({
      type: "error",
      error: expect.objectContaining({ code: "NATIVE_EVENT_LIMIT_EXCEEDED" })
    }));
    expect(query.closeCalls).toBe(1);
  });

  test("fails an unprovable resume as a continuity gap without starting fresh", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const nativeSessionId = randomUUID();
    const binding: NativeSessionBinding = {
      opaqueRef: `claude-code:session:${nativeSessionId}`,
      nativeSessionId,
      generation: 1
    };

    await expect(adapter.resumeSession(binding, contextFor(binding).context)).rejects.toMatchObject({
      publicError: {
        code: "NATIVE_SESSION_CONTINUITY_GAP",
        stateMayHaveChanged: false
      }
    });
    expect(runtime.queries).toHaveLength(0);
  });

  test("attaches with safe resume options without applying new-task model or permission defaults", async () => {
    const nativeSessionId = randomUUID();
    const runtime = new FakeSdkRuntime();
    runtime.sessions.set(nativeSessionId, sessionInfo(nativeSessionId));
    const adapter = adapterFor(runtime);
    const untrustedTarget = { ...target, trusted: false };
    const creation = contextFor(undefined, { target: untrustedTarget }).context;

    const binding = await adapter.createSession(createInput({
      target: untrustedTarget,
      nativeStart: { kind: "attach", nativeReference: `claude-code:session:${nativeSessionId}` },
      providerId: "stale-provider",
      modelId: "stale-model",
      effort: "stale-effort",
      fastMode: true,
      permissionMode: "bypassPermissions",
      appendSystemPrompt: "must not change an existing native task"
    }), {
      ...creation,
      appendSystemPrompt: "must also be ignored while attaching"
    });

    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.params.options).toMatchObject({
      resume: nativeSessionId,
      permissionMode: "default"
    });
    expect(runtime.queries[0]!.params.options.model).toBeUndefined();
    expect(runtime.queries[0]!.params.options.effort).toBeUndefined();
    expect(runtime.queries[0]!.params.options.systemPrompt.append).toBeUndefined();
    const state = await adapter.inspectSession(binding, { ...creation, binding });
    expect(state).toMatchObject({
      providerId: "claude-code",
      permissionMode: "ask",
      fastMode: false
    });
    expect(state.modelId).toBeUndefined();
    expect(state.effort).toBeUndefined();
    await adapter.closeSession(binding, { ...creation, binding });
  });

  test("uses resume only and rejects a mismatched per-turn system/init identity", async () => {
    const nativeSessionId = randomUUID();
    const runtime = new FakeSdkRuntime({ initialSessionIdOverride: randomUUID() });
    runtime.sessions.set(nativeSessionId, sessionInfo(nativeSessionId));
    const adapter = adapterFor(runtime);
    const binding: NativeSessionBinding = {
      opaqueRef: `claude-code:session:${nativeSessionId}`,
      nativeSessionId,
      generation: 1
    };

    await expect(adapter.resumeSession(binding, contextFor(binding).context)).resolves.toMatchObject({
      binding
    });
    const turn = contextFor(binding, { operationId: "mismatched-resume-init" });
    await expect(adapter.send(
      textPrompt("prove the resumed identity"),
      turn.context
    )).rejects.toMatchObject({
      publicError: { code: "NATIVE_DISPATCH_UNKNOWN", stateMayHaveChanged: true }
    });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.params.options.resume).toBe(nativeSessionId);
    expect(runtime.queries[0]!.params.options.sessionId).toBeUndefined();
    expect(runtime.queries[0]!.receivedInputs).toHaveLength(1);
    expect(runtime.queries[0]!.params.options.abortController.signal.aborted).toBe(true);
    expect(runtime.queries[0]!.closeCalls).toBe(1);
    expect(runtime.queries[0]!.interruptCalls).toBe(0);
    expect(turn.events).toEqual([]);
    await adapter.dispose();
  });

  test("marks consumed-but-unconfirmed dispatch admission as stateMayHaveChanged", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: false });
    const adapter = adapterFor(runtime, { admissionTimeoutMs: 25 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const query = runtime.queries[0]!;

    await expect(adapter.send(textPrompt("uncertain"), contextFor(binding, { operationId: "uncertain" }).context))
      .rejects.toMatchObject({
        publicError: {
          code: "NATIVE_DISPATCH_UNKNOWN",
          stateMayHaveChanged: true
        }
      });
    expect(query.receivedInputs).toHaveLength(1);
    expect(query.params.options.abortController.signal.aborted).toBe(true);
    expect(query.closeCalls).toBe(1);
    expect(query.interruptCalls).toBe(0);
  });

  test("keeps consumed dispatch unknown when an admission-time stream error claims native state is unchanged", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: false });
    const adapter = adapterFor(runtime, { admissionTimeoutMs: 1_000 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const query = runtime.queries[0]!;

    const sending = adapter.send(
      textPrompt("consumed before the stream identity failed"),
      contextFor(binding, { operationId: "consumed-before-false-state-stream-error" }).context
    );
    await vi.waitFor(() => expect(query.receivedInputs).toHaveLength(1));
    query.push(systemInit(randomUUID()));

    await expect(sending).rejects.toMatchObject({
      publicError: {
        code: "NATIVE_DISPATCH_UNKNOWN",
        stateMayHaveChanged: true
      }
    });
    expect(query.receivedInputs).toHaveLength(1);
    expect(query.params.options.abortController.signal.aborted).toBe(true);
    expect(query.closeCalls).toBe(1);
    expect(query.interruptCalls).toBe(0);
  });

  test("preserves a typed stream failure when the SDK has not consumed the native prompt", async () => {
    const runtime = new FakeSdkRuntime({ deferInputConsumption: true });
    const adapter = adapterFor(runtime, { admissionTimeoutMs: 1_000 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const turn = contextFor(binding, { operationId: "typed-before-native-consumption" });
    const query = runtime.queries[0]!;

    const sending = adapter.send(textPrompt("not consumed"), turn.context);
    const rejected = expect(sending).rejects.toMatchObject({
      publicError: {
        code: "NATIVE_SESSION_CONTINUITY_GAP",
        stateMayHaveChanged: false
      }
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    query.push(systemInit(randomUUID()));

    await rejected;
    expect(runtime.queries).toHaveLength(1);
    expect(query.receivedInputs).toEqual([]);
    expect(query.params.options.abortController.signal.aborted).toBe(true);
    expect(query.closeCalls).toBe(1);
    expect(query.interruptCalls).toBe(0);
    expect(turn.events).toEqual([]);
    await adapter.dispose();
  });

  test("resumes the Host's previous binding into the exact next product generation", async () => {
    const nativeSessionId = randomUUID();
    const runtime = new FakeSdkRuntime();
    runtime.sessions.set(nativeSessionId, sessionInfo(nativeSessionId));
    const adapter = adapterFor(runtime);
    const previousBinding: NativeSessionBinding = {
      opaqueRef: `claude-code:session:${nativeSessionId}`,
      nativeSessionId,
      generation: 1
    };
    const currentBinding = { ...previousBinding, generation: 2 };
    const current = {
      ...contextFor(currentBinding, { generation: 2 }).context,
      appendSystemPrompt: "Preserve this immutable runtime launch policy."
    };

    await expect(adapter.resumeSession(previousBinding, current)).resolves.toMatchObject({
      binding: currentBinding
    });
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.params.options.resume).toBe(nativeSessionId);
    expect(runtime.queries[0]!.params.options.sessionId).toBeUndefined();
    expect(runtime.queries[0]!.params.options.systemPrompt.append)
      .toBe("Preserve this immutable runtime launch policy.");

    await adapter.closeSession(currentBinding, current);
    const skippedGenerationBinding = { ...previousBinding, generation: 3 };
    await expect(adapter.resumeSession(
      previousBinding,
      contextFor(skippedGenerationBinding, { generation: 3 }).context
    )).rejects.toMatchObject({ publicError: { code: "SESSION_GENERATION_MISMATCH" } });
    expect(runtime.queries).toHaveLength(1);
  });

  test("rejects a next-generation resume when the current binding changes native identity", async () => {
    const nativeSessionId = randomUUID();
    const runtime = new FakeSdkRuntime();
    runtime.sessions.set(nativeSessionId, sessionInfo(nativeSessionId));
    const adapter = adapterFor(runtime);
    const previousBinding: NativeSessionBinding = {
      opaqueRef: `claude-code:session:${nativeSessionId}`,
      nativeSessionId,
      generation: 1
    };
    const otherNativeSessionId = randomUUID();
    const forgedCurrentBinding: NativeSessionBinding = {
      opaqueRef: `claude-code:session:${otherNativeSessionId}`,
      nativeSessionId: otherNativeSessionId,
      generation: 2
    };

    await expect(adapter.resumeSession(
      previousBinding,
      contextFor(forgedCurrentBinding, { generation: 2 }).context
    )).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP" } });
    expect(runtime.queries).toHaveLength(0);
  });

  test("rejects a next-generation resume whose native metadata belongs to another Target", async () => {
    const nativeSessionId = randomUUID();
    const runtime = new FakeSdkRuntime();
    runtime.sessions.set(nativeSessionId, {
      ...sessionInfo(nativeSessionId),
      cwd: `${process.cwd()}-other`
    });
    const adapter = adapterFor(runtime);
    const previousBinding: NativeSessionBinding = {
      opaqueRef: `claude-code:session:${nativeSessionId}`,
      nativeSessionId,
      generation: 1
    };
    const currentBinding = { ...previousBinding, generation: 2 };

    await expect(adapter.resumeSession(
      previousBinding,
      contextFor(currentBinding, { generation: 2 }).context
    )).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP" } });
    expect(runtime.queries).toHaveLength(0);
  });

  test("discovers only bounded native Sessions proven to belong to the exact Target", async () => {
    const runtime = new FakeSdkRuntime();
    const firstId = randomUUID();
    const secondId = randomUUID();
    runtime.sessions.set(firstId, {
      ...sessionInfo(firstId),
      summary: "older",
      lastModified: 10
    });
    runtime.sessions.set(secondId, {
      ...sessionInfo(secondId),
      customTitle: "newer",
      lastModified: 20
    });
    runtime.sessions.set(randomUUID(), {
      ...sessionInfo(randomUUID()),
      cwd: `${process.cwd()}-other`,
      lastModified: 30
    });
    runtime.sessions.set("invalid", {
      ...sessionInfo("invalid"),
      lastModified: 40
    });
    const adapter = adapterFor(runtime, { maximumDiscoveredSessions: 4 });

    const candidates = await adapter.listNativeSessions(target);

    expect(runtime.listOptions).toEqual([{
      dir: process.cwd(),
      limit: 4,
      offset: 0,
      includeWorktrees: false,
      includeProgrammatic: true
    }]);
    expect(candidates).toEqual([
      expect.objectContaining({ nativeSessionId: secondId, name: "newer", modifiedAt: 20 }),
      expect.objectContaining({ nativeSessionId: firstId, name: "older", modifiedAt: 10 })
    ]);
    expect(candidates.every((candidate) => candidate.workspaceRoot === process.cwd())).toBe(true);
  });

  test("projects bounded public SDK history with stable lineage, redaction, and typed placeholders", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { redactValues: ["history-secret"] });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const nativeSessionId = binding.nativeSessionId!;
    const userId = randomUUID();
    const assistantId = randomUUID();
    const childAssistantId = randomUUID();
    const toolResultId = randomUUID();
    const systemId = randomUUID();
    runtime.messages.set(nativeSessionId, [
      historyMessage("user", userId, nativeSessionId, {
        role: "user",
        content: [{ type: "text", text: "question history-secret" }]
      }),
      historyMessage("assistant", assistantId, nativeSessionId, {
        role: "assistant",
        content: [
          { type: "text", text: "answer history-secret" },
          { type: "thinking", thinking: "reason history-secret" },
          { type: "redacted_thinking", data: "must-not-project" },
          { type: "tool_use", id: "tool-history", name: "Read", input: { path: "history-secret" } }
        ]
      }),
      {
        ...historyMessage("assistant", childAssistantId, nativeSessionId, {
          role: "assistant",
          content: [{ type: "text", text: "child-only-history" }]
        }),
        parent_tool_use_id: "tool-history"
      },
      historyMessage("user", toolResultId, nativeSessionId, {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "tool-history",
          content: "output history-secret",
          is_error: false
        }]
      }),
      historyMessage("system", systemId, nativeSessionId, { raw: "history-secret" })
    ]);
    const bound = contextFor(binding).context;

    const first = await adapter.getNativeHistoryProjection(bound);
    const second = await adapter.getNativeHistoryProjection(bound);

    expect(first).toEqual(second);
    expect(runtime.messageOptions[0]).toEqual({
      sessionId: nativeSessionId,
      options: {
        dir: process.cwd(),
        limit: 10_001,
        offset: 0,
        includeSystemMessages: true
      }
    });
    expect(runtime.messageOptions).toHaveLength(2);
    expect(first.activeEntryId).toBe(systemId);
    expect(first.activeLineage).toEqual([
      { entryId: userId },
      { entryId: assistantId, parentEntryId: userId },
      { entryId: toolResultId, parentEntryId: assistantId },
      { entryId: systemId, parentEntryId: toolResultId }
    ]);
    expect(first.events.map((event) => event.payload.type)).toEqual([
      "message_complete",
      "text_delta",
      "thinking_delta",
      "tool_start",
      "message_complete",
      "tool_result",
      "status"
    ]);
    expect(first.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        nativeEntryId: toolResultId,
        payload: expect.objectContaining({
          type: "tool_result",
          callId: "tool-history",
          name: "Read",
          output: "output [REDACTED]"
        })
      }),
      expect.objectContaining({
        nativeEntryId: systemId,
        payload: {
          type: "status",
          key: "claude-code.history.system",
          text: "Native system event preserved."
        }
      })
    ]));
    expect(JSON.stringify(first)).not.toContain("history-secret");
    expect(JSON.stringify(first)).not.toContain("must-not-project");
    expect(JSON.stringify(first)).not.toContain("child-only-history");
    await adapter.closeSession(binding, bound);
  });

  test("fails native history closed across generation, Target, session identity, and bounds", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const nativeSessionId = binding.nativeSessionId!;
    const valid = historyMessage("user", randomUUID(), nativeSessionId, {
      role: "user",
      content: "bounded"
    });
    runtime.messages.set(nativeSessionId, [{ ...valid, session_id: randomUUID() }]);

    await expect(adapter.getNativeHistoryProjection(contextFor(binding).context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP" }
    });
    await expect(adapter.getNativeHistoryProjection(contextFor(binding, { generation: 2 }).context)).rejects.toMatchObject({
      publicError: { code: "BACKEND_GENERATION_MISMATCH" }
    });

    runtime.sessions.set(nativeSessionId, { ...sessionInfo(nativeSessionId), cwd: `${process.cwd()}-other` });
    await expect(adapter.getNativeHistoryProjection(contextFor(binding).context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP" }
    });

    runtime.sessions.set(nativeSessionId, sessionInfo(nativeSessionId));
    // An SDK response larger than the requested page violates the Reader contract.
    runtime.messages.set(nativeSessionId, Array.from({ length: 10_002 }, () => valid));
    await expect(adapter.getNativeHistoryProjection(contextFor(binding).context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_HISTORY_LIMIT_EXCEEDED" }
    });
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test.each(["overlap", "source mtime"] as const)("rejects a long local history when its %s changes during the read", async (changed) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const context = contextFor(binding).context;
    const nativeId = binding.nativeSessionId!;
    const source = sessionInfo(nativeId);
    const messages = Array.from({ length: 10_001 }, (_, index) => historyMessage("user",
      `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`, nativeId, { role: "user", content: `message ${index}` }));
    runtime.sessions.set(nativeId, source);
    vi.spyOn(runtime, "getSessionMessages").mockImplementation(async (_id, options) => {
      if (options.offset === 0) return messages;
      expect(options.offset).toBe(10_000);
      const last = messages.at(-1)!;
      if (changed === "overlap") return [{ ...last, message: { role: "user", content: "replaced message" } }];
      runtime.sessions.set(nativeId, { ...source, lastModified: source.lastModified + 1 });
      return [last];
    });
    try {
      await expect(adapter.getNativeHistoryProjection(context)).rejects.toMatchObject({
        publicError: { code: "NATIVE_HISTORY_READ_FAILED", retryable: true, stateMayHaveChanged: false }
      });
    } finally {
      await adapter.closeSession(binding, context);
    }
  });

  test("requires a trusted Target for every full-access entry point", async () => {
    const untrustedTarget = { ...target, trusted: false };
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);

    await expect(adapter.createSession(
      createInput({ target: untrustedTarget, permissionMode: "bypassPermissions" }),
      contextFor(undefined, { target: untrustedTarget }).context
    )).rejects.toMatchObject({
      publicError: { code: "CLAUDE_CODE_FULL_ACCESS_REQUIRES_TRUST" }
    });
    expect(runtime.queries).toHaveLength(0);

    const binding = await adapter.createSession(
      createInput({ target: untrustedTarget }),
      contextFor(undefined, { target: untrustedTarget }).context
    );
    const query = runtime.queries[0]!;
    await expect(adapter.setPermissionMode(
      "bypassPermissions",
      contextFor(binding, { target: untrustedTarget }).context
    )).rejects.toMatchObject({
      publicError: { code: "CLAUDE_CODE_FULL_ACCESS_REQUIRES_TRUST" }
    });
    expect(query.permissionCalls).toEqual([]);

    const active = contextFor(binding, {
      operationId: "untrusted-permission-suggestion",
      target: untrustedTarget,
      requestInteraction: async () => ({ kind: "selected", value: "allow_for_session" })
    });
    await adapter.send(textPrompt("request a scoped permission"), active.context);
    const permission = await query.params.options.canUseTool(
      "Bash",
      { command: "pnpm test" },
      {
        ...permissionOptions("untrusted-full-access-suggestion", "untrusted-tool"),
        suggestions: [
          { type: "setMode", mode: "bypassPermissions", destination: "session" },
          { type: "setMode", mode: "acceptEdits", destination: "session" },
          { type: "setMode", mode: "dontAsk", destination: "session" },
          { type: "setMode", mode: "plan", destination: "session" },
          { type: "addDirectories", directories: [process.cwd()], destination: "session" },
          { type: "addRules", rules: [], behavior: "allow", destination: "session" }
        ]
      }
    );
    expect(permission).toMatchObject({ behavior: "allow" });
    expect(permission.behavior === "allow" ? permission.updatedPermissions : []).toEqual([
      { type: "setMode", mode: "acceptEdits", destination: "session" },
      { type: "addRules", rules: [], behavior: "allow", destination: "session" }
    ]);
    query.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0 }));
    await eventually(() => active.events.some((event) => event.type === "done"));
    await adapter.closeSession(binding, contextFor(binding, { target: untrustedTarget }).context);
  });

  test("uses interrupt for a turn and reserves AbortController for teardown", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const context = contextFor(binding, { operationId: "abort-me" });
    await adapter.send(textPrompt("work"), context.context);
    const query = runtime.queries[0]!;

    await adapter.abort(context.context);
    expect(query.interruptCalls).toBe(1);
    expect(query.params.options.abortController.signal.aborted).toBe(false);
    expect(query.closeCalls).toBe(0);
    query.push(resultMessage(binding.nativeSessionId!, {
      result: "",
      terminalReason: "aborted_tools",
      totalCostUsd: 0
    }));
    await eventually(() => context.events.some((event) => event.type === "done"));
    expect(context.events.at(-1)).toEqual({ type: "done", outcome: "aborted" });

    await adapter.closeSession(binding, contextFor(binding).context);
    expect(query.params.options.abortController.signal.aborted).toBe(true);
    expect(query.closeCalls).toBe(1);
    expect(query.interruptCalls).toBe(1);
  });

  test.each([
    ["missing receipt", async () => undefined],
    ["surviving queued work", async () => ({ still_queued: [randomUUID()] })]
  ])("retires the Query when interrupt has %s", async (_label, interruptHandler) => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: `abort-${_label}` });
    await adapter.send(textPrompt("work"), active.context);
    const query = runtime.queries[0]!;
    query.interruptHandler = interruptHandler;

    await expect(adapter.abort(active.context)).rejects.toMatchObject({
      publicError: {
        code: "TURN_ABORT_UNKNOWN",
        stateMayHaveChanged: true
      }
    });
    expect(query.closeCalls).toBe(1);
    expect(query.params.options.abortController.signal.aborted).toBe(true);
    await expect(adapter.send(
      textPrompt("must resume explicitly"),
      contextFor(binding, { operationId: `after-${_label}` }).context
    )).rejects.toMatchObject({ publicError: { code: "SESSION_NOT_ATTACHED" } });
  });

  test("requests a graceful task stop from Claude without retiring an unconfirmed Query", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime, { interruptTimeoutMs: 20 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "soft-timeout" });
    await adapter.send(textPrompt("work"), active.context);
    const query = runtime.queries[0]!;
    query.interruptHandler = () => new Promise(() => undefined);
    await expect(adapter.abort({ ...active.context, gracefulStop: true })).rejects.toMatchObject({
      publicError: { code: "TURN_ABORT_UNKNOWN" }
    });
    expect(query.closeCalls).toBe(0);
    expect(query.params.options.abortController.signal.aborted).toBe(false);
    expect(runtime.queries).toHaveLength(1);
  });

  test("bounds an interrupt that never settles and retires the uncertain Query", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime, { interruptTimeoutMs: 20 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "abort-timeout" });
    await adapter.send(textPrompt("work"), active.context);
    const query = runtime.queries[0]!;
    query.interruptHandler = () => new Promise(() => undefined);

    await expect(adapter.abort(active.context)).rejects.toMatchObject({
      publicError: { code: "TURN_ABORT_UNKNOWN" }
    });
    expect(query.closeCalls).toBe(1);
    expect(query.params.options.abortController.signal.aborted).toBe(true);
  });

  test("detaches without deleting persistence, resumes explicitly, and deletes through the SDK", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const context = contextFor(binding).context;
    const firstQuery = runtime.queries[0]!;

    await adapter.detachSession(binding, context);
    expect(firstQuery.closeCalls).toBe(1);
    expect(runtime.sessions.has(binding.nativeSessionId!)).toBe(true);
    expect(adapter.supportsDetachedSessionDeletion(context)).toBe(true);

    await adapter.resumeSession(binding, context);
    expect(runtime.queries).toHaveLength(2);
    expect(runtime.queries[1]!.params.options.resume).toBe(binding.nativeSessionId);
    const deleteNative = vi.spyOn(runtime, "deleteSession");
    await adapter.deleteSession(binding, context);
    expect(deleteNative).toHaveBeenCalledExactlyOnceWith(binding.nativeSessionId, { dir: context.target.workspaceRoot, signal: context.signal });
    expect(runtime.deleted).toEqual([binding.nativeSessionId]);
    expect(runtime.sessions.has(binding.nativeSessionId!)).toBe(false);
  });

  test("classifies an exact detached native Session without claiming or deleting it", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const bound = contextFor(binding).context;
    await adapter.detachSession(binding, bound);
    expect(await adapter.inspectNativeSessionDeletion(binding, bound)).toBe("present");
    expect(runtime.deleted).toEqual([]);
    runtime.sessions.delete(binding.nativeSessionId!);
    expect(await adapter.inspectNativeSessionDeletion(binding, bound)).toBe("unknown");
    expect(await adapter.inspectNativeSessionDeletion(binding, {
      ...bound, binding: { ...binding, generation: binding.generation + 1 }
    })).toBe("unknown");
    expect(runtime.deleted).toEqual([]);
    await adapter.dispose();
  });

  test.each(["wrong-cwd", "missing", "cancelled", "new-owner"] as const)("fences %s detached deletion after metadata lookup before the SDK mutation", async (boundary) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const cancellation = new AbortController();
    const bound = { ...contextFor(binding).context, signal: cancellation.signal };
    await adapter.detachSession(binding, bound);
    const inspect = vi.spyOn(runtime, "getSessionInfo").mockImplementation(async () => {
      if (boundary === "missing") return undefined;
      if (boundary === "cancelled") cancellation.abort();
      if (boundary === "new-owner") runtime.pendingForkIds.add(binding.nativeSessionId!);
      return { ...sessionInfo(binding.nativeSessionId!), ...(boundary === "wrong-cwd" ? { cwd: resolve(target.workspaceRoot, "..") } : {}) };
    });
    await expect(adapter.deleteSession(binding, bound)).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_DELETE_UNKNOWN" } });
    expect(inspect).toHaveBeenCalledExactlyOnceWith(binding.nativeSessionId, { dir: target.workspaceRoot, signal: cancellation.signal });
    expect(runtime.deleted).toEqual([]);
    runtime.pendingForkIds.clear();
    await adapter.dispose();
  });

  test("clones full native history with a receipt, preserves the source Query, and resumes independent native message identities", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const source = contextFor(binding, { operationId: "source-after-copy" });
    const oldMessageId = randomUUID();
    runtime.messages.set(binding.nativeSessionId!, [{ type: "user", uuid: oldMessageId, session_id: binding.nativeSessionId!, message: { role: "user", content: "saved history" }, parent_tool_use_id: null, parent_agent_id: null }]);
    const recordBinding = vi.fn((derived: NativeSessionBinding) => {
      expect(derived.nativeSessionId).not.toBe(binding.nativeSessionId);
      expect(runtime.queries[0]!.closeCalls).toBe(0);
    });
    const derivedTarget = {
      ...source.context.target,
      workspaceRoot: await mkdtemp(join(tmpdir(), "joko-claude-derived-workspace-"))
    };
    expect((await adapter.describe()).capabilities.get("workspace.derive")).toMatchObject({ supported: true });
    await expect(adapter.clone(source.context, {
      sessionId: "mismatched-target-product",
      target: { ...derivedTarget, managed: !derivedTarget.managed },
      recordBinding: vi.fn()
    })).rejects.toMatchObject({
      publicError: {
        code: "SESSION_DERIVATION_TARGET_MISMATCH",
        stateMayHaveChanged: false
      }
    });
    expect(runtime.forks).toHaveLength(0);
    const derived = await adapter.clone(source.context, { sessionId: "derived-product", target: derivedTarget, recordBinding });
    expect(recordBinding).toHaveBeenCalledExactlyOnceWith(derived);
    expect(runtime.forks).toHaveLength(1);
    expect(runtime.forks[0]!.sourceId).toBe(binding.nativeSessionId);
    expect(runtime.forks[0]!.options.dir).toBe(derivedTarget.workspaceRoot);
    expect(runtime.infoOptions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: derived.nativeSessionId,
        options: expect.objectContaining({ dir: derivedTarget.workspaceRoot })
      })
    ]));
    expect(runtime.forks[0]!.options).not.toHaveProperty("upToMessageId");
    expect(runtime.queries).toHaveLength(1);
    await adapter.send(textPrompt("continue source"), source.context);
    runtime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "source output", totalCostUsd: 0 }));
    await eventually(() => source.events.some((event) => event.type === "done"));
    const derivedContext = { ...contextFor(derived).context, sessionId: "derived-product", target: derivedTarget };
    await adapter.resumeSession(derived, derivedContext);
    expect(runtime.queries[1]!.params.options.resume).toBe(derived.nativeSessionId);
    const projection = await adapter.getNativeHistoryProjection(derivedContext);
    expect(JSON.stringify(projection)).toContain("saved history");
    expect(runtime.messages.get(derived.nativeSessionId!)![0]!.uuid).not.toBe(oldMessageId);
    expect(runtime.queries[0]!.closeCalls).toBe(0);
    await adapter.dispose();
  });

  test("rejects a completed clone receipt when the native source changes during the copy", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const source = contextFor(binding, { operationId: "clone-source-change" });
    const originalInfo = runtime.getSessionInfo.bind(runtime);
    let sourceReads = 0;
    vi.spyOn(runtime, "getSessionInfo").mockImplementation(async (sessionId, options) => {
      const info = await originalInfo(sessionId, options);
      if (sessionId !== binding.nativeSessionId || info === undefined) return info;
      sourceReads += 1;
      return sourceReads === 1 ? info : { ...info, lastModified: info.lastModified + 1 };
    });
    const recordBinding = vi.fn();

    await expect(adapter.clone(source.context, {
      sessionId: "changed-clone-product",
      target: source.context.target,
      recordBinding
    })).rejects.toMatchObject({
      publicError: { code: "NATIVE_SESSION_CLONE_UNKNOWN", stateMayHaveChanged: true }
    });
    expect(recordBinding).toHaveBeenCalledOnce();
    expect(sourceReads).toBe(2);
    await adapter.dispose();
  });

  test("adopts cross-workspace Store copies and keeps resume, history, refork, and delete on the durable facade", async () => {
    const derivedWorkspace = await mkdtemp(join(tmpdir(), "joko-claude-stored-clone-"));
    const reforkWorkspace = await mkdtemp(join(tmpdir(), "joko-claude-stored-refork-"));
    const derivedTarget = { ...target, workspaceRoot: derivedWorkspace };
    const reforkTarget = { ...target, workspaceRoot: reforkWorkspace };
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: derivedWorkspace } });
    const storedSessions = new FakeStoredSessionRuntime(runtime);
    runtime.storedSessions = storedSessions;
    const adapter = adapterFor(runtime);
    try {
      const sourceBinding = await adapter.createSession(createInput(), contextFor().context);
      runtime.messages.set(sourceBinding.nativeSessionId!, forkHistory(sourceBinding.nativeSessionId!));
      const cloneOperationId = "stored-cross-workspace-clone";
      const source = contextFor(sourceBinding, { operationId: cloneOperationId });
      const cloneBinding = await adapter.clone(source.context, {
        sessionId: "stored-clone-product",
        target: derivedTarget,
        recordBinding: vi.fn()
      });

      expect(cloneBinding).toMatchObject({
        nativeSessionId: expect.any(String),
        generation: source.context.generation
      });
      expect(cloneBinding.opaqueRef).toMatch(/^claude-code:stored-session:workspace-[0-9a-f]{64}:[0-9a-f-]{36}$/u);
      expect(storedSessions.prepareImportCalls).toHaveLength(1);
      expect(storedSessions.importCalls).toHaveLength(1);
      expect(storedSessions.forkCalls).toHaveLength(1);
      expect(runtime.forks).toEqual([]);

      const cloneLifecycle: NativeSessionDerivationLifecycle & { readonly binding: NativeSessionBinding } = {
        operationId: cloneOperationId,
        kind: "clone",
        sourceSessionId: source.context.sessionId,
        sourceBinding,
        sessionId: "stored-clone-product",
        sourceTarget: target,
        target: derivedTarget,
        binding: cloneBinding
      };
      expect(adapter.ownsNativeSessionDerivationLifecycle(cloneLifecycle)).toBe(true);
      expect(adapter.ownsNativeSessionDerivationLifecycle({
        ...cloneLifecycle,
        target: {
          ...derivedTarget,
          remoteWorkspace: {
            kind: "ssh",
            hostTargetId: derivedTarget.id,
            hostId: "remote-host",
            workspaceRoot: "/srv/project"
          }
        }
      })).toBe(false);
      await adapter.adoptNativeSessionDerivation(cloneLifecycle, new AbortController().signal);

      const clonedRecord = storedSessions.sessions.get(cloneBinding.nativeSessionId!)!;
      expect(clonedRecord.adopted).toBe(true);
      // Store metadata cannot prove the live Query cwd. Only the consumed
      // system/init below carries that authority.
      clonedRecord.info = { ...clonedRecord.info, cwd: target.workspaceRoot };
      const filesystemInfoCalls = runtime.infoOptions.length;
      const filesystemMessageCalls = runtime.messageOptions.length;
      const derivedContext = {
        ...contextFor(cloneBinding, {
          operationId: "stored-second-refork",
          target: derivedTarget
        }).context,
        sessionId: "stored-clone-product"
      };
      await expect(adapter.resumeSession(cloneBinding, derivedContext)).resolves.toMatchObject({
        binding: cloneBinding
      });
      const storedQuery = runtime.queries.at(-1)!;
      expect(storedQuery.params.options).toMatchObject({
        resume: cloneBinding.nativeSessionId,
        cwd: derivedWorkspace,
        sessionStoreAccess: {
          kind: "session",
          workspaceAuthority: clonedRecord.workspaceAuthority,
          sessionId: cloneBinding.nativeSessionId
        }
      });
      expect(storedQuery.params.options.sessionId).toBeUndefined();

      const history = await adapter.getNativeHistoryProjection(derivedContext);
      expect(history.activeLineage).toHaveLength(3);
      expect(storedSessions.messageCalls.some((call) => call.sessionId === cloneBinding.nativeSessionId)).toBe(true);
      expect(runtime.infoOptions).toHaveLength(filesystemInfoCalls);
      expect(runtime.messageOptions).toHaveLength(filesystemMessageCalls);

      const forkBoundary = clonedRecord.messages[1]!.uuid;
      let reforkBinding: NativeSessionBinding | undefined;
      const secondBinding = (await adapter.fork(forkBoundary, derivedContext, {
        sessionId: "stored-refork-product",
        target: reforkTarget,
        recordBinding: (binding) => { reforkBinding = binding; }
      })).binding;
      expect(reforkBinding).toEqual(secondBinding);
      expect(secondBinding.opaqueRef).toMatch(/^claude-code:stored-session:workspace-[0-9a-f]{64}:[0-9a-f-]{36}$/u);
      expect(storedSessions.prepareDerivationCalls).toHaveLength(1);
      expect(storedSessions.forkCalls).toHaveLength(2);
      expect(runtime.forks).toEqual([]);
      expect(runtime.infoOptions).toHaveLength(filesystemInfoCalls);
      expect(runtime.messageOptions).toHaveLength(filesystemMessageCalls);

      const reforkLifecycle: NativeSessionDerivationLifecycle & { readonly binding: NativeSessionBinding } = {
        operationId: "stored-second-refork",
        kind: "fork",
        sourceSessionId: derivedContext.sessionId,
        sourceBinding: cloneBinding,
        sessionId: "stored-refork-product",
        sourceTarget: derivedTarget,
        target: reforkTarget,
        binding: secondBinding
      };
      expect(adapter.ownsNativeSessionDerivationLifecycle(reforkLifecycle)).toBe(true);
      await adapter.adoptNativeSessionDerivation(reforkLifecycle, new AbortController().signal);
      await adapter.deleteSession(secondBinding, {
        ...contextFor(secondBinding, { target: reforkTarget }).context,
        sessionId: "stored-refork-product"
      });
      expect(storedSessions.deleteCalls).toEqual([
        expect.objectContaining({ sessionId: secondBinding.nativeSessionId })
      ]);
      expect(storedSessions.sessions.has(secondBinding.nativeSessionId!)).toBe(false);
      expect(runtime.deleted).toEqual([]);
      expect(runtime.infoOptions).toHaveLength(filesystemInfoCalls);
      expect(runtime.messageOptions).toHaveLength(filesystemMessageCalls);
    } finally {
      await adapter.dispose();
      await rm(derivedWorkspace, { recursive: true, force: true, maxRetries: 3 });
      await rm(reforkWorkspace, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  test("derives a remote stored Session through the exact source and child POSIX runtimes", async () => {
    const sourceTarget: TargetDescriptor = {
      ...target,
      id: "remote-stored-target",
      workspaceRoot: "/srv/source",
      remoteWorkspace: {
        kind: "ssh",
        hostTargetId: "remote-stored-target",
        hostId: "remote-store-host",
        workspaceRoot: "/srv/source"
      }
    };
    const derivedTarget: TargetDescriptor = { ...sourceTarget, workspaceRoot: "/srv/derived" };
    const sourceRuntime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: "/srv/source" } });
    const derivedRuntime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: "/srv/derived" } });
    const storedSessions = new FakeStoredSessionRuntime(sourceRuntime);
    sourceRuntime.storedSessions = storedSessions;
    derivedRuntime.storedSessions = storedSessions;
    const resolved: string[] = [];
    const adapter = adapterFor(new FakeSdkRuntime(), {
      remoteRuntimes: {
        resolve: async (selected) => {
          resolved.push(selected.workspaceRoot);
          return {
            runtime: selected.workspaceRoot === derivedTarget.workspaceRoot ? derivedRuntime : sourceRuntime,
            workspaceRoot: selected.workspaceRoot,
            remote: true,
            assertCurrent: () => undefined
          };
        },
        close: async () => undefined
      }
    });
    const sourceBinding = await adapter.createSession(
      createInput({ target: sourceTarget }),
      contextFor(undefined, { target: sourceTarget }).context
    );
    sourceRuntime.sessions.set(sourceBinding.nativeSessionId!, {
      ...sessionInfo(sourceBinding.nativeSessionId!),
      cwd: "/srv/source"
    });
    sourceRuntime.messages.set(sourceBinding.nativeSessionId!, forkHistory(sourceBinding.nativeSessionId!));
    const operationId = "remote-stored-clone";
    const source = contextFor(sourceBinding, { operationId, target: sourceTarget });
    const binding = await adapter.clone(source.context, {
      sessionId: "remote-stored-product",
      target: derivedTarget,
      recordBinding: vi.fn()
    });
    expect(storedSessions.importCalls).toEqual([
      expect.objectContaining({ sessionId: sourceBinding.nativeSessionId })
    ]);
    expect(storedSessions.forkCalls).toEqual([
      expect.objectContaining({ sessionId: sourceBinding.nativeSessionId, dir: "/srv/derived" })
    ]);
    expect(sourceRuntime.forks).toEqual([]);
    expect(derivedRuntime.forks).toEqual([]);
    const lifecycle: NativeSessionDerivationLifecycle & { readonly binding: NativeSessionBinding } = {
      operationId,
      kind: "clone",
      sourceSessionId: source.context.sessionId,
      sourceBinding,
      sessionId: "remote-stored-product",
      sourceTarget,
      target: derivedTarget,
      binding
    };
    expect(adapter.ownsNativeSessionDerivationLifecycle(lifecycle)).toBe(true);
    await adapter.adoptNativeSessionDerivation(lifecycle, new AbortController().signal);
    const resumedDerivedTarget: TargetDescriptor = {
      ...derivedTarget,
      remoteWorkspace: {
        ...derivedTarget.remoteWorkspace!,
        workspaceRoot: derivedTarget.workspaceRoot
      }
    };
    expect(claudeWorkspaceAuthority(resumedDerivedTarget)).toBe(claudeWorkspaceAuthority(derivedTarget));
    expect(claudeWorkspaceAuthority(resumedDerivedTarget)).not.toBe(claudeWorkspaceAuthority(sourceTarget));
    expect(claudeWorkspaceAuthority({
      ...sourceTarget,
      workspaceRoot: "C:\\service-owned-fallback"
    })).toBe(claudeWorkspaceAuthority(sourceTarget));
    const derivedContext = {
      ...contextFor(binding, { target: resumedDerivedTarget }).context,
      sessionId: "remote-stored-product"
    };
    await adapter.resumeSession(binding, derivedContext);
    expect(derivedRuntime.queries.at(-1)?.params.options).toMatchObject({
      cwd: "/srv/derived",
      resume: binding.nativeSessionId,
      sessionStoreAccess: expect.objectContaining({
        kind: "session",
        sessionId: binding.nativeSessionId
      })
    });
    expect(resolved).toContain("/srv/source");
    expect(resolved).toContain("/srv/derived");
    await adapter.dispose();
  });

  test("accepts a missing prepared Store operation only before a child binding was recorded", async () => {
    const runtime = new FakeSdkRuntime();
    const storedSessions = new FakeStoredSessionRuntime(runtime);
    runtime.storedSessions = storedSessions;
    const adapter = adapterFor(runtime);
    const sourceBinding = await adapter.createSession(createInput(), contextFor().context);
    const recoverOperation = vi.spyOn(storedSessions, "recoverOperation").mockImplementation(() => {
      throw new ClaudeSessionStoreError("NOT_FOUND");
    });
    const lifecycle: NativeSessionDerivationLifecycle = {
      operationId: "missing-prepared-store-operation",
      kind: "clone",
      sourceSessionId: "source-product",
      sourceBinding,
      sessionId: "prepared-product",
      sourceTarget: target,
      target: { ...target, workspaceRoot: join(target.workspaceRoot, "prepared-cleanup-target") }
    };

    await expect(adapter.cleanupNativeSessionDerivation(lifecycle, new AbortController().signal))
      .resolves.toBeUndefined();
    expect(recoverOperation).toHaveBeenCalledOnce();
    expect(recoverOperation.mock.calls[0]![0]).not.toHaveProperty("expectedChildSessionId");
    await adapter.dispose();
  });

  test("fails cleanup closed when a recorded Store binding loses its operation catalog entry", async () => {
    const derivedWorkspace = await mkdtemp(join(tmpdir(), "joko-claude-stored-cleanup-"));
    const derivedTarget = { ...target, workspaceRoot: derivedWorkspace };
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: derivedWorkspace } });
    const storedSessions = new FakeStoredSessionRuntime(runtime);
    runtime.storedSessions = storedSessions;
    const adapter = adapterFor(runtime);
    try {
      const sourceBinding = await adapter.createSession(createInput(), contextFor().context);
      runtime.messages.set(sourceBinding.nativeSessionId!, forkHistory(sourceBinding.nativeSessionId!));
      const operationId = "missing-recorded-store-operation";
      const source = contextFor(sourceBinding, { operationId });
      const binding = await adapter.clone(source.context, {
        sessionId: "recorded-product",
        target: derivedTarget,
        recordBinding: vi.fn()
      });
      const recoverOperation = vi.spyOn(storedSessions, "recoverOperation").mockImplementation(() => {
        throw new ClaudeSessionStoreError("NOT_FOUND");
      });
      const cleanupOperation = vi.spyOn(storedSessions, "cleanupOperation");

      await expect(adapter.cleanupNativeSessionDerivation({
        operationId,
        kind: "clone",
        sourceSessionId: source.context.sessionId,
        sourceBinding,
        sessionId: "recorded-product",
        sourceTarget: target,
        target: derivedTarget,
        binding
      }, new AbortController().signal)).rejects.toMatchObject({
        publicError: {
          code: "NATIVE_SESSION_DERIVATION_CLEANUP_UNKNOWN",
          stateMayHaveChanged: true
        }
      });
      expect(recoverOperation).toHaveBeenCalledWith(expect.objectContaining({
        expectedChildSessionId: binding.nativeSessionId
      }));
      expect(cleanupOperation).not.toHaveBeenCalled();
    } finally {
      await adapter.dispose();
      await rm(derivedWorkspace, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  test("fails a Store-backed resume closed when the consumed system/init reports another workspace", async () => {
    const derivedWorkspace = await mkdtemp(join(tmpdir(), "joko-claude-stored-cwd-"));
    const derivedTarget = { ...target, workspaceRoot: derivedWorkspace };
    const runtime = new FakeSdkRuntime({ initialFrameOverrides: { cwd: target.workspaceRoot } });
    const storedSessions = new FakeStoredSessionRuntime(runtime);
    runtime.storedSessions = storedSessions;
    const adapter = adapterFor(runtime);
    try {
      const sourceBinding = await adapter.createSession(createInput(), contextFor().context);
      runtime.messages.set(sourceBinding.nativeSessionId!, forkHistory(sourceBinding.nativeSessionId!));
      const operationId = "stored-cwd-mismatch";
      const source = contextFor(sourceBinding, { operationId });
      const binding = await adapter.clone(source.context, {
        sessionId: "stored-cwd-product",
        target: derivedTarget,
        recordBinding: vi.fn()
      });
      await adapter.adoptNativeSessionDerivation({
        operationId,
        kind: "clone",
        sourceSessionId: source.context.sessionId,
        sourceBinding,
        sessionId: "stored-cwd-product",
        sourceTarget: target,
        target: derivedTarget,
        binding
      }, new AbortController().signal);
      const context = {
        ...contextFor(binding, { target: derivedTarget }).context,
        sessionId: "stored-cwd-product"
      };

      const failure = await adapter.resumeSession(binding, context).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(JokoError);
      expect((failure as JokoError).publicError).toMatchObject({ stateMayHaveChanged: false });
      const query = runtime.queries.at(-1)!;
      expect(query.params.options.sessionStoreAccess).toMatchObject({
        kind: "session",
        sessionId: binding.nativeSessionId
      });
      expect(query.closeCalls).toBe(1);
      expect(runtime.retiredQueries).toContain(query);
      await expect(adapter.send(textPrompt("must remain fenced"), {
        ...context,
        operationId: "after-stored-cwd-mismatch"
      })).rejects.toMatchObject({ publicError: { code: "SESSION_NOT_ATTACHED" } });
    } finally {
      await adapter.dispose();
      await rm(derivedWorkspace, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  test("does not advertise or dispatch cross-workspace derivation without a native migration primitive", async () => {
    const runtime = new FakeSdkRuntime();
    runtime.supportsWorkspaceDerivation = false;
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const source = contextFor(binding, { operationId: "unsupported-workspace-copy" });
    const derivedWorkspace = await mkdtemp(join(tmpdir(), "joko-claude-unsupported-derived-workspace-"));
    try {
      const derivedTarget = { ...source.context.target, workspaceRoot: derivedWorkspace };

      expect((await adapter.describe()).capabilities.get("workspace.derive")).toMatchObject({ supported: false });
      await expect(adapter.clone(source.context, {
        sessionId: "unsupported-derived-product",
        target: derivedTarget,
        recordBinding: vi.fn()
      })).rejects.toMatchObject({
        publicError: {
          code: "SESSION_DERIVATION_TARGET_MISMATCH",
          stateMayHaveChanged: false
        }
      });
      expect(runtime.forks).toEqual([]);
    } finally {
      await adapter.dispose();
      await rm(derivedWorkspace, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  test.each(["user", "assistant"] as const)("forks through the exact persisted %s boundary with independent native identities", async (role) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const messages = forkHistory(binding.nativeSessionId!);
    const selectedIndex = role === "user" ? 0 : 1;
    // Public projection normalizes UUIDs; the SDK still receives its exact spelling.
    messages[selectedIndex] = { ...messages[selectedIndex]!, uuid: messages[selectedIndex]!.uuid.toUpperCase() };
    runtime.messages.set(binding.nativeSessionId!, messages);
    const source = contextFor(binding, { operationId: "source-after-fork" });
    const recordBinding = vi.fn();
    const derivedTarget = {
      ...source.context.target,
      workspaceRoot: await mkdtemp(join(tmpdir(), "joko-claude-fork-workspace-"))
    };
    const fork = await adapter.fork(messages[selectedIndex]!.uuid.toLowerCase(), source.context, {
      sessionId: "forked-product",
      target: derivedTarget,
      recordBinding
    });
    expect(fork).not.toHaveProperty("editorText");
    expect(recordBinding).toHaveBeenCalledExactlyOnceWith(fork.binding);
    expect(runtime.forks[0]!.options.upToMessageId).toBe(messages[selectedIndex]!.uuid);
    expect(runtime.forks[0]!.options.dir).toBe(derivedTarget.workspaceRoot);
    expect(runtime.messageOptions.at(-1)?.options.dir).toBe(derivedTarget.workspaceRoot);
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.closeCalls).toBe(0);
    expect(runtime.messages.get(binding.nativeSessionId!)).toEqual(messages);
    const forkContext = { ...contextFor(fork.binding).context, sessionId: "forked-product", target: derivedTarget };
    await adapter.resumeSession(fork.binding, forkContext);
    const projected = await adapter.getNativeHistoryProjection(forkContext);
    expect(projected.activeLineage).toHaveLength(selectedIndex + 1);
    expect(projected.activeLineage!.every((entry) => !messages.some((message) => message.uuid.toLowerCase() === entry.entryId))).toBe(true);
    expect(JSON.stringify(projected)).not.toContain("later question");
    await adapter.send(textPrompt("source remains usable"), source.context);
    runtime.queries[0]!.push(resultMessage(binding.nativeSessionId!, { result: "source output", totalCostUsd: 0 }));
    await eventually(() => source.events.some((event) => event.type === "done"));
    await adapter.dispose();
  });

  test.each(["original SSH lease", "revoked SSH lease", "original strict Target"] as const)(
    "checks %s when adopting the original Query retirement after a project change", async boundary => {
      const selectedTarget: TargetDescriptor = { ...target, id: "remote-retirement", workspaceRoot: "/srv/project",
        remoteWorkspace: { kind: "ssh", hostTargetId: "remote-retirement", hostId: "host-a", workspaceRoot: "/srv/project" } };
      const remote = new FakeSdkRuntime({ initialFrameOverrides: { cwd: selectedTarget.workspaceRoot } });
      let targetCurrent = true, leaseCurrent = true;
      const assertCurrent = () => { if (!targetCurrent) throw new Error("The original Target changed."); };
      const assertRetirementCurrent = vi.fn(() => { if (!leaseCurrent) throw new Error("The original SSH lease was revoked."); });
      const adapter = adapterFor(new FakeSdkRuntime(), { remoteRuntimes: {
        resolve: async () => ({ runtime: remote, workspaceRoot: selectedTarget.workspaceRoot, remote: true, assertCurrent,
          ...(boundary === "original strict Target" ? {} : { assertRetirementCurrent }) }),
        close: async () => undefined
      } });
      try {
        await adapter.createSession(createInput({ target: selectedTarget }), contextFor(undefined, { target: selectedTarget }).context);
        const query = remote.queries[0]!;
        targetCurrent = false;
        leaseCurrent = boundary !== "revoked SSH lease";
        const retirement = adapter.dispose();
        if (boundary === "original SSH lease") await expect(retirement).resolves.toBeUndefined();
        else await expect(retirement).rejects.toThrow();
        expect(remote.retiredQueries).toEqual([query]);
        expect(query.closeCalls).toBe(1);
        if (boundary !== "original strict Target") expect(assertRetirementCurrent).toHaveBeenCalledOnce();
      } finally {
        targetCurrent = true; leaseCurrent = true;
        await adapter.dispose();
      }
    }
  );

  test.each(["delete", "consumed-missing"] as const)("restores the exact remote empty context before %s without using the local input fence", async (ending) => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-remote-empty-"));
    const selectedTarget: TargetDescriptor = { ...target, id: "remote-empty", workspaceRoot: "/srv/project",
      remoteWorkspace: { kind: "ssh", hostTargetId: "remote-empty", hostId: "host-a", workspaceRoot: "/srv/project" } };
    const owner = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-remote-empty", generation: INSTANCE_GENERATION });
    const sourceSdk = new FakeSdkRuntime({ initialFrameOverrides: { cwd: selectedTarget.workspaceRoot } });
    const localSdk = new FakeSdkRuntime();
    localSdk.freshContexts = owner;
    const sourceRemote = asyncFreshRuntime(sourceSdk, owner);
    const adapter = adapterFor(localSdk, { remoteRuntimes: {
      supportsFreshContexts: true,
      resolve: async () => ({ runtime: sourceRemote, workspaceRoot: selectedTarget.workspaceRoot, remote: true, assertCurrent: () => undefined }),
      close: async () => undefined
    } });
    let restored: ClaudeCodeAdapter | undefined;
    try {
      const binding = await adapter.createSession(createInput({ target: selectedTarget }), contextFor(undefined, { target: selectedTarget }).context);
      sourceSdk.sessions.set(binding.nativeSessionId!, { ...sessionInfo(binding.nativeSessionId!), cwd: selectedTarget.workspaceRoot });
      const messages = forkHistory(binding.nativeSessionId!);
      sourceSdk.messages.set(binding.nativeSessionId!, messages);
      const context = contextFor(binding, { target: selectedTarget, operationId: "remote-empty-navigation" }).context;
      expect((await adapter.describe()).capabilities.get("session.rewind_to_start")).toMatchObject({ supported: true });
      expect((await adapter.describe()).capabilities.get("session.rewind_to_start")?.options).toBeUndefined();
      const history = await adapter.getNativeHistoryProjection(context);
      expect(history.events.find((event) => event.nativeEntryId === messages[0]!.uuid)?.nativeRewindBefore).toEqual({ kind: "session_start" });
      const recordBinding = vi.fn();
      const result = await adapter.navigateTree(history.events[0]!.nativeRewindBefore!, false, context, undefined, { recordBinding });
      if (result.kind !== "replacement") throw new Error("Expected a remote empty replacement.");
      const lifecycle = { operationId: context.operationId!, kind: "navigate" as const, navigationTarget: { kind: "session_start" as const },
        sourceSessionId: context.sessionId, sourceBinding: binding, sessionId: context.sessionId, sourceTarget: selectedTarget, target: selectedTarget, binding: result.binding };
      expect(recordBinding).toHaveBeenCalledExactlyOnceWith(result.binding);
      expect(result.nativeHistory).toMatchObject({ events: [], activeLineage: [] });
      expect(sourceSdk.forks).toEqual([]);
      await expect(adapter.adoptNativeSessionDerivation(lifecycle, context.signal)).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
      await adapter.closeSession(binding, context);
      await adapter.adoptNativeSessionDerivation(lifecycle, context.signal);
      expect(sourceSdk.retiredQueries).toEqual([sourceSdk.queries[0]]);
      expect(sourceSdk.messages.get(binding.nativeSessionId!)).toEqual(messages);
      await adapter.dispose();

      const nextSdk = new FakeSdkRuntime({ initialFrameOverrides: { cwd: selectedTarget.workspaceRoot } });
      nextSdk.persistFreshMetadata = false;
      const nextOwner = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-remote-empty", generation: INSTANCE_GENERATION + 1 });
      const nextRemote = asyncFreshRuntime(nextSdk, nextOwner);
      const nextLocal = new FakeSdkRuntime();
      nextLocal.freshContexts = nextOwner;
      restored = adapterFor(nextLocal, { instanceGeneration: INSTANCE_GENERATION + 1, remoteRuntimes: {
        supportsFreshContexts: true,
        resolve: async () => ({ runtime: nextRemote, workspaceRoot: selectedTarget.workspaceRoot, remote: true, assertCurrent: () => undefined }),
        close: async () => undefined
      } });
      const currentBinding = { ...result.binding, generation: 3 };
      const restoredContext = contextFor(currentBinding, { target: selectedTarget, generation: 3, backendInstanceGeneration: INSTANCE_GENERATION + 1 }).context;
      await restored.inspectSession(currentBinding, restoredContext);
      await restored.resumeSession(result.binding, restoredContext);
      expect(nextSdk.queries[0]!.params.options).toMatchObject({ cwd: selectedTarget.workspaceRoot, sessionId: result.binding.nativeSessionId,
        freshContextClaim: { lifecycle: "adopted", dispatch: "never_dispatched", backendGeneration: INSTANCE_GENERATION + 1 } });
      expect(nextSdk.queries[0]!.params.options.resume).toBeUndefined();
      expect((await restored.getNativeHistoryProjection(restoredContext)).events).toEqual([]);
      const mark = vi.spyOn(nextOwner, "markDispatching");
      if (ending === "delete") {
        await restored.deleteSession(currentBinding, restoredContext);
        expect(mark).not.toHaveBeenCalled();
        expect(nextSdk.deleted).toEqual([]);
        expect(await restored.inspectNativeSessionDeletion(currentBinding, restoredContext)).toBe("absent");
      } else {
        // The manager's own SDK iterator establishes this fact. The local
        // Adapter must consume it through the async Owner, not mark a queued ACK.
        const claim = nextSdk.queries[0]!.params.options.freshContextClaim!;
        nextOwner.markDispatching(claim);
        await restored.closeSession(currentBinding, restoredContext);
        const queryCount = nextSdk.queries.length;
        await expect(restored.resumeSession(currentBinding, restoredContext)).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP" } });
        await expect(restored.deleteSession(currentBinding, restoredContext)).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
        expect(nextSdk.queries).toHaveLength(queryCount);
        expect(await restored.inspectNativeSessionDeletion(currentBinding, restoredContext)).toBe("unknown");
        expect(mark).toHaveBeenCalledOnce();
      }
    } finally {
      await restored?.dispose();
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each([
    { route: "Windows device-peer", workspaceRoot: "C:\\Joko\\Project", observedCwd: "C:\\Joko\\Project", accepted: true },
    { route: "Windows device-peer alias", workspaceRoot: "C:\\Joko\\Project", observedCwd: "C:\\joko\\project", accepted: false },
    { route: "POSIX SSH", workspaceRoot: "/srv/Project", observedCwd: "/srv/Project", accepted: true },
    { route: "POSIX SSH alias", workspaceRoot: "/srv/Project", observedCwd: "/srv/project", accepted: false }
  ])("checks the exact remote cwd before reserving Session start on $route", async ({ route, workspaceRoot, observedCwd, accepted }) => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-remote-start-cwd-"));
    const selectedTarget: TargetDescriptor = { ...target, id: "remote-start-cwd", workspaceRoot,
      remoteWorkspace: route.startsWith("Windows")
        ? { kind: "device_peer", controllerDeviceId: "controller-a", targetDeviceId: "windows-peer", workspaceRoot }
        : { kind: "ssh", hostTargetId: "remote-start-cwd", hostId: "host-a", workspaceRoot } };
    const owner = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-remote-cwd", generation: INSTANCE_GENERATION });
    const sdk = new FakeSdkRuntime({ initialFrameOverrides: { cwd: workspaceRoot } });
    const remote = asyncFreshRuntime(sdk, owner);
    // This boundary models a manager on the selected Target OS. Its Owner's
    // native path validation must not be performed by the service host.
    vi.spyOn(remote.freshContexts!, "getForBinding").mockResolvedValue(undefined);
    vi.spyOn(remote.freshContexts!, "hasPendingSource").mockResolvedValue(false);
    const reserve = vi.spyOn(remote.freshContexts!, "reserve").mockImplementation(async (identity) => ({
      ...identity, backendGeneration: INSTANCE_GENERATION, lifecycle: "reserved", dispatch: "never_dispatched", sourceRetired: false, revision: 1
    }));
    const adapter = adapterFor(new FakeSdkRuntime(), { remoteRuntimes: {
      supportsFreshContexts: true,
      resolve: async () => ({ runtime: remote, workspaceRoot, remote: true, assertCurrent: () => undefined }),
      close: async () => undefined
    } });
    try {
      const binding = await adapter.createSession(createInput({ target: selectedTarget }), contextFor(undefined, { target: selectedTarget }).context);
      sdk.sessions.set(binding.nativeSessionId!, { ...sessionInfo(binding.nativeSessionId!), cwd: observedCwd });
      sdk.messages.set(binding.nativeSessionId!, forkHistory(binding.nativeSessionId!));
      const context = contextFor(binding, { target: selectedTarget, operationId: "remote-start-cwd" }).context;
      const recordBinding = vi.fn();
      const initialLookups = sdk.infoOptions.length;
      const navigation = adapter.navigateTree({ kind: "session_start" }, false, context, undefined, { recordBinding });
      if (accepted) {
        const result = await navigation;
        expect(result.kind).toBe("replacement");
        expect(reserve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceRoot, targetId: selectedTarget.id }));
        expect(recordBinding).toHaveBeenCalledOnce();
        expect(sdk.infoOptions.slice(initialLookups).every((entry) => entry.options.dir === workspaceRoot)).toBe(true);
      } else {
        await expect(navigation).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP" } });
        expect(sdk.infoOptions).toHaveLength(initialLookups + 1);
        expect(reserve).not.toHaveBeenCalled();
        expect(recordBinding).not.toHaveBeenCalled();
      }
      expect(sdk.queries[0]!.closeCalls).toBe(0);
    } finally { await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });

  test("rejects source drift while awaiting a remote empty reservation and cleans only its unused receipt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-remote-empty-drift-"));
    const selectedTarget: TargetDescriptor = { ...target, id: "remote-empty-drift", workspaceRoot: "/srv/project",
      remoteWorkspace: { kind: "ssh", hostTargetId: "remote-empty-drift", hostId: "host-a", workspaceRoot: "/srv/project" } };
    const owner = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-remote-drift", generation: INSTANCE_GENERATION });
    const sdk = new FakeSdkRuntime();
    const remote = asyncFreshRuntime(sdk, owner);
    const adapter = adapterFor(new FakeSdkRuntime(), { remoteRuntimes: {
      supportsFreshContexts: true,
      resolve: async () => ({ runtime: remote, workspaceRoot: selectedTarget.workspaceRoot, remote: true, assertCurrent: () => undefined }),
      close: async () => undefined
    } });
    try {
      const binding = await adapter.createSession(createInput({ target: selectedTarget }), contextFor(undefined, { target: selectedTarget }).context);
      sdk.sessions.set(binding.nativeSessionId!, { ...sessionInfo(binding.nativeSessionId!), cwd: selectedTarget.workspaceRoot });
      const messages = forkHistory(binding.nativeSessionId!);
      sdk.messages.set(binding.nativeSessionId!, messages);
      const context = contextFor(binding, { target: selectedTarget, operationId: "remote-empty-drift" }).context;
      const reserve = vi.spyOn(remote.freshContexts!, "reserve").mockImplementation(async (identity) => {
        const result = owner.reserve(identity);
        sdk.messages.set(binding.nativeSessionId!, [...messages, { ...messages[0]!, uuid: randomUUID() }]);
        return result;
      });
      const recordBinding = vi.fn();
      await expect(adapter.navigateTree({ kind: "session_start" }, false, context, undefined, { recordBinding })).rejects.toBeDefined();
      expect(recordBinding).not.toHaveBeenCalled();
      await adapter.cleanupNativeSessionDerivation({ operationId: context.operationId!, kind: "navigate", navigationTarget: { kind: "session_start" },
        sourceSessionId: context.sessionId, sourceBinding: binding, sessionId: context.sessionId, sourceTarget: selectedTarget, target: selectedTarget }, context.signal);
      expect(owner.getForOperation(context.operationId!)?.lifecycle).toBe("cleaned");
      expect(sdk.queries[0]!.closeCalls).toBe(0);
      expect(sdk.deleted).toEqual([]);
      reserve.mockRestore();
    } finally { await adapter.dispose(); await rm(directory, { recursive: true, force: true }); }
  });

  test("reserves a restarted context without a native turn and cold-reclaims its exact identity and private prompt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-restart-context-"));
    const runtime = new FakeSdkRuntime();
    runtime.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-restart", generation: INSTANCE_GENERATION });
    const adapter = adapterFor(runtime); const source = await adapter.createSession(createInput(), contextFor().context);
    expect((await adapter.describe()).capabilities.get("session.message_delete"))
      .toMatchObject({ supported: true, options: ["service_node_only"] });
    const context = contextFor(source, { operationId: "restart-native-context" }).context;
    await expect(adapter.prepareRestartContext(context)).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
    await adapter.closeSession(source, context);
    const binding = await adapter.prepareRestartContext(context);
    expect(binding.opaqueRef).not.toBe(source.opaqueRef); expect(binding.generation).toBe(source.generation + 1);
    expect(await adapter.prepareRestartContext(context)).toEqual(binding); expect(runtime.queries).toHaveLength(1);
    expect(runtime.queries[0]!.receivedInputs).toEqual([]); await adapter.dispose();
    const next = new FakeSdkRuntime(); next.persistFreshMetadata = false;
    next.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-restart", generation: INSTANCE_GENERATION + 1 });
    const restored = adapterFor(next, { instanceGeneration: INSTANCE_GENERATION + 1 });
    const currentBinding = { ...binding, generation: binding.generation + 1 };
    const restoredContext = { ...contextFor(currentBinding, { generation: currentBinding.generation,
      backendInstanceGeneration: INSTANCE_GENERATION + 1 }).context, appendSystemPrompt: "Private redacted restart handoff" };
    try {
      expect((await restored.inspectSession(currentBinding, restoredContext)).binding).toEqual(currentBinding);
      await restored.resumeSession(currentBinding, restoredContext);
      expect(next.queries[0]!.params.options.sessionId).toBe(binding.nativeSessionId);
      expect(next.queries[0]!.params.options.resume).toBeUndefined();
      expect(next.queries[0]!.params.options.systemPrompt).toMatchObject({ append: "Private redacted restart handoff" });
      expect(next.queries[0]!.receivedInputs).toEqual([]);
    } finally { await restored.dispose(); await rm(directory, { recursive: true, force: true }); }
  });
  test("adopts an empty local context and reclaims the same UUID across Backend and Product generations", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-empty-context-"));
    const runtime = new FakeSdkRuntime();
    runtime.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-empty", generation: INSTANCE_GENERATION });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const messages = forkHistory(binding.nativeSessionId!);
    runtime.messages.set(binding.nativeSessionId!, messages);
    const context = contextFor(binding, { operationId: "empty-context-navigation" }).context;
    const descriptor = await adapter.describe();
    expect(descriptor.capabilities.get("session.rewind_to_start")).toMatchObject({ supported: true, options: ["service_node_only"] });
    expect((await adapter.getNativeHistoryProjection(context)).events.find((event) => event.nativeEntryId === messages[0]!.uuid)?.nativeRewindBefore)
      .toEqual({ kind: "session_start" });
    const recordBinding = vi.fn();
    const result = await adapter.navigateTree({ kind: "session_start" }, false, context, undefined, { recordBinding });
    if (result.kind !== "replacement") throw new Error("Expected the empty replacement.");
    expect(recordBinding).toHaveBeenCalledExactlyOnceWith(result.binding);
    expect(result.binding.generation).toBe(2);
    expect(result.nativeHistory).toMatchObject({ events: [], activeLineage: [] });
    expect(result.nativeHistory).not.toHaveProperty("activeEntryId");
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.forks).toEqual([]);
    expect(runtime.messages.get(binding.nativeSessionId!)).toEqual(messages);
    const lifecycle: NativeSessionDerivationLifecycle & { readonly binding: NativeSessionBinding } = {
      operationId: context.operationId!, kind: "navigate", navigationTarget: { kind: "session_start" },
      sourceSessionId: context.sessionId, sourceBinding: binding, sessionId: context.sessionId,
      sourceTarget: target, target, binding: result.binding
    };
    expect(adapter.ownsNativeSessionDerivationLifecycle(lifecycle)).toBe(true);
    await expect(adapter.adoptNativeSessionDerivation(lifecycle, context.signal)).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
    await adapter.closeSession(binding, context);
    expect(runtime.retiredQueries).toEqual([runtime.queries[0]]);
    await adapter.adoptNativeSessionDerivation(lifecycle, context.signal);
    await adapter.dispose();

    const next = new FakeSdkRuntime();
    next.persistFreshMetadata = false;
    next.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-empty", generation: INSTANCE_GENERATION + 1 });
    const restored = adapterFor(next, { instanceGeneration: INSTANCE_GENERATION + 1 });
    const currentBinding = { ...result.binding, generation: 3 };
    const restoredContext = contextFor(currentBinding, { generation: 3, backendInstanceGeneration: INSTANCE_GENERATION + 1 }).context;
    try {
      await restored.inspectSession(currentBinding, restoredContext);
      const state = await restored.resumeSession(result.binding, restoredContext);
      expect(state.binding).toEqual(currentBinding);
      expect(next.queries[0]!.params.options.sessionId).toBe(result.binding.nativeSessionId);
      expect(next.queries[0]!.params.options.resume).toBeUndefined();
      expect(next.queries[0]!.receivedInputs).toEqual([]);
      expect((await restored.getNativeHistoryProjection(restoredContext)).events).toEqual([]);
      expect(next.freshRecoveryCalls).toBeGreaterThan(0);
    } finally {
      await restored.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("persists the first input fence before consumption and never recreates a consumed context with missing metadata", async () => {
    const fixture = await emptyContextFixture({ mcpBridge: {
      open: () => ({
        tools: [{ serverId: "approved-empty", name: "echo", description: "Approved tool", inputSchema: { type: "object" } }],
        assertCurrent: () => undefined,
        call: async () => ({ content: [{ type: "text", text: "approved" }], isError: false }),
        release: () => undefined
      })
    } });
    const { adapter, runtime, binding, context, lifecycle, directory } = fixture;
    const owner = runtime.freshContexts!;
    const mark = vi.spyOn(owner, "markDispatching");
    try {
      mark.mockImplementationOnce(() => { throw new Error("Controlled storage failure"); });
      await expect(adapter.send(textPrompt("do not deliver"), context)).rejects.toMatchObject({
        publicError: { code: "NATIVE_DISPATCH_UNKNOWN", stateMayHaveChanged: false }
      });
      expect(runtime.queries.at(-1)!.receivedInputs).toEqual([]);
      expect(owner.getForOperation(lifecycle.operationId)?.dispatch).toBe("never_dispatched");
      await adapter.resumeSession(binding, context);
      mark.mockImplementation((snapshot) => {
        const result = ClaudeFreshContextOwner.prototype.markDispatching.call(owner, snapshot);
        expect(owner.getForOperation(lifecycle.operationId)?.dispatch).toBe("dispatching");
        expect(runtime.queries.at(-1)!.receivedInputs).toEqual([]);
        return result;
      });
      await adapter.send(textPrompt("consume exactly once"), context);
      expect(runtime.queries.at(-1)!.receivedInputs).toHaveLength(1);
      expect(owner.getForOperation(lifecycle.operationId)?.dispatch).toBe("dispatching");
      await adapter.closeSession(binding, context);
      const queryCount = runtime.queries.length;
      await expect(adapter.resumeSession(binding, context)).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP" } });
      expect(runtime.queries).toHaveLength(queryCount);
      await expect(adapter.deleteSession(binding, context)).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
      expect(await adapter.inspectNativeSessionDeletion(binding, context)).toBe("unknown");
      runtime.sessions.set(binding.nativeSessionId!, sessionInfo(binding.nativeSessionId!));
      await adapter.resumeSession(binding, context);
      expect(runtime.queries.at(-1)!.params.options.resume).toBe(binding.nativeSessionId);
      expect(runtime.queries.at(-1)!.receivedInputs).toEqual([]);
    } finally {
      mark.mockRestore();
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("deletes only an adopted empty Owner after exact Query retirement", async () => {
    const { adapter, runtime, binding, context, lifecycle, directory } = await emptyContextFixture();
    try {
      expect(await adapter.inspectNativeSessionDeletion(binding, context)).toBe("present");
      await adapter.deleteSession(binding, context);
      expect(runtime.freshContexts!.getForOperation(lifecycle.operationId)?.lifecycle).toBe("cleaned");
      expect(runtime.deleted).toEqual([]);
      expect(runtime.retiredQueries).toHaveLength(2);
      expect(await adapter.inspectNativeSessionDeletion(binding, context)).toBe("absent");
      await adapter.deleteSession(binding, context);
      await expect(adapter.resumeSession(binding, context)).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_CONTINUITY_GAP" } });
    } finally {
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("cleans an unregistered empty reservation while preserving an unretired source Query", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-empty-cleanup-"));
    const runtime = new FakeSdkRuntime();
    runtime.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-empty", generation: INSTANCE_GENERATION });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const context = contextFor(binding, { operationId: "unregistered-empty-navigation" }).context;
    const lifecycle: NativeSessionDerivationLifecycle = {
      operationId: context.operationId!, kind: "navigate", sourceSessionId: context.sessionId,
      sourceBinding: binding, sessionId: context.sessionId, sourceTarget: target, target
    };
    try {
      await expect(adapter.navigateTree({ kind: "session_start" }, false, context, undefined, {
        recordBinding: () => { throw new Error("Controlled receipt failure"); }
      })).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
      await adapter.cleanupNativeSessionDerivation(lifecycle, context.signal);
      expect(runtime.freshContexts.getForOperation(context.operationId!)?.lifecycle).toBe("cleaned");
      expect(runtime.queries[0]!.closeCalls).toBe(0);
      expect(runtime.deleted).toEqual([]);
      expect(runtime.sessions.has(binding.nativeSessionId!)).toBe(true);
    } finally {
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("cleans an exact unstarted empty receipt after source validation fails without retiring its source", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-empty-unstarted-"));
    const runtime = new FakeSdkRuntime();
    runtime.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-empty", generation: INSTANCE_GENERATION });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const context = contextFor(binding, { operationId: "empty-unstarted-navigation" }).context;
    const lifecycle: NativeSessionDerivationLifecycle = {
      operationId: context.operationId!, kind: "navigate", sourceSessionId: context.sessionId,
      sourceBinding: binding, sessionId: context.sessionId, sourceTarget: target, target
    };
    const history = vi.spyOn(runtime, "getSessionMessages").mockRejectedValueOnce(new Error("Controlled source history failure"));
    try {
      expect(adapter.ownsNativeSessionDerivationLifecycle({ ...lifecycle, navigationTarget: { kind: "session_start" } })).toBe(true);
      await expect(adapter.navigateTree({ kind: "session_start" }, false, context, undefined, { recordBinding: vi.fn() })).rejects.toBeDefined();
      expect(runtime.freshContexts.getForOperation(context.operationId!)).toBeUndefined();
      await expect(adapter.cleanupNativeSessionDerivation(lifecycle, context.signal)).resolves.toBeUndefined();
      expect(runtime.queries[0]!.closeCalls).toBe(0);
      expect(runtime.retiredQueries).toEqual([]);
      expect(runtime.deleted).toEqual([]);
      await expect(adapter.cleanupNativeSessionDerivation({ ...lifecycle, sessionId: "foreign-product" }, context.signal)).rejects.toBeDefined();
      await expect(adapter.cleanupNativeSessionDerivation({ ...lifecycle, sourceTarget: { ...target, trusted: false } }, context.signal)).rejects.toBeDefined();
      await expect(adapter.cleanupNativeSessionDerivation({ ...lifecycle, binding: { ...binding, generation: binding.generation + 1 } }, context.signal)).rejects.toBeDefined();
      const read = vi.spyOn(runtime.freshContexts, "getForOperation").mockImplementationOnce(() => { throw new Error("Controlled owner corruption"); });
      await expect(adapter.cleanupNativeSessionDerivation(lifecycle, context.signal)).rejects.toThrow("Controlled owner corruption");
      read.mockRestore();
    } finally {
      history.mockRestore();
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("keeps source retirement unknown until its exact Query exits even after unused reservation cleanup", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-empty-retirement-"));
    const runtime = new FakeSdkRuntime();
    runtime.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-empty", generation: INSTANCE_GENERATION });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const context = contextFor(binding, { operationId: "empty-retirement-navigation" }).context;
    const result = await adapter.navigateTree({ kind: "session_start" }, false, context, undefined, { recordBinding: () => undefined });
    if (result.kind !== "replacement") throw new Error("Expected an empty replacement.");
    const lifecycle = {
      operationId: context.operationId!, kind: "navigate" as const,
      sourceSessionId: context.sessionId, sourceBinding: binding, sessionId: context.sessionId,
      sourceTarget: target, target, binding: result.binding
    };
    try {
      runtime.retirementFailure = true;
      await expect(adapter.closeSession(binding, context)).rejects.toMatchObject({
        publicError: { code: "FRESH_CONTEXT_QUERY_RETIREMENT_UNKNOWN", stateMayHaveChanged: true }
      });
      await expect(adapter.adoptNativeSessionDerivation(lifecycle, context.signal)).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
      await adapter.cleanupNativeSessionDerivation(lifecycle, context.signal);
      expect(runtime.freshContexts.getForOperation(context.operationId!)?.sourceRetired).toBe(false);
      await expect(adapter.closeSession(binding, context)).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
      runtime.retirementFailure = false;
      await adapter.closeSession(binding, context);
      expect(runtime.retiredQueries).toHaveLength(3);
      expect(runtime.queries).toHaveLength(1);
      expect(runtime.deleted).toEqual([]);
    } finally {
      runtime.retirementFailure = false;
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("retries a failed empty source retirement record without repeating its confirmed process retirement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-empty-retired-record-"));
    const runtime = new FakeSdkRuntime();
    runtime.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-empty", generation: INSTANCE_GENERATION });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const context = contextFor(binding, { operationId: "empty-retired-record-navigation" }).context;
    const result = await adapter.navigateTree({ kind: "session_start" }, false, context, undefined, { recordBinding: () => undefined });
    if (result.kind !== "replacement") throw new Error("Expected an empty replacement.");
    const mark = vi.spyOn(runtime.freshContexts, "markSourceRetired").mockImplementationOnce(() => { throw new Error("Controlled durable failure"); });
    try {
      await expect(adapter.closeSession(binding, context)).rejects.toMatchObject({
        publicError: { code: "NATIVE_FRESH_CONTEXT_UNKNOWN", stateMayHaveChanged: true }
      });
      expect(runtime.retiredQueries).toHaveLength(1);
      await adapter.closeSession(binding, context);
      expect(runtime.retiredQueries).toHaveLength(1);
      expect(runtime.freshContexts.getForOperation(context.operationId!)?.sourceRetired).toBe(true);
    } finally {
      mark.mockRestore();
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each(["local", "remote"].flatMap((location) => ["system", "tool-result", "child"].map((boundary) => ({ location, boundary }))))("keeps an unconfirmed $location $boundary root closed for before-first rewind", async ({ location, boundary }) => {
    const directory = await mkdtemp(join(tmpdir(), "joko-claude-root-boundary-"));
    const runtime = new FakeSdkRuntime();
    runtime.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-empty", generation: INSTANCE_GENERATION });
    const selectedTarget: TargetDescriptor = location === "remote" ? { ...target, id: "remote-first-boundary", workspaceRoot: "/srv/project",
      remoteWorkspace: { kind: "ssh", hostTargetId: "remote-first-boundary", hostId: "host-a", workspaceRoot: "/srv/project" } } : target;
    const adapter = adapterFor(runtime, location === "remote" ? { remoteRuntimes: {
      supportsFreshContexts: true,
      resolve: async () => ({ runtime: asyncFreshRuntime(runtime, runtime.freshContexts!), workspaceRoot: selectedTarget.workspaceRoot, remote: true, assertCurrent: () => undefined }),
      close: async () => undefined
    } } : {});
    const binding = await adapter.createSession(createInput({ target: selectedTarget }), contextFor(undefined, { target: selectedTarget }).context);
    if (location === "remote") runtime.sessions.set(binding.nativeSessionId!, { ...sessionInfo(binding.nativeSessionId!), cwd: selectedTarget.workspaceRoot });
    const messages = forkHistory(binding.nativeSessionId!);
    if (boundary === "system") messages.unshift({ ...messages[0]!, uuid: randomUUID(), type: "system", message: {} });
    if (boundary === "tool-result") messages[0] = { ...messages[0]!, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content: "output" }] } };
    if (boundary === "child") messages[0] = { ...messages[0]!, parent_agent_id: "child-agent" };
    runtime.messages.set(binding.nativeSessionId!, messages);
    try {
      const history = await adapter.getNativeHistoryProjection(contextFor(binding, { target: selectedTarget }).context);
      expect(history.events.some((event) => event.nativeRewindBefore?.kind === "session_start")).toBe(false);
    } finally {
      await adapter.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rewinds before the selected user using its exact preceding assistant and returns a registered fresh context", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const messages = forkHistory(binding.nativeSessionId!);
    runtime.messages.set(binding.nativeSessionId!, messages);
    const context = contextFor(binding).context;
    const history = await adapter.getNativeHistoryProjection(context);
    expect(history.events.find((event) => event.nativeEntryId === messages[0]!.uuid)?.nativeRewindBefore).toBeUndefined();
    expect(history.events.find((event) => event.nativeEntryId === messages[2]!.uuid)?.nativeRewindBefore)
      .toEqual({ kind: "native_entry", entryId: messages[1]!.uuid });
    const recordBinding = vi.fn();
    const result = await adapter.navigateTree({ kind: "native_entry", entryId: messages[1]!.uuid }, false, context, undefined, { recordBinding });
    expect(result.kind).toBe("replacement");
    if (result.kind !== "replacement") throw new Error("Missing native replacement.");
    expect(recordBinding).toHaveBeenCalledExactlyOnceWith(result.binding);
    expect(result.binding.generation).toBe(binding.generation + 1);
    expect(result.nativeHistory.activeLineage).toHaveLength(2);
    expect(result.nativeHistory.activeLineage!.every((entry) => !messages.some((message) => message.uuid === entry.entryId))).toBe(true);
    expect(JSON.stringify(result.nativeHistory)).not.toContain("later question");
    expect(runtime.queries[0]!.closeCalls).toBe(0);
    // Failed same-product adoption may clean the detached derivative while the
    // original Query still owns that product Session ID.
    await adapter.deleteSession(result.binding, { ...context, binding: result.binding, generation: result.binding.generation });
    expect(runtime.deleted).toEqual([result.binding.nativeSessionId]);
    expect(runtime.queries[0]!.closeCalls).toBe(0);
    expect(runtime.messages.get(binding.nativeSessionId!)).toEqual(messages);
    await adapter.dispose();
  });

  test.each(["tool-result", "tool-use", "system", "missing-user", "summary"] as const)("rejects an unproven %s conversation rewind before native dispatch", async (boundary) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const messages = forkHistory(binding.nativeSessionId!);
    if (boundary === "tool-result") messages[2] = { ...messages[2]!, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content: "output" }] } };
    if (boundary === "tool-use") messages[1] = { ...messages[1]!, message: { role: "assistant", content: [{ type: "text", text: "answer" }, { type: "tool_use", id: "tool" }] } };
    if (boundary === "system") messages[2] = { ...messages[2]!, type: "system", message: {} };
    if (boundary === "missing-user") messages.pop();
    runtime.messages.set(binding.nativeSessionId!, messages);
    const recordBinding = vi.fn();
    await expect(adapter.navigateTree({ kind: "native_entry", entryId: messages[1]!.uuid }, boundary === "summary", contextFor(binding).context, undefined, { recordBinding }))
      .rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(runtime.forks).toHaveLength(0);
    expect(recordBinding).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  test.each(["malformed-id", "missing", "child", "system", "duplicate", "foreign-session", "over-limit"] as const)("rejects a %s fork boundary before a native effect", async (boundary) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const messages = forkHistory(binding.nativeSessionId!);
    let entryId = messages[1]!.uuid;
    if (boundary === "malformed-id") entryId = "not-a-message";
    if (boundary === "missing") entryId = randomUUID();
    if (boundary === "child") messages[1] = { ...messages[1]!, parent_agent_id: "child-agent" };
    if (boundary === "system") messages[1] = { ...messages[1]!, type: "system", message: {} };
    if (boundary === "duplicate") messages.push(messages[1]!);
    if (boundary === "foreign-session") messages[1] = { ...messages[1]!, session_id: randomUUID() };
    if (boundary === "over-limit") messages.push(...Array.from({ length: 10_000 }, () => ({ ...messages[0]!, uuid: randomUUID() })));
    runtime.messages.set(binding.nativeSessionId!, messages);
    const recordBinding = vi.fn();
    await expect(adapter.fork(entryId, contextFor(binding).context, { sessionId: "derived", target, recordBinding })).rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(runtime.forks).toHaveLength(0);
    expect(recordBinding).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  test.each(["source-change", "cancel", "close"] as const)("fences %s during the persisted fork boundary read", async (boundary) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const messages = forkHistory(binding.nativeSessionId!);
    const cancellation = new AbortController();
    const context = { ...contextFor(binding).context, signal: cancellation.signal };
    let release!: () => void;
    const ready = new Promise<void>((resolveReady) => { release = resolveReady; });
    const read = vi.spyOn(runtime, "getSessionMessages").mockImplementation(async () => { await ready; return messages; });
    const recordBinding = vi.fn();
    const forking = adapter.fork(messages[1]!.uuid, context, { sessionId: "derived", target: context.target, recordBinding }).catch((error: unknown) => error);
    await eventually(() => read.mock.calls.length === 1);
    await expect(adapter.send(textPrompt("locked"), context)).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    if (boundary === "source-change") runtime.sessions.set(binding.nativeSessionId!, { ...sessionInfo(binding.nativeSessionId!), lastModified: 42 });
    else if (boundary === "cancel") cancellation.abort();
    else await adapter.closeSession(binding, context);
    release();
    expect(await forking).toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(runtime.forks).toHaveLength(0);
    expect(recordBinding).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  test.each(["full-copy", "changed-content", "reused-message-id", "read-timeout", "source-change"] as const)("preserves a registered fork receipt after %s fails boundary verification", async (failure) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const messages = forkHistory(binding.nativeSessionId!);
    runtime.messages.set(binding.nativeSessionId!, messages);
    const read = runtime.getSessionMessages.bind(runtime);
    vi.spyOn(runtime, "getSessionMessages").mockImplementation(async (sessionId, options) => {
      if (sessionId === binding.nativeSessionId) return read(sessionId, options);
      if (failure === "read-timeout") throw new SessionSdkFailure("TIMEOUT", false);
      const derived = [...await read(sessionId, options)];
      if (failure === "full-copy") derived.push({ ...messages[2]!, uuid: randomUUID(), session_id: sessionId });
      if (failure === "changed-content") derived[0] = { ...derived[0]!, message: { role: "user", content: "unrelated context" } };
      if (failure === "reused-message-id") derived[0] = { ...derived[0]!, uuid: messages[0]!.uuid };
      if (failure === "source-change") runtime.sessions.set(binding.nativeSessionId!, { ...sessionInfo(binding.nativeSessionId!), lastModified: 42 });
      return derived;
    });
    const recordBinding = vi.fn();
    await expect(adapter.fork(messages[1]!.uuid, contextFor(binding).context, { sessionId: "derived", target, recordBinding })).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_FORK_UNKNOWN", stateMayHaveChanged: true } });
    expect(recordBinding).toHaveBeenCalledTimes(1);
    expect(runtime.forks).toHaveLength(1);
    expect(runtime.deleted).toEqual([]);
    expect(runtime.queries).toHaveLength(1);
    await adapter.dispose();
  });

  test("keeps an unconfirmed fork outcome unknown without guessing a derived identity or retrying", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const messages = forkHistory(binding.nativeSessionId!);
    runtime.messages.set(binding.nativeSessionId!, messages);
    runtime.forkHandler = async () => { throw new SessionSdkFailure("TIMEOUT", true); };
    const recordBinding = vi.fn();
    await expect(adapter.fork(messages[1]!.uuid, contextFor(binding).context, { sessionId: "derived", target, recordBinding })).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_FORK_UNKNOWN", stateMayHaveChanged: true } });
    expect(runtime.forks).toHaveLength(1);
    expect(recordBinding).not.toHaveBeenCalled();
    expect(runtime.deleted).toEqual([]);
    await adapter.dispose();
  });

  test.each(["missing", "wrong-cwd"] as const)("rejects a %s source before copying native history", async (state) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    if (state === "missing") runtime.sessions.delete(binding.nativeSessionId!);
    else runtime.sessions.set(binding.nativeSessionId!, { ...sessionInfo(binding.nativeSessionId!), cwd: resolve(target.workspaceRoot, "..") });
    const recordBinding = vi.fn();
    await expect(adapter.clone(contextFor(binding).context, { sessionId: "derived", target, recordBinding })).rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(runtime.forks).toHaveLength(0);
    expect(recordBinding).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  test("locks the source during preparation and preserves the receipt when post-copy metadata fails", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const bound = contextFor(binding).context;
    const derivedId = randomUUID();
    let release!: () => void;
    const ready = new Promise<void>((resolveReady) => { release = resolveReady; });
    runtime.forkHandler = async (_sourceId, options) => {
      await ready;
      options.recordSessionId(derivedId);
      return { sessionId: derivedId };
    };
    const recordBinding = vi.fn();
    const copying = adapter.clone(bound, { sessionId: "derived", target: bound.target, recordBinding });
    await expect(adapter.send(textPrompt("too early"), { ...bound, operationId: "copy-busy" })).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    await expect(adapter.setFastMode(true, bound)).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    await expect(adapter.clone(bound, { sessionId: "another-copy", target: bound.target, recordBinding: vi.fn() })).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    release();
    await expect(copying).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_CLONE_UNKNOWN", stateMayHaveChanged: true } });
    expect(recordBinding).toHaveBeenCalledTimes(1);
    expect(runtime.deleted).toEqual([]);
    expect(runtime.queries[0]!.closeCalls).toBe(0);
    await adapter.setFastMode(false, bound);
    await adapter.dispose();
  });

  test.each(["cancel", "close", "dispose"] as const)("records a known copy while %s drains and never installs the derived Query", async (boundary) => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const cancellation = new AbortController();
    const bound = { ...contextFor(binding).context, signal: cancellation.signal };
    const derivedId = randomUUID();
    runtime.forkHandler = async (_sourceId, options) => new Promise((resolveResult) => {
      options.signal.addEventListener("abort", () => {
        options.recordSessionId(derivedId);
        resolveResult({ sessionId: derivedId });
      }, { once: true });
    });
    const recordBinding = vi.fn();
    const copying = adapter.clone(bound, { sessionId: "derived", target: bound.target, recordBinding }).catch((error: unknown) => error);
    await eventually(() => runtime.forks.length === 1);
    if (boundary === "cancel") cancellation.abort();
    else if (boundary === "close") await adapter.closeSession(binding, bound);
    else await adapter.dispose();
    expect(await copying).toMatchObject({ publicError: { code: "NATIVE_SESSION_CLONE_UNKNOWN", stateMayHaveChanged: true } });
    expect(recordBinding).toHaveBeenCalledTimes(1);
    expect(runtime.queries).toHaveLength(1);
    expect(runtime.deleted).toEqual([]);
    await adapter.dispose();
  });

  test("does not delete registration conflicts and fences an unconfirmed copy owner from input or cleanup", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const bound = contextFor(binding).context;
    const recordBinding = vi.fn(() => { throw new Error("Binding already adopted"); });
    await expect(adapter.clone(bound, { sessionId: "derived", target: bound.target, recordBinding })).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_CLONE_UNKNOWN", stateMayHaveChanged: true } });
    expect(recordBinding).toHaveBeenCalledTimes(1);
    expect(runtime.deleted).toEqual([]);
    runtime.pendingForkIds.add(binding.nativeSessionId!);
    await expect(adapter.send(textPrompt("still owned"), { ...bound, operationId: "owned-copy" })).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    await expect(adapter.deleteSession(binding, bound)).rejects.toMatchObject({ publicError: { code: "NATIVE_SESSION_DELETE_BUSY" } });
    runtime.pendingForkIds.clear();
    await adapter.dispose();
  });

  test("forks an immutable completed assistant prefix while the original Query keeps its active turn", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context), messages = forkHistory(binding.nativeSessionId!);
    runtime.messages.set(binding.nativeSessionId!, messages);
    const active = contextFor(binding, { operationId: "active-main-task" });
    await adapter.send(textPrompt("Continue the active main task"), active.context);
    const query = runtime.queries[0]!, recordBinding = vi.fn();
    const result = await adapter.fork(messages[1]!.uuid, { ...active.context, operationId: "completed-side-chat" }, { sessionId: "side-chat", target: active.context.target,
      completedSnapshot: { kind: "completed_assistant", nativeBoundaryId: messages[1]!.uuid }, recordBinding });
    expect(recordBinding).toHaveBeenCalledExactlyOnceWith(result.binding); expect(runtime.forks).toHaveLength(1);
    expect(runtime.forks[0]!.options.upToMessageId).toBe(messages[1]!.uuid); expect(query.closeCalls).toBe(0);
    expect(runtime.messages.get(result.binding.nativeSessionId!)!.map(message => message.message)).toEqual(messages.slice(0, 2).map(message => message.message));
    expect(JSON.stringify(runtime.messages.get(result.binding.nativeSessionId!))).not.toContain("later question");
    query.push(assistantMessage(binding.nativeSessionId!, "after-snapshot", [{ type: "text", text: "Original parent output" }]));
    query.push(resultMessage(binding.nativeSessionId!, { result: "parent completes", totalCostUsd: 0 }));
    await eventually(() => active.events.some(event => event.type === "done"));
    expect(active.events).toContainEqual(expect.objectContaining({ type: "message_complete", role: "assistant" }));
    await adapter.dispose();
  });

  test("rejects full copy while a native background writer remains active after its foreground result", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, { operationId: "writer-before-copy" });
    await adapter.send(textPrompt("start background work"), active.context);
    const query = runtime.queries[0]!;
    query.push(assistantMessage(binding.nativeSessionId!, "writer-message", [{ type: "tool_use", id: "writer-tool", name: "Bash", input: {} }]));
    query.push(taskStarted(binding.nativeSessionId!, "writer-task", "writer-tool", { taskType: "local_bash", description: "Background task" }));
    query.push(resultMessage(binding.nativeSessionId!, { result: "foreground done", totalCostUsd: 0 }));
    await eventually(() => active.events.some((event) => event.type === "done"));
    expect(active.events.some((event) => event.type === "background_task" && event.state === "running")).toBe(true);
    const sourceContext = contextFor(binding).context;
    await expect(adapter.clone(sourceContext, { sessionId: "derived", target: sourceContext.target, recordBinding: vi.fn() })).rejects.toMatchObject({ publicError: { code: "SESSION_BUSY" } });
    expect(runtime.forks).toHaveLength(0);
    await adapter.dispose();
  });

  test.each([false, true])("maps permission, question, and plan tools to typed interactions with replay-safe decisions (plan edited=%s)", async (editPlan) => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const secret = "fixture-protected-value";
    const adapter = adapterFor(runtime, { redactValues: [secret] });
    const interactions: InteractionPayload[] = [];
    const editedPlan = "1. Test locally\n2. Record the outcome";
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const active = contextFor(binding, {
      operationId: "interactions",
      requestInteraction: async (interaction) => {
        interactions.push(interaction);
        if (interaction.kind === "permission") {
          return interaction.toolName === "Edit"
            ? { kind: "selected", value: "deny_once" }
            : { kind: "selected", value: "allow_for_session" };
        }
        if (interaction.kind === "question") {
          return { kind: "question", answers: {
            q0: { kind: "single", selection: { kind: "choice", choiceId: "q0o1" } },
            q1: { kind: "single", selection: { kind: "other", text: "q1o0" } },
            q2: { kind: "multiple", choiceIds: ["q2o2"] },
            q3: { kind: "multiple", choiceIds: ["q3o0", "q3o1"] },
            q4: { kind: "multiple", choiceIds: ["q4o0"], otherText: "Quoted \"route\", then tools" }
          } };
        }
        return { kind: "plan_review", decision: "execute", feedback: "", ...(editPlan ? { editedPlan } : {}) };
      }
    });
    await adapter.send(textPrompt("interact"), active.context);
    const query = runtime.queries[0]!;
    const argument = "x".repeat(2_500);
    const bash = { command: `printf '%s' '${argument}' && printf '%s' '${secret}' > report.txt`, cwd: target.workspaceRoot };
    const allowOptions = { ...permissionOptions("permission-one", "tool-bash"), description: "Write the report." };
    const allow = await query.params.options.canUseTool("Bash", bash, {
      ...allowOptions,
      suggestions: [
        { type: "addRules", destination: "session", rules: [], behavior: "allow" },
        { type: "addRules", destination: "projectSettings", rules: [], behavior: "allow" }
      ]
    });
    expect(allow).toMatchObject({ behavior: "allow", updatedInput: bash });
    expect(allow.behavior === "allow" ? allow.updatedPermissions : []).toHaveLength(1);
    const replay = await query.params.options.canUseTool("Bash", bash, allowOptions);
    expect(replay).toEqual(allow);

    const denied = await query.params.options.canUseTool(
      "Edit",
      { file_path: "src/main.ts" },
      { ...permissionOptions("permission-two", "tool-edit"), description: "Update the entry point." }
    );
    expect(denied).toEqual({ behavior: "deny", message: "The user denied this tool request." });
    const read = { file_path: "docs/report.txt" };
    await expect(query.params.options.canUseTool("Read", read, permissionOptions("permission-three", "tool-read")))
      .resolves.toMatchObject({ behavior: "allow", updatedInput: read });
    for (const [toolName, input, description] of [
      ["Grep", { pattern: `TODO|${secret}`, path: "docs" }, "Search the documentation."],
      ["Glob", { pattern: "**/*.test.ts" }, undefined],
      ["NotebookEdit", { notebook_path: "research/notes.ipynb", new_source: "Results" }, undefined]
    ] as const) {
      await expect(query.params.options.canUseTool(toolName, input, {
        ...permissionOptions(`permission-${toolName}`, `tool-${toolName}`),
        ...(description === undefined ? {} : { description })
      })).resolves.toMatchObject({ behavior: "allow", updatedInput: input });
    }

    const catalogInput = { collection: "reports", options: { filter: secret, api_key: "fixture-credential-field" } };
    await expect(query.params.options.canUseTool("mcp__catalog__inspect", catalogInput, {
      ...permissionOptions("permission-catalog", "tool-catalog"), description: "Inspect the selected collection."
    })).resolves.toMatchObject({ behavior: "allow", updatedInput: catalogInput });
    const extendedInput = { path: "docs/report.txt", body: "x".repeat(1_000) };
    await expect(query.params.options.canUseTool("FixtureTool", extendedInput, {
      ...permissionOptions("permission-fixture", "tool-fixture"), displayName: "Review the fixture input"
    })).resolves.toMatchObject({ behavior: "allow", updatedInput: extendedInput });

    const multiOptions = [{ label: "API" }, { label: "CLI" }, { label: "API, CLI" }];
    const question = await query.params.options.canUseTool("AskUserQuestion", {
      questions: [
        {
          question: "Choose a route",
          header: "Route",
          options: [
            { label: "Safe", description: "Use the safe route." },
            { label: "Fast", description: "Use the fast route." }
          ],
          multiSelect: false
        },
        {
          question: "Name another route",
          header: "Other route",
          options: [{ label: "Slow", description: "Use the slow route." }],
          multiSelect: false
        },
        { question: "Select the single label", options: multiOptions, multiSelect: true },
        { question: "Select two labels", options: multiOptions, multiSelect: true },
        { question: "Select a label and enter text", options: multiOptions, multiSelect: true }
      ]
    }, permissionOptions("question-one", "tool-question"));
    expect(question).toMatchObject({
      behavior: "allow",
      updatedInput: { answers: { "Choose a route": "Fast", "Name another route": "q1o0",
        "Select the single label": '["API, CLI"]', "Select two labels": '["API","CLI"]',
        "Select a label and enter text": JSON.stringify(["API", 'Quoted "route", then tools']) } }
    });

    const plan = await query.params.options.canUseTool(
      "ExitPlanMode",
      { plan: "1. Test\n2. Ship", keepOriginalField: true },
      permissionOptions("plan-one", "tool-plan")
    );
    expect(plan).toEqual({ behavior: "allow", updatedInput: { plan: editPlan ? editedPlan : "1. Test\n2. Ship", keepOriginalField: true } });
    expect(interactions.at(-1)).toMatchObject({ kind: "plan_review", editable: true, markdown: "1. Test\n2. Ship" });
    expect(interactions.map((interaction) => interaction.kind)).toEqual([
      "permission",
      "permission",
      "permission",
      "permission",
      "permission",
      "permission",
      "permission",
      "permission",
      "question",
      "plan_review"
    ]);
    expect(interactions[0]).toMatchObject({ kind: "permission", risk: "high", toolName: "Bash", choices: ["allow_once", "allow_for_session", "deny_once"],
      summary: `Run command\n${bash.command.replace(secret, "[REDACTED]")}\n\nWorking directory\n${bash.cwd}\n\nWrite the report.` });
    expect(interactions[1]).toMatchObject({ kind: "permission", risk: "medium", toolName: "Edit",
      summary: "Modify file\nsrc/main.ts\n\nUpdate the entry point." });
    expect(interactions[2]).toMatchObject({ kind: "permission", risk: "low", toolName: "Read",
      summary: "Read file\ndocs/report.txt" });
    expect(interactions.slice(3, 6)).toMatchObject([
      { kind: "permission", risk: "low", toolName: "Grep", summary: "Search pattern\nTODO|[REDACTED]\n\nSearch directory\ndocs\n\nSearch the documentation." },
      { kind: "permission", risk: "low", toolName: "Glob", summary: "Search pattern\n**/*.test.ts" },
      { kind: "permission", risk: "medium", toolName: "NotebookEdit", summary: "Modify file\nresearch/notes.ipynb" }
    ]);
    expect(interactions[6]).toMatchObject({
      kind: "permission", risk: "low", toolName: "mcp__catalog__inspect",
      summary: 'Tool arguments\n{"collection":"reports","options":{"filter":"[REDACTED]","api_key":"[REDACTED]"}}\n\nInspect the selected collection.'
    });
    const extended = interactions[7];
    expect(extended).toMatchObject({
      kind: "permission", risk: "low", toolName: "FixtureTool",
      summary: expect.stringMatching(/^Tool arguments\n\{"path":"docs\/report\.txt","body":"x+\n\[Truncated\]\n\nReview the fixture input$/u)
    });
    expect(extended?.kind === "permission" && extended.summary.split("\n\n")[0]?.length).toBe(515);

    query.push(resultMessage(binding.nativeSessionId!, { result: "done", totalCostUsd: 0.1 }));
    await eventually(() => active.events.some((event) => event.type === "done"));
    await adapter.closeSession(binding, contextFor(binding).context);
  });

  test("returns a Worker policy denial to Claude without attributing it to the user", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const questionDenial = "Use send_to_lead. No answer or permission was supplied.";
    const active = contextFor(binding, { operationId: "worker-question",
      requestInteraction: async () => ({ kind: "cancelled", questionDenial }) });
    try {
      await adapter.send(textPrompt("Ask a question"), active.context);
      await expect(runtime.queries[0]!.params.options.canUseTool("AskUserQuestion", {
        questions: [{ question: "Which scope?", options: [{ label: "A" }, { label: "B" }] }]
      }, permissionOptions("worker-scope", "ask-scope"))).resolves.toEqual({ behavior: "deny", message: questionDenial });
    } finally {
      await adapter.dispose();
    }
  });

  test("passes an explicitly skipped Claude question alongside the other answer", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true });
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const requestInteraction = vi.fn(async (_interaction: InteractionPayload) => ({ kind: "question" as const, answers: {
      q1: { kind: "single" as const, selection: { kind: "choice" as const, choiceId: "q1o1" } }
    } }));
    const active = contextFor(binding, { operationId: "skip-question", requestInteraction });
    try {
      await adapter.send(textPrompt("Ask two questions"), active.context);
      const input = { questions: [
        { question: "First question", options: [{ label: "A" }, { label: "B" }] },
        { question: "Second question", options: [{ label: "C" }, { label: "D" }] }
      ] };
      await expect(runtime.queries[0]!.params.options.canUseTool("AskUserQuestion", input,
        permissionOptions("skip-first-question", "ask-two")))
        .resolves.toMatchObject({ behavior: "allow", updatedInput: { ...input, answers: { "First question": "", "Second question": "D" } } });
      expect(requestInteraction).toHaveBeenCalledOnce();
      expect(requestInteraction.mock.calls[0]![0]).toMatchObject({ kind: "question", fields: [
        expect.objectContaining({ id: "q0", required: false }), expect.objectContaining({ id: "q1", required: false })
      ] });
    } finally {
      await adapter.dispose();
    }
  });

  test("applies model, effort, permission, plan, and read-write directory controls to the Query", async () => {
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime);
    const binding = await adapter.createSession(createInput(), contextFor().context);
    const context = contextFor(binding).context;
    const query = runtime.queries[0]!;

    await expect(adapter.setModel("claude-code", "model-b", context)).resolves.toMatchObject({ modelId: "model-b" });
    await adapter.setEffort("max", context);
    await adapter.setPermissionMode("bypassPermissions", context);
    await adapter.setPlanMode(true, context);
    await adapter.setPlanMode(false, context);
    await adapter.setExtraDirectories(
      [{ id: "approved", path: process.cwd(), access: "read_write" }],
      context
    );

    expect(query.modelCalls).toEqual(["model-b"]);
    expect(query.settingCalls).toContainEqual({ effortLevel: "max" });
    expect(query.permissionCalls).toEqual(["bypassPermissions", "plan", "bypassPermissions"]);
    expect(query.settingCalls).toContainEqual({ permissions: { additionalDirectories: [process.cwd()] } });
    await expect(adapter.setExtraDirectories(
      [{ id: "read-only", path: process.cwd(), access: "read_only" }],
      context
    )).resolves.toBeUndefined();
    expect(query.settingCalls.at(-1)).toEqual({ permissions: { additionalDirectories: [] } });

    await adapter.closeSession(binding, context);
  });

  test("adopts added directories on the next input without interrupting accepted work or deferring removals", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-directory-addition-")));
    const sdk = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(sdk);
    try {
      const directories = await Promise.all(["first", "second", "third"].map(async id => {
        const path = join(root, id);
        await mkdir(path);
        return { id, path, access: "read_write" as const };
      }));
      const initial = [directories[0]!];
      const binding = await adapter.createSession(createInput(), { ...contextFor().context, extraDirectories: initial });
      const first = contextFor(binding, { operationId: "before-directory-addition" });
      await adapter.send(textPrompt("Continue the accepted work"), { ...first.context, extraDirectories: initial });
      const query = sdk.queries[0]!;
      const control = contextFor(binding).context;
      await adapter.setExtraDirectories(directories.slice(0, 2), control);
      await adapter.setExtraDirectories(directories, control);
      expect(query.settingCalls).toEqual([]);
      expect(query.interruptCalls).toBe(0);
      expect(sdk.retiredQueries).toEqual([]);
      expect(first.events.some(event => event.type === "done")).toBe(false);

      query.push(resultMessage(binding.nativeSessionId!, { result: "Original work finished", totalCostUsd: 0 }));
      await eventually(() => first.events.some(event => event.type === "done"));
      const second = contextFor(binding, { operationId: "after-directory-addition" });
      await adapter.send(textPrompt("Use the newly approved directories"), { ...second.context, extraDirectories: directories });
      expect(query.settingCalls).toEqual([{ permissions: { additionalDirectories: directories.map(directory => directory.path) } }]);
      expect(query.interruptCalls).toBe(0);
      expect(sdk.queries).toHaveLength(1);
      await expect(adapter.setExtraDirectories(initial, control))
        .rejects.toMatchObject({ publicError: { code: "SESSION_BUSY", stateMayHaveChanged: false } });

      query.push(resultMessage(binding.nativeSessionId!, { result: "Second work finished", totalCostUsd: 0 }));
      await eventually(() => second.events.some(event => event.type === "done"));
      vi.spyOn(query, "applyFlagSettings").mockRejectedValueOnce(new Error("Native acknowledgement lost"));
      await expect(adapter.setExtraDirectories(initial, control))
        .rejects.toMatchObject({ publicError: { code: "NATIVE_CONTROL_UNKNOWN", stateMayHaveChanged: true } });
      await expect(adapter.send(textPrompt("Must not use an unknown scope"), contextFor(binding, { operationId: "unknown-directory-scope" }).context))
        .rejects.toMatchObject({ publicError: { code: "NATIVE_CONTROL_UNKNOWN" } });
    } finally {
      await adapter.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("retains a later directory addition while an idle native update is awaiting its acknowledgement", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-directory-update-")));
    const sdk = new FakeSdkRuntime({ autoAdmitTurns: true }), adapter = adapterFor(sdk);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    try {
      const directories = await Promise.all(["first", "second"].map(async id => {
        const path = join(root, id);
        await mkdir(path);
        return { id, path, access: "read_write" as const };
      }));
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const query = sdk.queries[0]!;
      const apply = query.applyFlagSettings.bind(query);
      const updating = vi.spyOn(query, "applyFlagSettings").mockImplementationOnce(async settings => {
        await held;
        await apply(settings);
      });
      const first = adapter.setExtraDirectories(directories.slice(0, 1), contextFor(binding).context);
      await eventually(() => updating.mock.calls.length === 1);
      await adapter.setExtraDirectories(directories, contextFor(binding).context);
      release();
      await first;
      await adapter.send(textPrompt("Use the latest directory list"), {
        ...contextFor(binding, { operationId: "latest-directories" }).context, extraDirectories: directories
      });
      expect(query.settingCalls).toEqual([
        { permissions: { additionalDirectories: [directories[0]!.path] } },
        { permissions: { additionalDirectories: directories.map(directory => directory.path) } }
      ]);
      expect(query.interruptCalls).toBe(0);
    } finally {
      release();
      await adapter.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects stale Backend instance contexts and drops late output from a retired Query generation", async () => {
    const runtime = new FakeSdkRuntime({ autoAdmitTurns: true, leaveOutputOpenOnClose: true });
    const adapter = adapterFor(runtime, { teardownTimeoutMs: 10 });
    const binding = await adapter.createSession(createInput(), contextFor().context);
    await expect(adapter.send(textPrompt("stale"), {
      ...contextFor(binding, { operationId: "stale" }).context,
      backendInstanceGeneration: INSTANCE_GENERATION + 1
    })).rejects.toMatchObject({ publicError: { code: "BACKEND_GENERATION_MISMATCH" } });

    const active = contextFor(binding, { operationId: "late" });
    await adapter.send(textPrompt("late"), active.context);
    const oldQuery = runtime.queries[0]!;
    await adapter.closeSession(binding, contextFor(binding).context);
    await expect(oldQuery.params.options.canUseTool(
      "Bash",
      { command: "must-not-run" },
      permissionOptions("late-permission", "late-tool")
    )).resolves.toEqual({ behavior: "deny", message: "The originating turn is no longer active." });
    oldQuery.push(assistantMessage(binding.nativeSessionId!, "late-assistant", [{ type: "text", text: "must drop" }]));
    oldQuery.push(resultMessage(binding.nativeSessionId!, { result: "must drop", totalCostUsd: 0 }));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
    expect(active.events).toEqual([]);
    oldQuery.endOutput();
  });

  test.each(["failed", "completed"] as const)("releases the native quota auth hold only for a successful owned result (%s)", async outcome => {
    const serialized = JSON.stringify({ format: 1, type: "oauth", accessToken: "native-secret", refreshToken: "native-refresh",
      expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"], subscriptionType: "max", rateLimitTier: null });
    const readAccountUsage = vi.fn(async () => ({ rateLimitsAvailable: true, rateLimits: { five_hour: { utilization: 11 } } }))
      .mockRejectedValueOnce(new Error("authentication_error"));
    const runtime = Object.assign(new FakeSdkRuntime({ autoAdmitTurns: true }), { supportsAccountUsage: true, readAccountUsage });
    const adapter = adapterFor(runtime, { credentialPort: { readSerialized: async () => serialized,
      compareAndSet: async () => false, deleteExact: async () => false, restoreExact: async () => false } });
    try {
      await adapter.describe();
      await expect(adapter.readAccountUsage("claude-code")).rejects.toMatchObject({ publicError: { code: "CLAUDE_CODE_ACCOUNT_USAGE_UNAVAILABLE" } });
      const binding = await adapter.createSession(createInput(), contextFor().context);
      const turn = contextFor(binding, { operationId: "native-quota" });
      await adapter.send(textPrompt("Continue."), turn.context);
      const query = runtime.queries[0]!, id = binding.nativeSessionId!;
      query.push({ ...resultMessage(id, { result: "Reply.", totalCostUsd: 0.02 }), is_error: outcome === "failed" });
      await eventually(() => turn.events.some(event => event.type === "done"));
      expect(turn.events.at(-1)).toMatchObject({ type: "done", outcome });
      if (outcome === "failed") {
        await expect(adapter.readAccountUsage("claude-code")).rejects.toMatchObject({ publicError: { code: "CLAUDE_CODE_ACCOUNT_USAGE_UNAVAILABLE" } });
        expect(readAccountUsage).toHaveBeenCalledOnce();
      } else {
        await expect(adapter.readAccountUsage("claude-code")).resolves.toMatchObject({ primaryWindow: { usedPercent: 11 } });
        expect(readAccountUsage).toHaveBeenCalledTimes(2);
      }
    } finally { await adapter.dispose(); }
  });

  test("retires only native OAuth Queries before logout and preserves independent managed routes", async () => {
    let serialized: string | undefined = JSON.stringify({
      format: 1,
      type: "oauth",
      accessToken: "native-access-secret",
      refreshToken: "native-refresh-secret",
      expiresAt: Date.now() + 60 * 60 * 1_000,
      scopes: ["user:inference"],
      subscriptionType: "max",
      rateLimitTier: null
    });
    const credentialPort = {
      readSerialized: async () => serialized,
      compareAndSet: async (input: { readonly expected: string | undefined; readonly value: string }) => {
        if (serialized !== input.expected) return false;
        serialized = input.value;
        return true;
      },
      restoreExact: async () => false,
      deleteExact: async (expected: string) => {
        if (serialized !== expected) return false;
        serialized = undefined;
        return true;
      }
    };
    const managed = managedProviderFixture();
    const runtime = new FakeSdkRuntime({
      autoAdmitTurns: true,
      initialFrameOverrides: { model: "configured-model" }
    });
    const remoteTarget: TargetDescriptor = {
      ...target,
      id: "native-oauth-remote-target",
      workspaceRoot: "/srv/auth",
      remoteWorkspace: {
        kind: "ssh",
        hostTargetId: "native-oauth-remote-target",
        hostId: "host-auth",
        workspaceRoot: "/srv/auth"
      }
    };
    const remoteRuntime = new FakeSdkRuntime({
      autoAdmitTurns: true,
      initialFrameOverrides: { cwd: "/srv/auth", model: "configured-model" }
    });
    const adapter = adapterFor(runtime, {
      credentialPort,
      managedProviders: managed.port,
      remoteRuntimes: {
        resolve: async () => ({
          runtime: remoteRuntime,
          workspaceRoot: "/srv/auth",
          remote: true,
          assertCurrent: () => undefined
        }),
        close: async () => undefined
      }
    });
    const nativeOwner = contextFor();
    const nativeContext = { ...nativeOwner.context, sessionId: "native-oauth-session" };
    const remoteContext = {
      ...contextFor(undefined, { target: remoteTarget }).context,
      sessionId: "native-oauth-remote-session"
    };
    const managedContext = {
      ...contextFor().context,
      sessionId: "managed-route-session",
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    };
    const remoteManagedContext = {
      ...contextFor(undefined, { target: remoteTarget }).context,
      sessionId: "remote-managed-route-session",
      modelSelection: { providerId: "configured-provider", modelId: "configured-model" }
    };
    const nativeBinding = await adapter.createSession(createInput({
      providerId: "claude-code", modelId: "model-a"
    }), nativeContext);
    await adapter.createSession(createInput({
      target: remoteTarget, providerId: "claude-code", modelId: "model-a"
    }), remoteContext);
    const managedBinding = await adapter.createSession(createInput({
      providerId: "configured-provider", modelId: "configured-model"
    }), managedContext);
    const remoteManagedBinding = await adapter.createSession(createInput({
      target: remoteTarget, providerId: "configured-provider", modelId: "configured-model"
    }), remoteManagedContext);
    const nativeQuery = runtime.queries[0]!;
    const managedQuery = runtime.queries[1]!;
    const remoteNativeQuery = remoteRuntime.queries[0]!;
    const remoteManagedQuery = remoteRuntime.queries[1]!;

    await adapter.send(textPrompt("keep one native turn active during logout"), {
      ...nativeContext,
      binding: nativeBinding,
      operationId: "native-active-before-logout"
    });

    await adapter.logout();

    expect(serialized).toBeUndefined();
    expect(runtime.retiredQueries).toEqual([nativeQuery]);
    expect(remoteRuntime.retiredQueries).toEqual([remoteNativeQuery]);
    expect(nativeQuery.closeCalls).toBe(1);
    expect(managedQuery.closeCalls).toBe(0);
    expect(remoteNativeQuery.closeCalls).toBe(1);
    expect(remoteManagedQuery.closeCalls).toBe(0);
    expect(nativeOwner.events.filter((event) => event.type === "error" && event.terminal)).toEqual([
      expect.objectContaining({
        type: "error",
        terminal: true,
        error: expect.objectContaining({
          code: "CLAUDE_CODE_PROVIDER_AUTHENTICATION_REVOKED",
          stateMayHaveChanged: true
        })
      })
    ]);
    expect(nativeOwner.events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "failed" }
    ]);
    nativeQuery.push(resultMessage(nativeBinding.nativeSessionId!, { result: "late native result", totalCostUsd: 0 }));
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(nativeOwner.events.filter((event) => event.type === "error" && event.terminal)).toHaveLength(1);
    expect(nativeOwner.events.filter((event) => event.type === "done")).toHaveLength(1);
    await adapter.send(textPrompt("managed route remains usable"), {
      ...managedContext,
      binding: managedBinding,
      operationId: "managed-after-native-logout"
    });
    expect(managedQuery.receivedInputs).toHaveLength(1);
    await adapter.send(textPrompt("remote managed owner remains usable"), {
      ...remoteManagedContext,
      binding: remoteManagedBinding,
      operationId: "remote-managed-after-native-logout"
    });
    expect(remoteManagedQuery.receivedInputs).toHaveLength(1);
    await adapter.closeSession(managedBinding, { ...managedContext, binding: managedBinding });
    await adapter.closeSession(remoteManagedBinding, { ...remoteManagedContext, binding: remoteManagedBinding });
    expect(nativeBinding.nativeSessionId).not.toBe(managedBinding.nativeSessionId);
  });

  test("fails an unconsumed native prompt with typed Provider auth revocation during logout", async () => {
    let serialized: string | undefined = JSON.stringify({
      format: 1,
      type: "oauth",
      accessToken: "native-access-secret",
      refreshToken: "native-refresh-secret",
      expiresAt: Date.now() + 60 * 60 * 1_000,
      scopes: ["user:inference"],
      subscriptionType: "max",
      rateLimitTier: null
    });
    const credentialPort = {
      readSerialized: async () => serialized,
      compareAndSet: async (input: { readonly expected: string | undefined; readonly value: string }) => {
        if (serialized !== input.expected) return false;
        serialized = input.value;
        return true;
      },
      restoreExact: async () => false,
      deleteExact: async (expected: string) => {
        if (serialized !== expected) return false;
        serialized = undefined;
        return true;
      }
    };
    let resolveImage!: (value: { readonly data: Uint8Array }) => void;
    const readBlob = vi.fn(() => new Promise<{ readonly data: Uint8Array }>((resolvePromise) => {
      resolveImage = resolvePromise;
    }));
    const runtime = new FakeSdkRuntime();
    const adapter = adapterFor(runtime, { credentialPort, readBlob });
    const binding = await adapter.createSession(
      createInput({ providerId: "claude-code", modelId: "model-a" }),
      contextFor().context
    );
    const sending = adapter.send(
      { ...textPrompt(""), images: [{ blob: imageAttachment().blob }] },
      contextFor(binding, { operationId: "logout-during-image-preparation" }).context
    );
    const rejected = expect(sending).rejects.toMatchObject({
      publicError: {
        code: "CLAUDE_CODE_PROVIDER_AUTHENTICATION_REVOKED",
        stateMayHaveChanged: false,
        recovery: expect.stringContaining("Sign in again")
      }
    });
    await eventually(() => readBlob.mock.calls.length === 1);

    await expect(adapter.logout()).resolves.toBeUndefined();
    await rejected;
    resolveImage({ data: imageAttachment().data });
    await new Promise((resolvePromise) => setImmediate(resolvePromise));

    expect(serialized).toBeUndefined();
    expect(runtime.queries[0]!.receivedInputs).toEqual([]);
    expect(runtime.retiredQueries).toEqual([runtime.queries[0]]);
  });

  test("keeps the OAuth credential and an exact retry handle when native Query retirement is unconfirmed", async () => {
    let serialized: string | undefined = JSON.stringify({
      format: 1,
      type: "oauth",
      accessToken: "native-access-secret",
      refreshToken: "native-refresh-secret",
      expiresAt: Date.now() + 60 * 60 * 1_000,
      scopes: ["user:inference"],
      subscriptionType: "max",
      rateLimitTier: null
    });
    const credentialPort = {
      readSerialized: async () => serialized,
      compareAndSet: async (input: { readonly expected: string | undefined; readonly value: string }) => {
        if (serialized !== input.expected) return false;
        serialized = input.value;
        return true;
      },
      restoreExact: async () => false,
      deleteExact: async (expected: string) => {
        if (serialized !== expected) return false;
        serialized = undefined;
        return true;
      }
    };
    const runtime = new FakeSdkRuntime();
    runtime.retirementFailure = true;
    const adapter = adapterFor(runtime, { credentialPort });
    await adapter.createSession(createInput(), contextFor().context);
    const query = runtime.queries[0]!;

    await expect(adapter.logout()).rejects.toMatchObject({
      publicError: { code: "CLAUDE_CODE_AUTH_RUNTIME_RETIREMENT_UNKNOWN" }
    });
    expect(serialized).toBeDefined();
    expect(query.closeCalls).toBe(1);

    runtime.retirementFailure = false;
    await expect(adapter.logout()).resolves.toBeUndefined();
    expect(serialized).toBeUndefined();
    expect(runtime.retiredQueries).toEqual([query, query]);
  });
});

interface FakeRuntimeOptions {
  readonly autoAdmitTurns?: boolean;
  readonly autoReplayInputs?: boolean;
  readonly deferInputConsumption?: boolean;
  readonly pauseAfterFirstInput?: boolean;
  readonly initialSessionIdOverride?: string;
  readonly initialPermissionMode?: string;
  readonly initialFrameOverrides?: Readonly<Record<string, unknown>>;
  readonly leaveOutputOpenOnClose?: boolean;
  readonly probeDiagnostic?: string;
  readonly probeInstalled?: boolean;
  readonly processInspectionSupported?: boolean;
}

function managedProviderFixture(
  thinkingLevelMap: Readonly<Record<string, string | null>> = {},
  modelThinkingOverrides: Readonly<Record<string, Readonly<Record<string, string | null>>>> = {},
  protocol: "anthropic-messages" | "openai-responses" = "anthropic-messages"
) {
  const token = "private-model-proxy-fixture-token";
  const models: ProviderModel[] = ["configured-model", "compatible-model", "second-model", "incompatible-thinking"].map((modelId) => ({
    providerId: "configured-provider", modelId, displayName: modelId, api: protocol,
    contextWindow: modelId === "second-model" ? 128_000 : 64_000,
    maxOutputTokens: modelId === "second-model" ? 8_000 : 4_000,
    supportsImages: true, supportsFastMode: true, thinkingLevels: ["low", "high", "unavailable"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
  }));
  const thinkingMapFor = (modelId: string) => Object.freeze(
    {
      ...thinkingLevelMap,
      ...(modelId === "incompatible-thinking" ? { low: "medium" } : {}),
      ...modelThinkingOverrides[modelId]
    }
  );
  const activations: { input: Parameters<ManagedProviderRouteBinding["activate"]>[0]; release: ReturnType<typeof vi.fn> }[] = [];
  const subtaskActivations: {
    input: Parameters<NonNullable<ManagedProviderRouteBinding["authorizeSubtask"]>>[0];
    release: ReturnType<typeof vi.fn>;
  }[] = [];
  let enabled = true;
  let revision = "revision-one";
  const port: ManagedProviderRuntimePort = {
    support: { protocols: [protocol], fields: ["headers", "model_input_modalities", "model_limits"] },
    environment: { JOKO_MODEL_PROXY_TOKEN: token }, secretEnvironmentNames: ["JOKO_MODEL_PROXY_TOKEN"],
    dispose: vi.fn(),
    hasProvider: (providerId) => providerId === "configured-provider",
    listModels: () => models,
    getThinkingLevelMap: (_providerId, modelId) => thinkingMapFor(modelId),
    listProviders: () => [{ providerId: "configured-provider", displayName: "Configured Provider", api: protocol,
      authenticationState: "authenticated", loginMethods: [], supportsLogin: false, supportsLogout: false, supportsRefresh: true, supportsModelRefresh: true }],
    prepare: async (owner) => {
      if (!enabled) throw new Error("The managed route is disabled.");
      let disposed = false;
      const preparedRevision = revision;
      const assertCurrent = () => { if (!enabled || disposed || preparedRevision !== revision) throw new Error("The managed route is stale."); };
      const selected = models.find((model) => model.modelId === owner.modelId)!;
      return { providerId: owner.providerId, model: selected, thinkingLevelMap: thinkingMapFor(selected.modelId), protocol,
        revision: preparedRevision, baseUrl: "http://127.0.0.1:31415/routes/fixture", apiKeyEnvironment: "JOKO_MODEL_PROXY_TOKEN",
        assertCurrent, activate: async (input) => { assertCurrent(); input.assertCurrent(); const release = vi.fn(); activations.push({ input, release }); return { release }; },
        authorizeSubtask: async (input) => {
          assertCurrent(); input.assertCurrent();
          const model = models.find((candidate) => candidate.modelId === input.modelId);
          if (model === undefined) throw new Error("The delegated model route is unavailable.");
          const release = vi.fn();
          subtaskActivations.push({ input, release });
          return { model, thinkingLevelMap: thinkingMapFor(model.modelId), release };
        },
        dispose: () => { disposed = true; }
      };
    }
  };
  return { port, token, activations, subtaskActivations, get enabled() { return enabled; }, set enabled(value: boolean) { enabled = value; },
    get revision() { return revision; }, set revision(value: string) { revision = value; } };
}

function forkHistory(sessionId: string): ClaudeSdkSessionMessage[] {
  return ["first question", "first answer", "later question"].map((text, index) => ({
    type: index === 1 ? "assistant" : "user",
    uuid: randomUUID(), session_id: sessionId,
    message: index === 1 ? { role: "assistant", content: [{ type: "text", text }] } : { role: "user", content: text },
    parent_tool_use_id: null, parent_agent_id: null
  }));
}

class FakeSdkRuntime implements ClaudeSdkRuntime {
  readonly packageVersion = CLAUDE_AGENT_SDK_VERSION;
  bundledCliVersion: string | undefined;
  supportsWorkspaceDerivation = true;
  storedSessions: ClaudeSdkStoredSessionRuntime | undefined;
  freshContexts: ClaudeFreshContextOwner | undefined;
  persistFreshMetadata = true;
  freshRecoveryCalls = 0;
  prepareFreshContextRecovery(): Promise<void> {
    this.freshRecoveryCalls += 1;
    return Promise.resolve();
  }
  readonly queries: FakeQuery[] = [];
  get processInspectionSupported(): boolean { return this.options.processInspectionSupported === true; }
  readonly queryProcessUsage = new Map<ClaudeSdkQuery, readonly DurableProcessUsage[]>();
  readonly terminatedQueryProcesses: Array<{
    readonly query: ClaudeSdkQuery;
    readonly pid: number;
    readonly processInstanceId: string;
  }> = [];
  processTerminationFailure = false;
  retirementFailure = false;
  readonly retiredQueries: ClaudeSdkQuery[] = [];
  async retireQuery(query: ClaudeSdkQuery): Promise<void> {
    this.retiredQueries.push(query);
    if (this.retirementFailure) throw new Error("The controlled Query has not confirmed exit.");
  }
  inspectQueryProcesses(query: ClaudeSdkQuery): Promise<readonly DurableProcessUsage[]> {
    return Promise.resolve(this.queryProcessUsage.get(query) ?? []);
  }
  terminateQueryProcess(
    query: ClaudeSdkQuery,
    input: { readonly pid: number; readonly processInstanceId: string }
  ): Promise<void> {
    if (this.processTerminationFailure) {
      return Promise.reject(new Error("The fake Query process exit is unconfirmed."));
    }
    const usage = this.queryProcessUsage.get(query);
    if (usage?.some((process) => process.pid === input.pid && process.ownerToken === input.processInstanceId) !== true) {
      return Promise.reject(new Error("The fake Query process fence is stale."));
    }
    this.terminatedQueryProcesses.push({ query, ...input });
    this.queryProcessUsage.delete(query);
    return Promise.resolve();
  }
  readonly sessions = new Map<string, ClaudeSdkSessionInfo>();
  readonly messages = new Map<string, readonly ClaudeSdkSessionMessage[]>();
  readonly deleted: string[] = [];
  readonly forks: { readonly sourceId: string; readonly options: ClaudeSdkForkOptions }[] = [];
  readonly pendingForkIds = new Set<string>();
  forkHandler?: (sessionId: string, options: ClaudeSdkForkOptions) => Promise<{ readonly sessionId: string }>;
  readonly listOptions: ClaudeSdkListSessionsOptions[] = [];
  closeSessionOperationsCalls = 0;
  closeSessionOperationsFailure = false;
  readonly messageOptions: {
    readonly sessionId: string;
    readonly options: ClaudeSdkGetSessionMessagesOptions;
  }[] = [];
  readonly infoOptions: {
    readonly sessionId: string;
    readonly options: { readonly dir: string; readonly signal?: AbortSignal };
  }[] = [];
  readonly probeInputs: ClaudeSdkProbeInput[] = [];
  readonly options: FakeRuntimeOptions;
  probeInitialization: ClaudeSdkInitializationResult | undefined = initialization();
  queryInitialization: ClaudeSdkInitializationResult = initialization();
  probeCliVersion: string | undefined = "2.1.321";
  probeApiKeySource: string | undefined = "none";
  queryFailure: unknown = undefined;
  admitTurns: boolean;

  constructor(options: FakeRuntimeOptions = {}) {
    this.options = options;
    this.admitTurns = options.autoAdmitTurns !== false;
  }

  probe(input: ClaudeSdkProbeInput) {
    this.probeInputs.push(input);
    return Promise.resolve({
      installed: this.options.probeInstalled ?? true,
      packageVersion: this.packageVersion,
      ...(this.probeInitialization === undefined ? {} : { initialization: this.probeInitialization }),
      ...(this.probeCliVersion === undefined ? {} : { cliVersion: this.probeCliVersion }),
      ...(this.probeApiKeySource === undefined ? {} : { apiKeySource: this.probeApiKeySource }),
      ...(this.options.probeDiagnostic === undefined ? {} : { diagnostic: this.options.probeDiagnostic })
    });
  }

  query(params: ClaudeSdkQueryParams): Promise<ClaudeSdkQuery> {
    if (this.queryFailure !== undefined) return Promise.reject(this.queryFailure);
    const nativeSessionId = params.options.resume ?? params.options.sessionId;
    if (nativeSessionId === undefined) throw new Error("Fake Query requires a native Session ID.");
    const query = new FakeQuery(params, this.queryInitialization, this.options.leaveOutputOpenOnClose ?? false,
      this.options.pauseAfterFirstInput ?? false);
    this.queries.push(query);
    if (this.processInspectionSupported) {
      const ordinal = this.queries.length;
      this.queryProcessUsage.set(query, [{
        ownerToken: `10000000-0000-4000-8000-${String(700 + ordinal).padStart(12, "0")}`,
        pid: 700 + ordinal,
        cpuPercent: 7.5,
        memoryKb: 8_192,
        processCount: 2
      }]);
    }
    if (params.options.sessionId !== undefined && this.persistFreshMetadata) this.sessions.set(nativeSessionId, sessionInfo(nativeSessionId));
    if (params.options.sessionStoreAccess !== undefined) {
      queueMicrotask(() => query.push({
        ...systemInit(this.options.initialSessionIdOverride ?? nativeSessionId),
        ...this.options.initialFrameOverrides
      }));
    }
    if (this.options.deferInputConsumption !== true) {
      void query.consumeInput((message) => {
        if (this.admitTurns) {
          query.push({
            ...systemInit(this.options.initialSessionIdOverride ?? nativeSessionId),
            ...(Array.isArray(params.options.tools) ? { tools: [...params.options.tools] } : {}),
            ...(this.options.initialPermissionMode === undefined
              ? {}
              : { permissionMode: this.options.initialPermissionMode }),
            ...this.options.initialFrameOverrides,
            ...(params.options.persistSession ? {} : {
                cwd: params.options.cwd,
                model: params.options.model,
                permissionMode: params.options.permissionMode
              })
          });
        }
        if (this.options.autoReplayInputs !== false && params.options.extraArgs?.["replay-user-messages"] === null) {
          query.push({ ...message, isReplay: true, session_id: nativeSessionId });
        }
        return message;
      });
    }
    return Promise.resolve(query);
  }

  getSessionInfo(sessionId: string, options: { readonly dir: string; readonly signal?: AbortSignal }): Promise<ClaudeSdkSessionInfo | undefined> {
    this.infoOptions.push({ sessionId, options });
    return Promise.resolve(this.sessions.get(sessionId));
  }

  getSessionMessages(
    sessionId: string,
    options: ClaudeSdkGetSessionMessagesOptions
  ): Promise<readonly ClaudeSdkSessionMessage[]> {
    this.messageOptions.push({ sessionId, options });
    return Promise.resolve(this.messages.get(sessionId) ?? []);
  }

  listSessions(options: ClaudeSdkListSessionsOptions): Promise<readonly ClaudeSdkSessionInfo[]> {
    this.listOptions.push(options);
    return Promise.resolve([...this.sessions.values()].slice(options.offset, options.offset + options.limit));
  }

  deleteSession(sessionId: string): Promise<void> {
    this.deleted.push(sessionId);
    this.sessions.delete(sessionId);
    return Promise.resolve();
  }

  ownsSessionFork(sessionId: string): boolean {
    return this.pendingForkIds.has(sessionId);
  }

  async closeSessionOperations(): Promise<void> {
    this.closeSessionOperationsCalls += 1;
    if (this.closeSessionOperationsFailure) throw new Error("The controlled Session SDK cleanup failed.");
  }

  async forkSession(sessionId: string, options: ClaudeSdkForkOptions): Promise<{ readonly sessionId: string }> {
    this.forks.push({ sourceId: sessionId, options });
    if (this.forkHandler !== undefined) return this.forkHandler(sessionId, options);
    const derived = randomUUID();
    this.sessions.set(derived, { ...sessionInfo(derived), cwd: options.dir });
    const source = this.messages.get(sessionId) ?? [];
    const selected = options.upToMessageId === undefined ? source : source.slice(0, source.findIndex((message) => message.uuid === options.upToMessageId) + 1);
    this.messages.set(derived, selected.map((message) => ({ ...message, uuid: randomUUID(), session_id: derived })));
    options.recordSessionId(derived);
    return { sessionId: derived };
  }
}

interface FakeStoredSessionRecord {
  workspaceAuthority: string;
  generation: number;
  adopted: boolean;
  info: ClaudeSdkSessionInfo;
  messages: readonly ClaudeSdkSessionMessage[];
}

interface FakeStoredOperation {
  access: ClaudeSessionStoreOperationAccess;
  state: ClaudeSessionStoreOperationSnapshot["state"];
  childSessionId?: string;
  childReservationConfirmed: boolean;
}

class FakeStoredSessionRuntime implements ClaudeSdkStoredSessionRuntime {
  readonly sessions = new Map<string, FakeStoredSessionRecord>();
  readonly operations = new Map<string, FakeStoredOperation>();
  readonly prepareImportCalls: Parameters<ClaudeSdkStoredSessionRuntime["prepareImport"]>[0][] = [];
  readonly prepareDerivationCalls: Parameters<ClaudeSdkStoredSessionRuntime["prepareDerivation"]>[0][] = [];
  readonly importCalls: { readonly sessionId: string; readonly access: ClaudeSessionStoreOperationAccess }[] = [];
  readonly forkCalls: {
    readonly sessionId: string;
    readonly dir: string;
    readonly access: ClaudeSessionStoreOperationAccess;
    readonly upToMessageId?: string;
  }[] = [];
  readonly infoCalls: { readonly sessionId: string; readonly access: ClaudeSessionStoreSessionAccess | ClaudeSessionStoreOperationAccess }[] = [];
  readonly messageCalls: { readonly sessionId: string; readonly access: ClaudeSessionStoreSessionAccess | ClaudeSessionStoreOperationAccess }[] = [];
  readonly deleteCalls: { readonly sessionId: string; readonly access: ClaudeSessionStoreSessionAccess | ClaudeSessionStoreOperationAccess }[] = [];
  readonly claimCalls: { readonly workspaceAuthority: string; readonly sessionId: string }[] = [];
  readonly #runtime: FakeSdkRuntime;

  constructor(runtime: FakeSdkRuntime) {
    this.#runtime = runtime;
  }

  async prepareImport(input: Parameters<ClaudeSdkStoredSessionRuntime["prepareImport"]>[0]): Promise<ClaudeSessionStoreOperationAccess> {
    this.prepareImportCalls.push(input);
    return this.#prepare(input, "import");
  }

  async prepareDerivation(input: Parameters<ClaudeSdkStoredSessionRuntime["prepareDerivation"]>[0]): Promise<ClaudeSessionStoreOperationAccess> {
    this.prepareDerivationCalls.push(input);
    return this.#prepare(input, "durable");
  }

  async readOperation(access: ClaudeSessionStoreOperationAccess): Promise<ClaudeSessionStoreOperationSnapshot> {
    const operation = this.#operation(access);
    const source = this.sessions.get(access.source.sessionId);
    return {
      operationId: access.operationId,
      generation: access.generation,
      sourceKind: access.source.kind,
      sourceWorkspaceAuthority: access.source.workspaceAuthority,
      targetWorkspaceAuthority: access.target.workspaceAuthority,
      sourceSessionId: access.source.sessionId,
      state: operation.state,
      sourceProjectKeyCaptured: true,
      targetProjectKeyCaptured: true,
      sourceEntryCount: source?.messages.length ?? 0,
      sourceBytes: 0,
      ...(operation.childSessionId === undefined ? {} : { childSessionId: operation.childSessionId }),
      childReservationConfirmed: operation.childReservationConfirmed,
      revision: 1
    };
  }

  async recoverOperation(input: Parameters<ClaudeSdkStoredSessionRuntime["recoverOperation"]>[0]): Promise<ClaudeSessionStoreOperationAccess> {
    const operation = this.operations.get(input.operationId);
    if (operation === undefined
      || operation.access.target.workspaceAuthority !== input.targetWorkspaceAuthority
      || input.expectedChildSessionId !== undefined && operation.childSessionId !== input.expectedChildSessionId) {
      throw new Error("Stored operation is unavailable.");
    }
    return operation.access;
  }

  async cleanupOperation(
    access: ClaudeSessionStoreOperationAccess,
    input: { readonly expectedChildSessionId?: string } = {}
  ): Promise<ClaudeSessionStoreOperationSnapshot> {
    const operation = this.#operation(access);
    if (input.expectedChildSessionId !== undefined && operation.childSessionId !== input.expectedChildSessionId) {
      throw new Error("Stored operation child changed.");
    }
    if (operation.state !== "adopted" && operation.childSessionId !== undefined) {
      this.sessions.delete(operation.childSessionId);
    }
    operation.state = "cleaned";
    return await this.readOperation(access);
  }

  async discardImport(access: ClaudeSessionStoreOperationAccess): Promise<void> {
    await this.cleanupOperation(access);
  }

  async adopt(access: ClaudeSessionStoreOperationAccess, sessionId: string): Promise<ClaudeSessionStoreSessionAccess> {
    const operation = this.#operation(access);
    const record = this.sessions.get(sessionId);
    if (operation.childSessionId !== sessionId || record === undefined
      || record.workspaceAuthority !== access.target.workspaceAuthority) {
      throw new Error("Stored child is unavailable for adoption.");
    }
    operation.state = "adopted";
    record.adopted = true;
    return this.#sessionAccess(record, sessionId);
  }

  async claim(input: Parameters<ClaudeSdkStoredSessionRuntime["claim"]>[0]): Promise<ClaudeSessionStoreSessionAccess> {
    this.claimCalls.push(input);
    const record = this.sessions.get(input.sessionId);
    if (record === undefined || !record.adopted || record.workspaceAuthority !== input.workspaceAuthority) {
      throw new Error("Stored Session is unavailable.");
    }
    return this.#sessionAccess(record, input.sessionId);
  }

  async rebind(input: Parameters<ClaudeSdkStoredSessionRuntime["rebind"]>[0]): Promise<ClaudeSessionStoreSessionAccess> {
    const record = this.sessions.get(input.sessionId);
    if (record === undefined || !record.adopted || record.workspaceAuthority !== input.workspaceAuthority
      || record.generation !== input.expectedGeneration) throw new Error("Stored Session generation changed.");
    record.generation = INSTANCE_GENERATION;
    return this.#sessionAccess(record, input.sessionId);
  }

  async importSession(
    sessionId: string,
    options: Parameters<ClaudeSdkStoredSessionRuntime["importSession"]>[1]
  ): Promise<void> {
    this.importCalls.push({ sessionId, access: options.access });
    const operation = this.#operation(options.access);
    const info = this.#runtime.sessions.get(sessionId);
    if (info === undefined || options.access.source.kind !== "import") throw new Error("Filesystem source is unavailable.");
    this.sessions.set(sessionId, {
      workspaceAuthority: options.access.source.workspaceAuthority,
      generation: INSTANCE_GENERATION,
      adopted: false,
      info: { ...info },
      messages: [...(this.#runtime.messages.get(sessionId) ?? [])]
    });
    operation.state = "ready";
  }

  async forkSession(
    sessionId: string,
    options: Parameters<ClaudeSdkStoredSessionRuntime["forkSession"]>[1]
  ): Promise<{ readonly sessionId: string }> {
    this.forkCalls.push({
      sessionId,
      dir: options.dir,
      access: options.access,
      ...(options.upToMessageId === undefined ? {} : { upToMessageId: options.upToMessageId })
    });
    const operation = this.#operation(options.access);
    const source = this.sessions.get(sessionId);
    if (source === undefined || source.workspaceAuthority !== options.access.source.workspaceAuthority) {
      throw new Error("Stored source is unavailable.");
    }
    const boundary = options.upToMessageId === undefined
      ? source.messages.length
      : source.messages.findIndex((message) => message.uuid === options.upToMessageId) + 1;
    if (boundary < 1 && options.upToMessageId !== undefined) throw new Error("Stored fork boundary is unavailable.");
    const childSessionId = randomUUID();
    this.sessions.set(childSessionId, {
      workspaceAuthority: options.access.target.workspaceAuthority,
      generation: INSTANCE_GENERATION,
      adopted: false,
      info: { ...source.info, sessionId: childSessionId, cwd: options.dir },
      messages: source.messages.slice(0, boundary).map((message) => ({
        ...message,
        uuid: randomUUID(),
        session_id: childSessionId
      }))
    });
    operation.childSessionId = childSessionId;
    operation.childReservationConfirmed = true;
    operation.state = "child_reserved";
    options.recordSessionId(childSessionId);
    return { sessionId: childSessionId };
  }

  getSessionInfo(
    sessionId: string,
    options: Parameters<ClaudeSdkStoredSessionRuntime["getSessionInfo"]>[1]
  ): Promise<ClaudeSdkSessionInfo | undefined> {
    this.infoCalls.push({ sessionId, access: options.access });
    this.#assertAccess(sessionId, options.access);
    return Promise.resolve(this.sessions.get(sessionId)?.info);
  }

  getSessionMessages(
    sessionId: string,
    options: Parameters<ClaudeSdkStoredSessionRuntime["getSessionMessages"]>[1]
  ): Promise<readonly ClaudeSdkSessionMessage[]> {
    this.messageCalls.push({ sessionId, access: options.access });
    this.#assertAccess(sessionId, options.access);
    return Promise.resolve(this.sessions.get(sessionId)?.messages ?? []);
  }

  deleteSession(
    sessionId: string,
    options: Parameters<ClaudeSdkStoredSessionRuntime["deleteSession"]>[1]
  ): Promise<void> {
    this.deleteCalls.push({ sessionId, access: options.access });
    this.#assertAccess(sessionId, options.access);
    this.sessions.delete(sessionId);
    return Promise.resolve();
  }

  ownsOperation(operationId: string): boolean {
    return this.operations.has(operationId);
  }

  #prepare(
    input: Parameters<ClaudeSdkStoredSessionRuntime["prepareImport"]>[0],
    sourceKind: "import" | "durable"
  ): ClaudeSessionStoreOperationAccess {
    const existing = this.operations.get(input.operationId);
    if (existing !== undefined) return existing.access;
    const access: ClaudeSessionStoreOperationAccess = {
      kind: "operation",
      operationId: input.operationId,
      generation: INSTANCE_GENERATION,
      source: {
        kind: sourceKind,
        workspaceAuthority: input.sourceWorkspaceAuthority,
        sessionId: input.sourceSessionId
      },
      target: { workspaceAuthority: input.targetWorkspaceAuthority }
    };
    this.operations.set(input.operationId, {
      access,
      state: sourceKind === "import" ? "importing" : "ready",
      childReservationConfirmed: false
    });
    return access;
  }

  #operation(access: ClaudeSessionStoreOperationAccess): FakeStoredOperation {
    const operation = this.operations.get(access.operationId);
    if (operation === undefined || operation.access !== access) throw new Error("Stored operation access changed.");
    return operation;
  }

  #assertAccess(
    sessionId: string,
    access: ClaudeSessionStoreSessionAccess | ClaudeSessionStoreOperationAccess
  ): void {
    const record = this.sessions.get(sessionId);
    if (record === undefined) return;
    if (access.kind === "session") {
      if (!record.adopted || access.sessionId !== sessionId
        || access.workspaceAuthority !== record.workspaceAuthority) throw new Error("Stored Session access changed.");
      return;
    }
    const operation = this.#operation(access);
    const permitted = access.source.sessionId === sessionId
      || operation.childSessionId === sessionId;
    if (!permitted) throw new Error("Stored operation does not own this Session.");
  }

  #sessionAccess(record: FakeStoredSessionRecord, sessionId: string): ClaudeSessionStoreSessionAccess {
    return {
      kind: "session",
      generation: record.generation,
      workspaceAuthority: record.workspaceAuthority,
      sessionId
    };
  }
}

class FakeQuery implements ClaudeSdkQuery {
  readonly params: ClaudeSdkQueryParams;
  readonly receivedInputs: ClaudeSdkUserMessage[] = [];
  readonly permissionCalls: string[] = [];
  readonly modelCalls: (string | undefined)[] = [];
  readonly settingCalls: Readonly<Record<string, unknown>>[] = [];
  readonly stopTaskCalls: string[] = [];
  readonly #initialization: ClaudeSdkInitializationResult;
  readonly #output = new AsyncOutput();
  readonly #leaveOutputOpenOnClose: boolean;
  readonly #pauseAfterFirstInput: boolean;
  #resumeInput?: () => void;
  interruptHandler: () => Promise<{ readonly still_queued?: readonly string[] } | undefined> = async () => ({
    still_queued: []
  });
  interruptCalls = 0;
  closeCalls = 0;
  settingsHandler: (settings: Readonly<Record<string, unknown>>) => Promise<void> = async () => {};

  constructor(
    params: ClaudeSdkQueryParams,
    initializationResult: ClaudeSdkInitializationResult,
    leaveOutputOpenOnClose: boolean,
    pauseAfterFirstInput: boolean
  ) {
    this.params = params;
    this.#initialization = initializationResult;
    this.#leaveOutputOpenOnClose = leaveOutputOpenOnClose;
    this.#pauseAfterFirstInput = pauseAfterFirstInput;
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.#output[Symbol.asyncIterator]();
  }

  async consumeInput(onMessage: (message: ClaudeSdkUserMessage) => ClaudeSdkUserMessage): Promise<void> {
    for await (const message of this.params.prompt) {
      this.receivedInputs.push(onMessage(message));
      if (this.#pauseAfterFirstInput && this.receivedInputs.length === 1) {
        await new Promise<void>((resolvePromise) => { this.#resumeInput = resolvePromise; });
      }
    }
  }

  resumeInputs(): void {
    this.#resumeInput?.();
    this.#resumeInput = undefined;
  }

  push(message: unknown): void {
    if (typeof message === "object" && message !== null && !Array.isArray(message)
      && (message as Record<string, unknown>)["type"] === "result") {
      const envelope = message as Record<string, unknown>;
      const userMessageUuid = this.receivedInputs.at(-1)?.uuid;
      this.#output.push({
        ...envelope,
        ...(envelope["origin"] === undefined ? { origin: { kind: "human" } } : {}),
        ...(envelope["user_message_uuid"] === undefined && userMessageUuid !== undefined
          ? { user_message_uuid: userMessageUuid }
          : {})
      });
      return;
    }
    this.#output.push(message);
  }

  endOutput(): void {
    this.#output.close();
  }

  interrupt(): Promise<{ readonly still_queued?: readonly string[] } | undefined> {
    this.interruptCalls += 1;
    return this.interruptHandler();
  }

  stopTask(taskId: string): Promise<void> {
    this.stopTaskCalls.push(taskId);
    return Promise.resolve();
  }

  setPermissionMode(mode: string): Promise<void> {
    this.permissionCalls.push(mode);
    return Promise.resolve();
  }

  setModel(model?: string): Promise<void> {
    this.modelCalls.push(model);
    return Promise.resolve();
  }

  applyFlagSettings(settings: Readonly<Record<string, unknown>>): Promise<void> {
    this.settingCalls.push(settings);
    return this.settingsHandler(settings);
  }

  initializationResult(): Promise<ClaudeSdkInitializationResult> {
    return Promise.resolve(this.#initialization);
  }

  supportedModels() {
    return Promise.resolve(this.#initialization.models);
  }

  accountInfo() {
    return Promise.resolve(this.#initialization.account);
  }

  close(): void {
    this.closeCalls += 1;
    this.resumeInputs();
    void this.params.prompt[Symbol.asyncIterator]().return?.();
    if (!this.#leaveOutputOpenOnClose) this.#output.close();
  }
}

class AsyncOutput implements AsyncIterable<unknown>, AsyncIterator<unknown> {
  readonly #values: unknown[] = [];
  readonly #readers: ((result: IteratorResult<unknown>) => void)[] = [];
  #closed = false;

  push(value: unknown): void {
    const reader = this.#readers.shift();
    if (reader !== undefined) reader({ value, done: false });
    else this.#values.push(value);
  }

  close(): void {
    this.#closed = true;
    for (const reader of this.#readers.splice(0)) reader({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<unknown>> {
    const value = this.#values.shift();
    if (value !== undefined) return Promise.resolve({ value, done: false });
    if (this.#closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolvePromise) => this.#readers.push(resolvePromise));
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this;
  }
}

function adapterFor(
  runtime: FakeSdkRuntime,
  options: Partial<ClaudeCodeAdapterOptions> = {}
): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter({
    ...options,
    instanceGeneration: options.instanceGeneration ?? INSTANCE_GENERATION,
    runtime,
    initializationTimeoutMs: options.initializationTimeoutMs ?? 500,
    admissionTimeoutMs: options.admissionTimeoutMs ?? 500,
    teardownTimeoutMs: options.teardownTimeoutMs ?? 50
  });
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function createInput(overrides: Partial<CreateNativeSessionInput> = {}): CreateNativeSessionInput {
  return {
    target,
    fastMode: false,
    permissionMode: "ask",
    nativeStart: { kind: "new" },
    ...overrides
  };
}

function contextFor(
  binding?: NativeSessionBinding,
  overrides: {
    readonly operationId?: string;
    readonly requestInteraction?: (interaction: InteractionPayload) => Promise<InteractionDecision>;
    readonly generation?: number;
    readonly backendInstanceGeneration?: number;
    readonly target?: TargetDescriptor;
    readonly runtimePolicy?: "review_read_only";
  } = {}
): { readonly context: AdapterContext; readonly events: EventPayload[] } {
  const events: EventPayload[] = [];
  const context: AdapterContext = {
    sessionId: "product-session",
    generation: overrides.generation ?? 1,
    backendInstanceGeneration: overrides.backendInstanceGeneration ?? INSTANCE_GENERATION,
    target: overrides.target ?? target,
    ...(overrides.runtimePolicy === undefined ? {} : { runtimePolicy: overrides.runtimePolicy }),
    ...(binding === undefined ? {} : { binding }),
    ...(overrides.operationId === undefined ? {} : { operationId: overrides.operationId }),
    signal: new AbortController().signal,
    emit: async (payload) => {
      events.push(payload);
    },
    requestInteraction: overrides.requestInteraction ?? (async () => ({ kind: "cancelled" })),
    artifactCapacityBytes: 1024,
    storeArtifact: async () => {
      throw new Error("Artifacts are not expected in these tests.");
    }
  };
  return { context, events };
}

function textPrompt(text: string) {
  return { text, images: [], files: [], mentions: [], disposition: "prompt" as const };
}

function asyncFreshRuntime(runtime: FakeSdkRuntime, owner: ClaudeFreshContextOwner): ClaudeSdkRuntime {
  const remote = Object.create(runtime) as ClaudeSdkRuntime;
  const operations = {
    reserve: async (identity) => owner.reserve(identity),
    getForBinding: async (input) => owner.getForBinding(input),
    getForOperation: async (operationId) => owner.getForOperation(operationId),
    claim: async (input, proof) => owner.claim(input, proof),
    recover: async (identity, proof) => owner.recover(identity, proof),
    hasPendingSource: async (input) => owner.hasPendingSource(input),
    markSourceRetired: async (input) => owner.markSourceRetired(input),
    adopt: async (identity, proof) => owner.adopt(identity, proof),
    cleanup: async (identity, proof) => owner.cleanup(identity, proof),
    deleteEmptyBinding: async (input, proof) => owner.deleteEmptyBinding(input, proof)
  } satisfies ClaudeSdkFreshContextRuntime;
  Object.defineProperty(remote, "freshContexts", { value: operations });
  return remote;
}

async function emptyContextFixture(options: Partial<ClaudeCodeAdapterOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "joko-claude-empty-owned-"));
  const runtime = new FakeSdkRuntime();
  runtime.freshContexts = new ClaudeFreshContextOwner({ rootDirectory: directory, namespace: "backend-empty", generation: INSTANCE_GENERATION });
  const adapter = adapterFor(runtime, options);
  const sourceBinding = await adapter.createSession(createInput(), contextFor().context);
  const sourceContext = contextFor(sourceBinding, { operationId: "empty-owned-navigation" }).context;
  const result = await adapter.navigateTree({ kind: "session_start" }, false, sourceContext, undefined, { recordBinding: () => undefined });
  if (result.kind !== "replacement") throw new Error("Expected an empty context.");
  const lifecycle = {
    operationId: sourceContext.operationId!, kind: "navigate" as const, sourceSessionId: sourceContext.sessionId,
    sourceBinding, sessionId: sourceContext.sessionId, sourceTarget: target, target, binding: result.binding
  };
  await adapter.closeSession(sourceBinding, sourceContext);
  await adapter.adoptNativeSessionDerivation(lifecycle, sourceContext.signal);
  runtime.persistFreshMetadata = false;
  const context = contextFor(result.binding, { generation: result.binding.generation, operationId: "empty-owned-input" }).context;
  await adapter.resumeSession(result.binding, context);
  return { adapter, runtime, binding: result.binding, context, lifecycle, directory };
}

function textResourceSeed(overrides: Partial<NonNullable<Awaited<ReturnType<NonNullable<ClaudeCodeAdapterOptions["resolveTextResources"]>>>[number]>> = {}) {
  return {
    id: "approved-skill-one",
    kind: "skill" as const,
    name: "Approved workflow",
    revision: "sha256:approved-resource-revision",
    resourceVersion: 7n,
    version: "1.0.0",
    content: "Follow the approved workflow without reading ambient settings.",
    assertCurrent: vi.fn(),
    ...overrides
  };
}

function resourceMention(seed: ReturnType<typeof textResourceSeed>, runtimeGeneration: number) {
  return {
    kind: "resource" as const,
    label: seed.name,
    reference: seed.id,
    discoveredRevision: seed.revision,
    resourceVersion: seed.resourceVersion.toString(10),
    runtimeGeneration
  };
}

function initialization(): ClaudeSdkInitializationResult {
  return {
    models: [
      {
        value: "model-a",
        resolvedModel: "model-a-20260801",
        displayName: "Model A",
        description: "Primary model",
        supportsFastMode: true,
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "max"]
      },
      {
        value: "model-b",
        displayName: "Model B",
        description: "Secondary model",
        supportsFastMode: false,
        supportsEffort: true,
        supportedEffortLevels: ["low", "high", "max"]
      }
    ],
    account: {}
  };
}

function systemInit(sessionId: string) {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    uuid: randomUUID(),
    claude_code_version: "2.1.321",
    apiKeySource: "none",
    cwd: process.cwd(),
    model: "model-a",
    permissionMode: "default",
    effort: "high",
    tools: ["Read", "Edit", "Bash"],
    mcp_servers: [],
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
    capabilities: ["interrupt_receipt_v1"]
  };
}

function streamEvent(sessionId: string, event: Readonly<Record<string, unknown>>) {
  return {
    type: "stream_event",
    event,
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: sessionId
  };
}

function imageAttachment() {
  const data = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  return { data, blob: { id: "image-artifact", sha256: createHash("sha256").update(data).digest("hex"), byteLength: data.byteLength, mimeType: "image/png" } };
}

function childStreamEvent(
  sessionId: string,
  parentToolUseId: string,
  event: Readonly<Record<string, unknown>>
) {
  return {
    ...streamEvent(sessionId, event),
    parent_tool_use_id: parentToolUseId
  };
}

function assistantMessage(sessionId: string, uuid: string, content: readonly Readonly<Record<string, unknown>>[]) {
  return {
    type: "assistant",
    message: {
      id: `message-${uuid}`,
      role: "assistant",
      model: "model-a",
      content,
      stop_reason: null,
      usage: {}
    },
    parent_tool_use_id: null,
    uuid,
    session_id: sessionId
  };
}

function childAssistantMessage(
  sessionId: string,
  uuid: string,
  parentToolUseId: string,
  content: readonly Readonly<Record<string, unknown>>[],
  model = "model-a"
) {
  return {
    ...assistantMessage(sessionId, uuid, content),
    message: {
      id: `message-${uuid}`,
      role: "assistant",
      model,
      content,
      stop_reason: null,
      usage: {}
    },
    parent_tool_use_id: parentToolUseId
  };
}

function userToolResult(
  sessionId: string,
  uuid: string,
  toolUseId: string,
  content: string | readonly { type: string; text: string }[],
  isError: boolean
) {
  return {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }]
    },
    parent_tool_use_id: null,
    uuid,
    session_id: sessionId
  };
}

function childUserToolResult(
  sessionId: string,
  uuid: string,
  parentToolUseId: string,
  toolUseId: string,
  content: string,
  isError: boolean
) {
  return {
    ...userToolResult(sessionId, uuid, toolUseId, content, isError),
    parent_tool_use_id: parentToolUseId
  };
}

function childToolProgress(
  sessionId: string,
  parentToolUseId: string,
  toolUseId: string,
  toolName: string,
  elapsedTimeSeconds: number
) {
  return {
    type: "tool_progress",
    tool_use_id: toolUseId,
    tool_name: toolName,
    parent_tool_use_id: parentToolUseId,
    elapsed_time_seconds: elapsedTimeSeconds,
    uuid: randomUUID(),
    session_id: sessionId
  };
}

function taskStarted(
  sessionId: string,
  taskId: string,
  toolUseId: string,
  options: {
    readonly taskType: string;
    readonly description: string;
    readonly prompt?: string;
  }
) {
  return {
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: toolUseId,
    description: options.description,
    task_type: options.taskType,
    ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
    is_backgrounded: true,
    uuid: randomUUID(),
    session_id: sessionId
  };
}

function taskProgress(
  sessionId: string,
  taskId: string,
  toolUseId: string,
  options: {
    readonly totalTokens: number;
    readonly toolUses: number;
    readonly durationMs: number;
    readonly lastToolName?: string;
    readonly summary?: string;
  }
) {
  return {
    type: "system",
    subtype: "task_progress",
    task_id: taskId,
    tool_use_id: toolUseId,
    description: "Native task",
    usage: {
      total_tokens: options.totalTokens,
      tool_uses: options.toolUses,
      duration_ms: options.durationMs
    },
    ...(options.lastToolName === undefined ? {} : { last_tool_name: options.lastToolName }),
    ...(options.summary === undefined ? {} : { summary: options.summary }),
    uuid: randomUUID(),
    session_id: sessionId
  };
}

function taskNotification(
  sessionId: string,
  taskId: string,
  toolUseId: string,
  options: {
    readonly status: "completed" | "failed" | "stopped";
    readonly summary: string;
    readonly outputFile: string;
    readonly totalTokens: number;
    readonly toolUses: number;
    readonly durationMs: number;
  }
) {
  return {
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    tool_use_id: toolUseId,
    status: options.status,
    output_file: options.outputFile,
    summary: options.summary,
    usage: {
      total_tokens: options.totalTokens,
      tool_uses: options.toolUses,
      duration_ms: options.durationMs
    },
    uuid: randomUUID(),
    session_id: sessionId
  };
}

function resultMessage(
  sessionId: string,
  options: {
    readonly result: string;
    readonly totalCostUsd: number;
    readonly terminalReason?: string;
  }
) {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 100,
    duration_api_ms: 90,
    is_error: false,
    num_turns: 1,
    result: options.result,
    stop_reason: "end_turn",
    total_cost_usd: options.totalCostUsd,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 2,
      cache_creation_input_tokens: 1
    },
    modelUsage: {
      "model-a": {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 2,
        cacheCreationInputTokens: 1,
        webSearchRequests: 0,
        costUSD: options.totalCostUsd,
        contextWindow: 200_000,
        maxOutputTokens: 32_000
      }
    },
    permission_denials: [],
    terminal_reason: options.terminalReason ?? "completed",
    uuid: randomUUID(),
    session_id: sessionId
  };
}

function automaticContinuationResult(sessionId: string, result: string, totalCostUsd: number) {
  return {
    ...resultMessage(sessionId, { result, totalCostUsd }),
    origin: { kind: "task-notification" },
    // Explicit null prevents the fake Query from filling the last human UUID;
    // the projection normalizes it to the fixed SDK's absent meta-turn field.
    user_message_uuid: null
  };
}

function permissionOptions(requestId: string, toolUseID: string): ClaudeCanUseToolOptions {
  return {
    signal: new AbortController().signal,
    toolUseID,
    requestId
  };
}

function historyMessage(
  type: ClaudeSdkSessionMessage["type"],
  uuid: string,
  sessionId: string,
  message: unknown
): ClaudeSdkSessionMessage {
  return {
    type,
    uuid,
    session_id: sessionId,
    message,
    parent_tool_use_id: null,
    parent_agent_id: null
  };
}

function sessionInfo(sessionId: string): ClaudeSdkSessionInfo {
  return {
    sessionId,
    summary: "Native Session",
    lastModified: Date.now(),
    cwd: process.cwd()
  };
}

async function eventually(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Condition was not met before timeout.");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1));
  }
}

const navigationAuthority = { recordBinding: (): never => { throw new Error("Unexpected native context replacement."); } };
