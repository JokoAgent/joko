import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteRpcFault, StdioJsonRpcTransport, type JsonRpcRecordChannelHandlers } from "@joko/adapter-codex";
import type { AdapterContext, EventPayload, NativeSessionBinding, PromptInput } from "@joko/core";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recoverAntigravityVerification, validateAntigravityVerificationUrl } from "./antigravity-verification.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { ConnectionManager } from "./connection-manager.js";
import { ExtensionAcpAdapter } from "./extension-acp-adapter.js";
import { decideProviderGroupFailure } from "./provider-group-failure-policy.js";
import { SessionHost } from "./session-host.js";
import {
  ACP_TRANSIENT_RECOVERY_MAX_CONSECUTIVE_ATTEMPTS,
  isAcpTransientEntityNotFoundError,
  isAcpTransientInvalidArgumentError,
  isAntigravityProviderId,
  isSafeSessionRuntimeRecoveryError
} from "./session-runtime-recovery.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
});

describe("Antigravity transient ACP 400/404 classification, runtime teardown, bounded recovery, and verification URLs", () => {
  it("distinguishes Antigravity transient 400/404 from deterministic field-validation 400 and model_not_found", () => {
    const transient400 = "INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
    const transient404 = "NOT_FOUND (code 404): Requested entity was not found.";
    const fieldValidation400 = "INVALID_ARGUMENT (code 400): Request contains an invalid argument. Field temperature must be <= 2.";
    const modelNotFound404 = "NOT_FOUND (code 404): Requested entity was not found (model_not_found).";

    expect(remoteRpcFault(-32001, transient400, undefined, undefined, "session/prompt").acpTransientFault).toBe("invalid_argument");
    expect(remoteRpcFault(-32001, transient404, undefined, undefined, "session/prompt").acpTransientFault).toBe("entity_not_found");
    expect(remoteRpcFault(-32001, fieldValidation400, undefined, undefined, "session/prompt").acpTransientFault).toBeUndefined();
    expect(remoteRpcFault(-32001, modelNotFound404, undefined, undefined, "session/prompt").acpTransientFault).toBeUndefined();
    expect(remoteRpcFault(-32001, transient400, undefined, undefined, "session/new").acpTransientFault).toBeUndefined();

    expect(isAcpTransientInvalidArgumentError({ reason: "acp-request-failed", errorStatus: 400, providerId: "antigravity", message: transient400 })).toBe(true);
    expect(isAcpTransientInvalidArgumentError({ reason: "acp-request-failed", errorStatus: 400, providerId: "openai", message: transient400 })).toBe(false);
    expect(isAcpTransientInvalidArgumentError({ reason: "acp-request-failed", errorStatus: 400, providerId: "antigravity", message: fieldValidation400 })).toBe(false);
    expect(isAcpTransientEntityNotFoundError({ reason: "acp-request-failed", errorStatus: 404, providerId: "antigravity", message: transient404 })).toBe(true);
    expect(isAcpTransientEntityNotFoundError({ reason: "acp-request-failed", errorStatus: 404, providerId: "antigravity", message: modelNotFound404 })).toBe(false);

    // Provider-group policy switches on Antigravity transient 400/404, but stays on field-validation 400 & sdkError invalid_request.
    expect(decideProviderGroupFailure({
      reason: "acp-request-failed", errorStatus: 400, providerId: "antigravity", message: transient400
    }, "run")).toMatchObject({ action: "switch", cause: "failed" });
    expect(decideProviderGroupFailure({
      reason: "acp-request-failed", errorStatus: 404, providerId: "antigravity", message: transient404
    }, "run")).toMatchObject({ action: "switch", cause: "failed" });
    expect(decideProviderGroupFailure({ code: "ACP_TRANSIENT_INVALID_ARGUMENT", errorStatus: 400 }, "run")).toMatchObject({ action: "switch", cause: "failed" });
    expect(decideProviderGroupFailure({ code: "ACP_TRANSIENT_ENTITY_NOT_FOUND", errorStatus: 404 }, "run")).toMatchObject({ action: "switch", cause: "failed" });
    expect(decideProviderGroupFailure({
      reason: "acp-request-failed", errorStatus: 400, providerId: "antigravity", message: fieldValidation400
    }, "run")).toEqual({ action: "stay", why: "invalid-request" });
    expect(decideProviderGroupFailure({
      reason: "acp-request-failed", errorStatus: 400, sdkError: "invalid_request", providerId: "antigravity", message: transient400
    }, "run")).toEqual({ action: "stay", why: "invalid-request" });
    expect(decideProviderGroupFailure({
      reason: "acp-request-failed", errorStatus: 400, providerId: "openai", message: transient400
    }, "run")).toEqual({ action: "stay", why: "invalid-request" });

    expect(isSafeSessionRuntimeRecoveryError({
      code: "ACP_TRANSIENT_INVALID_ARGUMENT", message: transient400, phase: "runtime", retryable: true, stateMayHaveChanged: false, recovery: ""
    })).toBe(true);
    expect(isSafeSessionRuntimeRecoveryError({
      code: "ACP_TRANSIENT_ENTITY_NOT_FOUND", message: transient404, phase: "runtime", retryable: true, stateMayHaveChanged: false, recovery: ""
    })).toBe(true);
    expect(isSafeSessionRuntimeRecoveryError({
      code: "INVALID_ARGUMENT", message: fieldValidation400, phase: "runtime", retryable: false, stateMayHaveChanged: false, recovery: ""
    })).toBe(false);
  });

  const catalog = "unknown model key MODEL_PLACEHOLDER_M535: model not found";
  const executor = "agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED";
  it("limits catalog and executor rebuilds to exact prompt failures with no competing status or account decision", () => {
    expect(isAntigravityProviderId("not-antigravity")).toBe(false);
    expect(isAntigravityProviderId("acp-plugin:_root__agy-acp:agy:account:default")).toBe(true);
    for (const [message, kind] of [[catalog, "model_catalog"], [executor, "executor_step"]]) {
      const match = remoteRpcFault(-32603, "Failed", { error: { message } }, undefined, "session/prompt");
      expect(match.acpTransientFault).toBe(kind);
      expect(JSON.stringify(match)).not.toContain(message);
      expect(remoteRpcFault(-32603, message, undefined, undefined, "session/new").acpTransientFault).toBeUndefined();
      for (const data of [{ status: 400 }, { error: { errorStatus: 429 } }, { reason: "tool-loop" },
        { sdkError: "invalid_request" }, { _meta: { joko: { kind: "auth-required" } } }]) {
        expect(remoteRpcFault(-32603, message, data, undefined, "session/prompt").acpTransientFault).toBeUndefined();
      }
    }
    for (const message of [catalog.replace("M535", "unknown"), executor.replace("250", "-1"), "model not found"]) {
      expect(remoteRpcFault(-32603, message, undefined, undefined, "session/prompt").acpTransientFault).toBeUndefined();
    }
    expect(decideProviderGroupFailure({ code: "ACP_TRANSIENT_MODEL_CATALOG" }, "run")).toEqual({ action: "stay", why: "model-catalog" });
    expect(decideProviderGroupFailure({ code: "ACP_TRANSIENT_EXECUTOR_STEP" }, "run")).toMatchObject({ action: "switch", cause: "failed" });
  });

  it("actively tears down and rebuilds the faulted Antigravity ACP runtime on transient 400/404 but preserves it on field-validation 400", async () => {
    const releases: number[] = [];
    let spawnCount = 0;
    let nextFault: { readonly code: number; readonly message: string } | undefined;

    const adapter = new ExtensionAcpAdapter({
      id: "antigravity",
      generation: 1,
      name: "Antigravity",
      approved: () => true,
      catalogChanged: () => undefined,
      sessionCatalogChanged: () => undefined,
      emitBackground: async () => undefined,
      readBlob: async () => new Uint8Array(),
      open: async () => {
        const instance = ++spawnCount;
        let peer!: JsonRpcRecordChannelHandlers;
        let running = false;
        const transport = new StdioJsonRpcTransport({
          channelFactory: () => ({
            get running() { return running; },
            async start(handlers) { peer = handlers; running = true; },
            async close() { running = false; },
            async write(bytes, admission) {
              if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
              const { id, method } = JSON.parse(bytes.toString("utf8")) as { id?: number; method: string };
              if (id === undefined) return;
              if (method === "initialize") {
                peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\n");
                return;
              }
              if (method === "session/new") {
                peer.onData(JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    sessionId: `native-ag-${instance}`,
                    configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gemini-2.5-pro", options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }] }]
                  }
                }) + "\n");
                return;
              }
              if (method === "session/load") {
                peer.onData(JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gemini-2.5-pro", options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }] }]
                  }
                }) + "\n");
                return;
              }
              if (method === "session/prompt") {
                const fault = nextFault;
                nextFault = undefined;
                if (fault) {
                  peer.onData(JSON.stringify({ jsonrpc: "2.0", id, error: { code: fault.code, message: fault.message } }) + "\n");
                } else {
                  peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }) + "\n");
                }
              }
            }
          })
        });
        return {
          transport,
          assertCurrent: () => undefined,
          release: async () => {
            releases.push(instance);
            await transport.close();
          }
        };
      }
    });
    cleanups.push(() => adapter.dispose());

    const emitted: EventPayload[] = [];
    const target = { id: "target-ag", backendId: "antigravity", displayName: "AG", workspaceRoot: tmpdir(), managed: false, trusted: true } as const;
    const makeContext = (binding?: NativeSessionBinding): AdapterContext => ({
      sessionId: "session-ag",
      generation: 1,
      backendInstanceGeneration: 1,
      target,
      ...(binding ? { binding } : {}),
      signal: new AbortController().signal,
      emit: async (event) => { emitted.push(event); },
      requestInteraction: async () => ({ kind: "cancelled" }),
      artifactCapacityBytes: 1024 * 1024,
      storeArtifact: async () => ({ id: "a", sha256: "0".repeat(64), byteLength: 0, mimeType: "application/octet-stream" })
    });

    const binding = await adapter.createSession({ target, providerId: "antigravity", modelId: "gemini-2.5-pro", fastMode: false, permissionMode: "ask" }, makeContext());
    expect(spawnCount).toBe(1);

    // 1. Field-validation 400 stays non-retryable and does NOT tear down the live ACP process.
    nextFault = { code: -32001, message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument. Field top_p is invalid." };
    await adapter.send({ text: "bad field", images: [], files: [], mentions: [], disposition: "prompt" }, makeContext(binding));
    await vi.waitFor(() => expect(emitted.some((event) => event.type === "done" && event.outcome === "failed")).toBe(true));
    expect(emitted.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "ACP_PROMPT_INTERRUPTED", retryable: false }
    });
    expect(releases).toEqual([]);

    // 2. Transient Antigravity 400 emits ACP_TRANSIENT_INVALID_ARGUMENT and actively tears down the faulted runtime.
    emitted.length = 0;
    nextFault = { code: -32001, message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." };
    await adapter.send({ text: "transient 400", images: [], files: [], mentions: [], disposition: "prompt" }, makeContext(binding));
    await vi.waitFor(() => expect(emitted.some((event) => event.type === "done" && event.outcome === "failed")).toBe(true));
    expect(emitted.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "ACP_TRANSIENT_INVALID_ARGUMENT", retryable: true, stateMayHaveChanged: false }
    });
    await vi.waitFor(() => expect(releases).toEqual([1]));

    // 3. Subsequent turn rebuilds a fresh ACP runtime (spawnCount = 2) via resumeSession and handles transient 404 teardown too.
    emitted.length = 0;
    await adapter.resumeSession(binding, makeContext(binding));
    expect(spawnCount).toBe(2);
    nextFault = { code: -32001, message: "NOT_FOUND (code 404): Requested entity was not found." };
    await adapter.send({ text: "continue after 400", images: [], files: [], mentions: [], disposition: "follow_up" }, makeContext(binding));
    await vi.waitFor(() => expect(emitted.some((event) => event.type === "done" && event.outcome === "failed")).toBe(true));
    expect(emitted.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "ACP_TRANSIENT_ENTITY_NOT_FOUND", retryable: true, stateMayHaveChanged: false }
    });
    await vi.waitFor(() => expect(releases).toEqual([1, 2]));
    for (const [message, code] of [[catalog, "ACP_TRANSIENT_MODEL_CATALOG"], [executor, "ACP_TRANSIENT_EXECUTOR_STEP"]] as const) {
      emitted.length = 0;
      await adapter.resumeSession(binding, makeContext(binding));
      nextFault = { code: -32603, message: "private details: " + message };
      await adapter.send({ text: "Follow up", images: [], files: [], mentions: [], disposition: "follow_up" }, makeContext(binding));
      await vi.waitFor(() => expect(releases).toHaveLength(spawnCount));
      expect(emitted.find(event => event.type === "error")).toMatchObject({ error: { code, retryable: true } });
      expect(JSON.stringify(emitted)).not.toContain("private details");
    }
    expect(spawnCount).toBe(4);
  });

  it.each(["400/404", "catalog", "executor"] as const)("bounds Antigravity recovery and preserves the original context for %s", async kind => {
    const root = mkdtempSync(join(tmpdir(), "joko-ag-recovery-"));
    const managed = join(root, "managed");
    const project = join(root, "project");
    mkdirSync(managed);
    mkdirSync(project);
    const store = new OperationalStore(join(managed, "op.db"));
    const connections = new ConnectionManager(store);
    const challenge = connections.issuePairing("AG Tester");
    const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "AG Tester" });
    const connection = store.getConnection(paired.connection.id);
    const artifacts = new ArtifactStore({
      rootDirectory: join(managed, "artifacts"),
      repository: new OperationalArtifactRepository(store),
      ingestRoots: [root]
    });
    await artifacts.initialize();

    const dispatched: Array<{ readonly sessionId: string; readonly input: PromptInput }> = [];
    let mode: "fail-empty" | "succeed-then-fail" = "fail-empty";
    let turnNumber = 0;

    const adapter = new FakeBackendAdapter({
      ...PI_LIKE_PROFILE,
      id: "antigravity",
      displayName: "Antigravity",
      streamDelayMs: 0
    });
    vi.spyOn(adapter, "send").mockImplementation(async (input: PromptInput, context: AdapterContext) => {
      dispatched.push({ sessionId: context.sessionId, input });
      turnNumber += 1;
      await context.emit({ type: "run_state", state: "running" });
      if (mode === "succeed-then-fail" && turnNumber === 1) {
        await context.emit({
          type: "message_complete",
          role: "assistant",
          blocks: [{ kind: "text", text: "Initial confirmed progress." }],
          stopReason: "end_turn",
          nativeHistory: {}
        });
        await context.emit({ type: "done", outcome: "completed" });
        return;
      }
      await context.emit({
        type: "error",
        terminal: true,
        error: {
          code: kind === "catalog" ? "ACP_TRANSIENT_MODEL_CATALOG" : kind === "executor" ? "ACP_TRANSIENT_EXECUTOR_STEP"
            : turnNumber % 2 === 0 ? "ACP_TRANSIENT_INVALID_ARGUMENT" : "ACP_TRANSIENT_ENTITY_NOT_FOUND",
          message: kind === "catalog" ? catalog : kind === "executor" ? executor : turnNumber % 2 === 0
            ? "INVALID_ARGUMENT (code 400): Request contains an invalid argument."
            : "NOT_FOUND (code 404): Requested entity was not found.",
          phase: "runtime",
          retryable: true,
          stateMayHaveChanged: false,
          recovery: ""
        }
      });
      await context.emit({ type: "done", outcome: "failed" });
    });

    const host = new SessionHost(store, artifacts, [adapter], {
      sessionRuntimeRecoveryDelayMs: () => 10
    });
    await host.initialize();
    cleanups.push(async () => {
      await host.dispose();
      store.close();
      rmSync(root, { recursive: true, force: true });
    });

    await host.registerTarget({ id: "target-ag", backendId: "antigravity", workspaceRoot: project, trusted: true, managed: false, displayName: "AG Project" });
    const defaultModel = PI_LIKE_PROFILE.models[0]!;

    // Only the catalog failure on the first input is safe to replay without prior context.
    const emptySession = await host.createSession({
      operationId: "create-empty",
      connection,
      targetId: "target-ag",
      title: "Empty AG Session",
      providerId: defaultModel.providerId,
      modelId: defaultModel.modelId,
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    });
    const emptyRun = host.enqueueInput({
      operationId: "empty-input-1",
      connection,
      sessionId: emptySession.value.sessionId,
      prompt: { text: "First turn fails with zero context", images: [], files: [], mentions: [], disposition: "prompt" }
    }).value.runId;
    await vi.waitFor(() => expect(store.getRun(emptyRun).descriptor.state).toBe("failed"));
    if (kind === "catalog") {
      await vi.waitFor(() => expect(dispatched).toHaveLength(3), { timeout: 5000 });
      expect(dispatched.slice(1).map(({ input }) => [input.disposition, input.text, input.automaticContinuation?.attempt]))
        .toEqual([["prompt", "First turn fails with zero context", 1], ["prompt", "First turn fails with zero context", 2]]);
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(dispatched.filter((item) => item.sessionId === emptySession.value.sessionId)).toHaveLength(kind === "catalog" ? 3 : 1);

    // 2. Session with recoverable context performs at most 2 consecutive CONTINUE auto-resumes, then stops.
    mode = "succeed-then-fail";
    turnNumber = 0;
    const progressSession = await host.createSession({
      operationId: "create-progress",
      connection,
      targetId: "target-ag",
      title: "Progress AG Session",
      providerId: defaultModel.providerId,
      modelId: defaultModel.modelId,
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    });
    const firstRun = host.enqueueInput({
      operationId: "progress-input-1",
      connection,
      sessionId: progressSession.value.sessionId,
      prompt: { text: "Establish context", images: [], files: [], mentions: [], disposition: "prompt" }
    }).value.runId;
    await vi.waitFor(() => expect(store.getRun(firstRun).descriptor.state).toBe("completed"));

    host.enqueueInput({
      operationId: "progress-input-2",
      connection,
      sessionId: progressSession.value.sessionId,
      prompt: { text: "Trigger transient failures", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    // Expect 1 original failing turn + 2 bounded CONTINUE recovery attempts = 3 dispatches for turn 2 (4 total in session).
    await vi.waitFor(() => {
      const sessionDispatches = dispatched.filter((item) => item.sessionId === progressSession.value.sessionId);
      expect(sessionDispatches).toHaveLength(4);
      const runs = store.listRuns({ sessionId: progressSession.value.sessionId, limit: 10 });
      expect(runs.every((row) => row.descriptor.endedAt !== undefined)).toBe(true);
    }, { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const finalDispatches = dispatched.filter((item) => item.sessionId === progressSession.value.sessionId);
    expect(finalDispatches).toHaveLength(4);
    const receipts = store.listEvents({ sessionId: progressSession.value.sessionId, limit: 500 })
      .flatMap(event => event.payload.type === "runtime_recovery" ? [event.payload] : []);
    expect(receipts.some(receipt => receipt.state === "exhausted")).toBe(true);
    expect(new Set(receipts.map(receipt => receipt.maximumAttempts))).toEqual(new Set([2]));
    expect(finalDispatches[2]!.input.disposition).toBe("follow_up");
    expect(finalDispatches[2]!.input.automaticContinuation).toMatchObject({
      attempt: 1,
      maximumAttempts: ACP_TRANSIENT_RECOVERY_MAX_CONSECUTIVE_ATTEMPTS
    });
    expect(finalDispatches[3]!.input.disposition).toBe("follow_up");
    expect(finalDispatches[3]!.input.automaticContinuation).toMatchObject({
      attempt: 2,
      maximumAttempts: ACP_TRANSIENT_RECOVERY_MAX_CONSECUTIVE_ATTEMPTS
    });
  });

  it("validates Google Antigravity verification URLs including empty and numeric authuser while enforcing origin and params", () => {
    const base = "https://accounts.google.com/v3/signin/continue?plt=abc123&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini";
    expect(validateAntigravityVerificationUrl(base)).toBe(base);
    expect(validateAntigravityVerificationUrl(`${base}&authuser=`)).toBe(`${base}&authuser=`);
    expect(validateAntigravityVerificationUrl(`${base}&authuser=0`)).toBe(`${base}&authuser=0`);
    expect(validateAntigravityVerificationUrl(`${base}&authuser=123`)).toBe(`${base}&authuser=123`);
    expect(validateAntigravityVerificationUrl({ status: "required", url: `${base}&authuser=&sarp=1&scc=1&flowName=GlifWebSignIn` }))
      .toBe(`${base}&authuser=&sarp=1&scc=1&flowName=GlifWebSignIn`);

    // Invalid authuser, foreign origin/continue, duplicate/unknown params, credentials, hash, or wrong status are rejected.
    expect(validateAntigravityVerificationUrl(`${base}&authuser=abc`)).toBeNull();
    expect(validateAntigravityVerificationUrl(`${base}&authuser=1234`)).toBeNull();
    expect(validateAntigravityVerificationUrl(`${base}&authuser=0&authuser=1`)).toBeNull();
    expect(validateAntigravityVerificationUrl(`${base}&extra=1`)).toBeNull();
    expect(validateAntigravityVerificationUrl(`${base}#frag`)).toBeNull();
    expect(validateAntigravityVerificationUrl("https://evil.example/v3/signin/continue?plt=abc&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini")).toBeNull();
    expect(validateAntigravityVerificationUrl("https://accounts.google.com/v3/signin/continue?plt=abc&continue=https%3A%2F%2Fevil.example%2F")).toBeNull();
    expect(validateAntigravityVerificationUrl("https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini")).toBeNull();
    expect(validateAntigravityVerificationUrl({ status: "ready", url: `${base}&authuser=` })).toBeNull();
  });
});

it("checks only the outstanding account every 30 seconds, rotates after three minutes and rejects late readiness", async () => {
  vi.useFakeTimers();
  try {
    const url = "https://accounts.google.com/v3/signin/continue?plt=temporary&authuser=&continue=" +
      encodeURIComponent("https://developers.google.com/gemini-code-assist/auth/auth_success_gemini");
    const controller = new AbortController();
    const card = { verified: vi.fn(), update: vi.fn(), cancel: vi.fn() };
    let resolve!: (value: Record<string, unknown>) => void;
    const delayed = new Promise<Record<string, unknown>>(done => { resolve = done; });
    let count = 0;
    const probe = vi.fn(async () => ++count === 8 ? delayed : { status: "required", url: url.replace("temporary", "code" + count) });
    const recovery = recoverAntigravityVerification(async () => card, probe, controller.signal);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(probe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(probe).toHaveBeenCalledTimes(6);
    expect(card.update).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(card.update).toHaveBeenCalledExactlyOnceWith(url.replace("temporary", "code7"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(probe).toHaveBeenCalledTimes(8);
    controller.abort();
    resolve({ status: "ready" });
    await expect(recovery).resolves.toBe("cancelled");
    expect(card.verified).not.toHaveBeenCalled();
    expect(card.cancel).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
