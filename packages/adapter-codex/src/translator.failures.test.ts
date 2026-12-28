import { describe, expect, it } from "vitest";
import type { JsonObject, JsonValue } from "./protocol.js";
import { CodexEventTranslator, createTranslatorState } from "./translator.js";
import { codexRejectedTurnKind } from "./rejected-turn-retry.js";

const privateData = { message: "Authorization: Bearer sk-private-value C:\\private\\project /home/private/project 429 too many requests",
  additionalDetails: "private upstream response body", response: { token: "private-token", path: "/private/account" } };
const failures: readonly [string, JsonValue, string][] = [
  ["usage exhaustion", "usageLimitExceeded", "QUOTA_EXCEEDED"],
  ["session budget", "sessionBudgetExceeded", "SESSION_BUDGET_EXCEEDED"],
  ["authentication", "unauthorized", "AUTH_REQUIRED"],
  ["upstream overload", "serverOverloaded", "UPSTREAM_OVERLOADED"],
  ["invalid request", "badRequest", "INVALID_REQUEST"],
  ["context limit", "contextWindowExceeded", "CONTEXT_OVERFLOW"],
  ["content policy", "cyberPolicy", "CONTENT_POLICY"],
  ["misalignment policy", "misalignmentPolicyViolation", "CONTENT_POLICY"],
  ["sandbox failure", "sandboxError", "SANDBOX_ERROR"],
  ["HTTP invalid request", { httpConnectionFailed: { httpStatusCode: 400 } }, "INVALID_REQUEST"],
  ["HTTP connection", { httpConnectionFailed: { httpStatusCode: null } }, "NETWORK_ERROR"],
  ["stream connection", { responseStreamConnectionFailed: { httpStatusCode: 503 } }, "NETWORK_ERROR"],
  ["stream disconnected", { responseStreamDisconnected: {} }, "NETWORK_ERROR"],
  ["unauthorized connection", { httpConnectionFailed: { httpStatusCode: 401 } }, "AUTH_REQUIRED"],
  ["forbidden stream", { responseStreamConnectionFailed: { httpStatusCode: 403 } }, "AUTH_REQUIRED"],
  ["billing connection", { responseStreamDisconnected: { httpStatusCode: 402 } }, "BILLING_ERROR"],
  ["temporary limit", { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, "RATE_LIMITED"],
  ["limited connection", { httpConnectionFailed: { httpStatusCode: 429 } }, "RATE_LIMITED"],
  ["overloaded stream", { responseStreamConnectionFailed: { httpStatusCode: 529 } }, "UPSTREAM_OVERLOADED"]
];

describe("native failure signals at the public event boundary", () => {
  it("binds a normalized request budget to the final native limit and the exact root attempt", () => {
    const translator = new CodexEventTranslator();
    const evidence = { requestBudgetId: (thread: string, turn: string) => thread === "thread" && turn === "original" ? "private-id" : undefined };
    const limit = { responseTooManyFailedAttempts: { httpStatusCode: 429 } };
    for (const [turnId, info, message, code] of [
      ["original", "usageLimitExceeded", "private", "REQUEST_BUDGET_EXCEEDED"],
      ["original", limit, "failure, request id: private-id", "REQUEST_BUDGET_EXCEEDED"],
      ["original", limit, "failure, request id: stale", "RATE_LIMITED"],
      ["original", limit, "private", "RATE_LIMITED"],
      ["original", "unauthorized", "private", "AUTH_REQUIRED"],
      ["later", "usageLimitExceeded", "private", "QUOTA_EXCEEDED"],
      ["later", limit, "failure, request id: private-id", "RATE_LIMITED"]
    ] as const) {
      const state = createTranslatorState("thread");
      state.activeTurnId = turnId;
      const error = { message, codexErrorInfo: info };
      const notice = (willRetry: boolean) => translator.translate("error", { threadId: "thread", turnId, error, willRetry }, state, evidence);
      expect(JSON.stringify(notice(true))).not.toContain("REQUEST_BUDGET_EXCEEDED");
      const result = translator.translate("turn/completed", { threadId: "thread", turn: { id: turnId, status: "failed", items: [], error } }, state, evidence);
      expect(result[0]).toMatchObject({ type: "error", terminal: true, error: { code, ...(code === "REQUEST_BUDGET_EXCEEDED" ? { retryable: false } : {}) } });
      expect(JSON.stringify(result)).not.toContain("private");
    }
  });

  it("uses only the active root request to distinguish quota exhaustion from a retryable 429", () => {
    const translator = new CodexEventTranslator();
    const evidence = { hasUpstreamQuotaExceeded: (thread: string, turn: string) => thread === "thread" && turn === "original" };
    const error = { message: "private HTTP 429", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } };
    for (const id of ["original", "later"]) {
      const state = createTranslatorState("thread");
      state.activeTurnId = id;
      const result = translator.translate("turn/completed", { threadId: "thread", turn: { id, status: "failed", items: [], error } }, state, evidence);
      expect(result[0]).toMatchObject({ type: "error", error: id === "original"
        ? { code: "QUOTA_EXCEEDED", retryable: false } : { code: "RATE_LIMITED", retryable: true } });
      expect(JSON.stringify(result)).not.toContain("private");
      expect(codexRejectedTurnKind(error, id === "original")).toBe(id === "original" ? undefined : "rate-limit");
    }
  });

  it.each([
    [403, '{"error":{"code":"user_model_access_denied"}}', "CODEX_MODEL_ACCESS_DENIED"],
    [400, '{"error":{"type":"user_model_access_denied"}}', "CODEX_MODEL_ACCESS_DENIED"],
    [400, "Access to Anthropic models is not allowed for this account.", "CODEX_MODEL_ACCESS_DENIED"],
    [403, "Access to Anthropic models is not allowed for this account.", "CODEX_MODEL_ACCESS_DENIED"],
    [403, "Invalid API key. Access to Anthropic models is not allowed for this account.", "AUTH_REQUIRED"],
    [503, "Access to Anthropic models is not allowed for this account.", "NETWORK_ERROR"],
    [400, '{"error":{"metadata":{"code":"user_model_access_denied"}}}', "INVALID_REQUEST"],
    [403, "User not allowed to access model private", "CODEX_MODEL_ACCESS_DENIED"],
    [403, '{"code":"model_not_found"}', "AUTH_REQUIRED"],
    [403, 'Invalid API key {"type":"user_model_access_denied"}', "AUTH_REQUIRED"],
    [401, '{"code":"user_model_access_denied"}', "AUTH_REQUIRED"],
    [429, '{"code":"user_model_access_denied"}', "RATE_LIMITED"],
    [400, '{"error":{"code":"model_not_found"}}', "CODEX_MODEL_UNAVAILABLE"],
    [404, '{"code":"model_not_found"}', "CODEX_MODEL_UNAVAILABLE"],
    [404, "The 'private' model is not supported when using Codex with a ChatGPT account.", "CODEX_MODEL_UNAVAILABLE"],
    [404, "private model_not_found", "NETWORK_ERROR"]
  ] as const)("classifies a model refusal only with matching HTTP evidence (%i %s)", (status, detail, code) => {
    const error = { codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: status } },
      message: "private account name", additionalDetails: detail };
    const translator = new CodexEventTranslator();
    const result = translator.translate("turn/completed", { threadId: "thread",
      turn: { id: "turn", status: "failed", items: [], error } }, createTranslatorState("thread"));
    expect(result[0]).toMatchObject({ type: "error", error: { code,
      ...(code.startsWith("CODEX_MODEL_") ? { retryable: false, recovery: expect.stringMatching(/model/iu) } : {}) } });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(codexRejectedTurnKind(error)).toBeUndefined();
  });

  it("uses a bounded native HTTP status for model denials without overriding typed failures", () => {
    const translator = new CodexEventTranslator();
    for (const [detail, code] of [
      ['{"code":"user_model_access_denied"}', "CODEX_MODEL_ACCESS_DENIED"],
      ['{"error":{"type":"user_model_access_denied"}}', "CODEX_MODEL_ACCESS_DENIED"],
      ["Access to Anthropic models is not allowed for this account.", "CODEX_TURN_FAILED"]
    ] as const) {
      expect(translator.translate("error", { error: { message: "Error running remote compact task", additionalDetails: detail } },
        createTranslatorState())[0]).toMatchObject({ error: { code } });
    }
    const translate = (codexErrorInfo: JsonValue, prefix = "") => translator.translate("error", { error: {
      message: prefix + 'unexpected status 403 Forbidden: {"error":{"type":"user_model_access_denied"}}', codexErrorInfo
    } }, createTranslatorState());
    expect(translate("other")[0]).toMatchObject({ error: { code: "CODEX_MODEL_ACCESS_DENIED" } });
    expect(translate("other", "x".repeat(8192))[0]).toMatchObject({ error: { code: "CODEX_TURN_FAILED" } });
    expect(translate("unauthorized")[0]).toMatchObject({ error: { code: "AUTH_REQUIRED" } });
    expect(translate("cyberPolicy")[0]).toMatchObject({ error: { code: "CONTENT_POLICY" } });
    expect(translate("usageLimitExceeded")[0]).toMatchObject({ error: { code: "QUOTA_EXCEEDED" } });
    expect(translate({ httpConnectionFailed: {}, unauthorized: {} })[0]).toMatchObject({ error: { code: "CODEX_TURN_FAILED" } });
  });

  it.each(["message", "additionalDetails"])("keeps a native policy error in %s out of capacity retries", field => {
    const error = { codexErrorInfo: "serverOverloaded", message: "Selected model is at capacity.",
      [field]: 'stream disconnected before completion: {"error":{"code":"safety_violation","message":"private"}} (HTTP 400)' };
    expect(codexRejectedTurnKind(error)).toBeUndefined();
    const result = new CodexEventTranslator().translate("turn/completed", { threadId: "thread",
      turn: { id: "turn", status: "failed", items: [], error } }, createTranslatorState("thread"));
    expect(result).toMatchObject([{ type: "error", terminal: true, error: { code: "CONTENT_POLICY", retryable: false } },
      { type: "done", outcome: "failed" }]);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("recognizes the legacy native capacity rejection without replaying ambiguous diagnostics", () => {
    const capacity = "Selected model is at capacity. Please try a different model.";
    const legacy: JsonObject[] = [{ message: capacity }, { codexErrorInfo: "other", message: "rate limit exceeded: The engine is currently overloaded" }];
    for (const error of legacy) {
      expect(codexRejectedTurnKind(error)).toBe("capacity");
      expect(new CodexEventTranslator().translate("error", { error }, createTranslatorState()))
        .toMatchObject([{ type: "error", error: { code: "UPSTREAM_OVERLOADED" } }]);
    }
    const ambiguous: JsonObject[] = [{ message: `Tool printed: ${capacity}` }, { message: capacity, codexErrorInfo: "badRequest" },
      { message: capacity, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 529 } } }];
    for (const error of ambiguous) {
      expect(codexRejectedTurnKind(error)).toBeUndefined();
    }
  });

  it("ends only received items from the failed sample while the original native turn continues", () => {
    const translator = new CodexEventTranslator(), state = createTranslatorState("thread");
    state.activeTurnId = "turn";
    const options = { observeNativeReconnect: true };
    const delta = (itemId: string, text: string) => translator.translate("item/agentMessage/delta",
      { threadId: "thread", turnId: "turn", itemId, delta: text }, state, options);
    delta("native-item-A", "Received partial text.");
    const reconnect = { threadId: "thread", turnId: "turn", willRetry: true,
      error: { codexErrorInfo: { responseStreamDisconnected: {} }, message: "Reconnecting... 1/5 (private details)" } };
    expect(translator.translate("error", reconnect, state, options)).toMatchObject([
      { type: "status", key: "codex_sampling_interrupted:native-item-A" },
      { type: "retry", state: "waiting", attempt: 1, maxAttempts: 5 }
    ]);
    expect(state.activeTurnId).toBe("turn");
    expect(translator.translate("error", reconnect, state, options)).toEqual([]);
    expect(delta("native-item-B", "A separate reply.")).toMatchObject([
      { type: "retry", state: "succeeded" }, { type: "text_delta", blockId: "native-item-B" }
    ]);
    expect(translator.translate("item/completed", { threadId: "thread", turnId: "turn",
      item: { type: "agentMessage", id: "native-item-B", text: "A separate reply.", phase: null } }, state, options))
      .toMatchObject([{ type: "message_complete", nativeHistory: { identity: { entryId: "native-item-B" } } }]);
    const later = translator.translate("error", { threadId: "thread", turnId: "turn", willRetry: false,
      error: { codexErrorInfo: "responseTooManyFailedAttempts", message: "private details" } }, state, options);
    expect(later).toMatchObject([{ type: "error", terminal: false }]);
    expect(JSON.stringify(later)).not.toContain("private details");
    expect(state.samplingItems.size).toBe(0);
    expect(translator.translate("item/completed", { threadId: "thread", turnId: "turn",
      item: { type: "agentMessage", id: "native-item-A", text: "Authoritative full A.", phase: null } }, state, options))
      .toMatchObject([{ type: "message_complete", nativeHistory: { identity: { entryId: "native-item-A" } } }]);
  });

  it("requires structured sampling failure and the original accepted thread and turn", () => {
    const changes: readonly JsonObject[] = [{ threadId: "other" }, { turnId: "other" },
      { error: { codexErrorInfo: "other", message: "stream disconnected" } },
      { error: { codexErrorInfo: { responseStreamDisconnected: {}, other: {} }, message: "stream disconnected" } }];
    for (const change of changes) {
      const translator = new CodexEventTranslator(), state = createTranslatorState("thread");
      state.activeTurnId = "turn";
      translator.translate("item/agentMessage/delta", { threadId: "thread", turnId: "turn", itemId: "A", delta: "Partial." },
        state, { observeNativeReconnect: true });
      const result = translator.translate("error", { threadId: "thread", turnId: "turn", willRetry: true,
        error: { codexErrorInfo: "responseStreamDisconnected", message: "private details" }, ...change }, state, { observeNativeReconnect: true });
      expect(result.some(event => event.type === "status")).toBe(false);
      expect(state.samplingItems.get("A")).toBe("turn");
    }
    const translator = new CodexEventTranslator(), state = createTranslatorState("thread");
    state.activeTurnId = "turn";
    translator.translate("item/agentMessage/delta", { threadId: "thread", turnId: "turn", itemId: "A", delta: "Partial." }, state);
    expect(state.samplingItems.size).toBe(0);
    expect(translator.translate("error", { threadId: "thread", turnId: "turn",
      error: { codexErrorInfo: "responseStreamDisconnected" } }, state).some(event => event.type === "status")).toBe(false);
  });

  it("clears exact completed items and scopes a terminal sampling failure to its original turn", () => {
    const translator = new CodexEventTranslator(), state = createTranslatorState("thread"), options = { observeNativeReconnect: true };
    state.activeTurnId = "turn";
    for (const itemId of ["completed", "partial"]) translator.translate("item/agentMessage/delta",
      { threadId: "thread", turnId: "turn", itemId, delta: "Received." }, state, options);
    translator.translate("item/completed", { threadId: "other", turnId: "turn",
      item: { type: "agentMessage", id: "partial", text: "Unrelated.", phase: null } }, state, options);
    expect(state.samplingItems.get("partial")).toBe("turn");
    translator.translate("item/completed", { threadId: "thread", turnId: "turn",
      item: { type: "agentMessage", id: "completed", text: "Completed.", phase: null } }, state, options);
    const terminal = translator.translate("turn/completed", { threadId: "thread", turn: { id: "turn", status: "failed", items: [],
      error: { codexErrorInfo: { responseTooManyFailedAttempts: {} }, message: "private details" } } }, state, options);
    expect(terminal).toMatchObject([{ type: "status", key: "codex_sampling_interrupted:partial" },
      { type: "error", terminal: true }, { type: "done", outcome: "failed" }]);
    expect(state.samplingItems.size).toBe(0);
    const successful = createTranslatorState("thread"); successful.activeTurnId = "success";
    translator.translate("item/agentMessage/delta", { threadId: "thread", turnId: "success", itemId: "last", delta: "Received." }, successful, options);
    expect(translator.translate("turn/completed", { threadId: "thread", turn: { id: "success", status: "completed", items: [],
      error: { codexErrorInfo: "responseStreamDisconnected", message: "previous failure" } } }, successful, options))
      .toEqual([{ type: "done", outcome: "completed" }]);
    expect(successful.samplingItems.size).toBe(0);
  });

  it("reports bounded reconnect counts for the current turn without adding an error to the recovered output", () => {
    const translator = new CodexEventTranslator(), state = createTranslatorState("thread");
    state.activeTurnId = "turn";
    const reconnect = (attempt: number, turnId = "turn") => translator.translate("error", { threadId: "thread", turnId,
      willRetry: true, error: { codexErrorInfo: { responseStreamDisconnected: {} },
        message: `Reconnecting... ${attempt}/5 (private provider response)` } }, state, { observeNativeReconnect: true });
    expect(reconnect(1, "retired-turn")).toEqual([]);
    const notice = reconnect(1);
    expect(notice).toMatchObject([{ type: "retry", state: "waiting", attempt: 1, maxAttempts: 5,
      error: { code: "CODEX_NATIVE_RECONNECT" } }]);
    expect(JSON.stringify(notice)).not.toContain("private provider response");
    expect(reconnect(1)).toEqual([]);
    expect(reconnect(2)).toMatchObject([{ type: "retry", state: "waiting", attempt: 2, maxAttempts: 5 }]);
    expect(translator.translate("item/agentMessage/delta", { threadId: "thread", turnId: "turn", itemId: "reply", delta: "Recovered." }, state))
      .toMatchObject([{ type: "retry", state: "succeeded", attempt: 2, maxAttempts: 5 }, { type: "text_delta", delta: "Recovered." }]);
    expect(translator.translate("turn/completed", { threadId: "thread", turn: { id: "turn", status: "completed", items: [] } }, state))
      .toEqual([{ type: "done", outcome: "completed" }]);
  });

  it.each(failures)("keeps %s distinct in terminal and nonterminal events without publishing the native error", (_name, codexErrorInfo, code) => {
    const translator = new CodexEventTranslator(), native: JsonObject = { ...privateData, codexErrorInfo };
    const state = createTranslatorState("thread"); state.activeTurnId = "turn";
    const notice = translator.translate("error", { threadId: "thread", turnId: "turn", error: native, willRetry: true }, state);
    expect(notice).toMatchObject([{ type: "error", terminal: false, error: { code, phase: "stream", stateMayHaveChanged: true } }]);
    expect(state.activeTurnId).toBe("turn");
    const terminal = { threadId: "thread", turn: { id: "turn", status: "failed", items: [], error: native } };
    const completed = translator.translate("turn/completed", terminal, state);
    expect(completed).toEqual([{ type: "error", terminal: true, error: notice[0]?.type === "error" ? notice[0].error : undefined }, { type: "done", outcome: "failed" }]);
    expect(translator.translate("turn/completed", terminal, state)).toEqual([]);
    expect(state.activeTurnId).toBeUndefined();
    const serialized = JSON.stringify([notice, completed]);
    for (const text of ["sk-private-value", "private upstream", "private-token", "private/account", "private/project", "codexErrorInfo", "httpStatusCode"])
      expect(serialized).not.toContain(text);
    if (code === "CONTENT_POLICY") {
      expect(completed[0]).toMatchObject({ error: { retryable: false } });
      expect(codexRejectedTurnKind(native)).toBeUndefined();
      expect(serialized).not.toContain(String(codexErrorInfo));
    }
    if (code !== "RATE_LIMITED") expect(notice[0]?.type === "error" && notice[0].error.code).not.toBe("RATE_LIMITED");
  });

  it.each<JsonValue>(["other", "misalignmentPolicyViolation ", { misalignmentPolicyViolation: {} },
    { misalignmentPolicyViolation: {}, other: {} }])("does not infer misalignment refusal from text or an unrecognized variant %j", codexErrorInfo => {
    const error = { codexErrorInfo, message: "misalignmentPolicyViolation", additionalDetails: "misalignmentPolicyViolation" };
    const result = new CodexEventTranslator().translate("turn/completed", { threadId: "thread",
      turn: { id: "turn", status: "failed", items: [], error } }, createTranslatorState("thread"));
    expect(result).toMatchObject([{ type: "error", terminal: true, error: { code: "CODEX_TURN_FAILED" } },
      { type: "done", outcome: "failed" }]);
    expect(JSON.stringify(result)).not.toContain("misalignmentPolicyViolation");
  });

  it.each(["completed", "interrupted"])("ignores an earlier misalignment refusal on a %s turn", status => {
    const error = { ...privateData, codexErrorInfo: "misalignmentPolicyViolation" };
    const result = new CodexEventTranslator().translate("turn/completed", { threadId: "thread",
      turn: { id: "turn", status, items: [], error } }, createTranslatorState("thread"));
    expect(result).toEqual([{ type: "done", outcome: status === "completed" ? "completed" : "aborted" }]);
  });

  it.each<JsonValue>(["private usage diagnostic", { unauthorized: {}, usageLimitExceeded: {} }, { privateDiagnostic: { httpStatusCode: 401 } },
    { httpConnectionFailed: { httpStatusCode: "429" } }, ["usageLimitExceeded"], null])("rejects unknown or malformed structured detail %j without parsing private message text", codexErrorInfo => {
    const result = new CodexEventTranslator().translate("error", { error: { ...privateData, codexErrorInfo } }, createTranslatorState());
    const code = result[0]?.type === "error" ? result[0].error.code : undefined;
    expect(code).toBe(typeof codexErrorInfo === "object" && codexErrorInfo !== null && !Array.isArray(codexErrorInfo) && "httpConnectionFailed" in codexErrorInfo ? "NETWORK_ERROR" : "CODEX_TURN_FAILED");
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it.each([
    { kind: "masked server error", code: "UPSTREAM_SERVER_ERROR", detail: "The response stream failed before completion." },
    { kind: "clean EOF", code: "UPSTREAM_STREAM_INTERRUPTED", detail: "stream closed before response.completed" }
  ])("attributes a $kind only to the observed active turn without replaying prior tool effects", ({ kind, code, detail }) => {
    const translator = new CodexEventTranslator(), state = createTranslatorState("thread");
    state.activeTurnId = "turn";
    const observed = (thread: string, turn: string) => thread === "thread" && turn === "turn";
    const options = { observeNativeReconnect: true,
      hasUpstreamServerError: kind === "masked server error" ? observed : undefined,
      hasUpstreamStreamInterruption: kind === "clean EOF" ? observed : undefined };
    const ids = { threadId: "thread", turnId: "turn" };
    const error = { codexErrorInfo: "other", message: "stream disconnected before completion: " + detail };
    const tool = { type: "commandExecution", id: "tool", command: "fixture", status: "completed", aggregatedOutput: "effect" };
    const events = [
      ...translator.translate("item/started", { ...ids, item: { ...tool, status: "inProgress" } }, state, options),
      ...translator.translate("item/completed", { ...ids, item: tool }, state, options),
      ...translator.translate("item/agentMessage/delta", { ...ids, itemId: "text", delta: "Partial." }, state, options)
    ];
    expect(events).toMatchObject([{ type: "tool_start", callId: "tool" },
      { type: "tool_result", callId: "tool", output: "effect", isError: false }, { type: "text_delta", delta: "Partial." }]);
    expect(codexRejectedTurnKind(error)).toBeUndefined();
    const notice = { ...ids, error, willRetry: false };
    const changes: readonly JsonObject[] = [{ threadId: "wrong" }, { turnId: "old" }, { willRetry: true },
      { error: { ...error, additionalDetails: "private details" } }, { error: { ...error, message: error.message + " extra" } }];
    for (const change of changes) {
      expect(translator.translate("error", { ...notice, ...change }, state, options))
        .toMatchObject([{ type: "error", error: { code: "CODEX_TURN_FAILED" } }]);
    }
    expect(translator.translate("error", notice, state)).toMatchObject([{ type: "error", error: { code: "CODEX_TURN_FAILED" } }]);
    expect(translator.translate("error", notice, state, {
      hasUpstreamServerError: options.hasUpstreamStreamInterruption, hasUpstreamStreamInterruption: options.hasUpstreamServerError
    })).toMatchObject([{ type: "error", error: { code: "CODEX_TURN_FAILED" } }]);
    expect(translator.translate("error", { ...notice, error: { ...error, codexErrorInfo: "unauthorized" } }, state, options))
      .toMatchObject([{ type: "error", error: { code: "AUTH_REQUIRED" } }]);
    expect(translator.translate("error", notice, state, options)).toMatchObject([
      { type: "status", key: "codex_sampling_interrupted:text" },
      { type: "error", terminal: false, error: { code, stateMayHaveChanged: true } }
    ]);
    const completed = { threadId: "thread", turn: { id: "turn", status: "failed", error, items: [tool] } };
    expect(translator.translate("turn/completed", completed, state, options)).toMatchObject([
      { type: "error", terminal: true, error: { code, stateMayHaveChanged: true } },
      { type: "done", outcome: "failed" }
    ]);
    expect(translator.translate("turn/completed", completed, state, options)).toEqual([]);
  });

  it("maps exact stream-closed and in-stream failures without HTTP status to retryable UPSTREAM_STREAM_INTERRUPTED", () => {
    const translator = new CodexEventTranslator();
    for (const message of [
      "stream closed before response.completed",
      "stream disconnected before completion: stream closed before response.completed",
      "The request failed during streaming.",
      "  The request failed during streaming  "
    ]) {
      const events = translator.translate("error", {
        error: { codexErrorInfo: { responseStreamDisconnected: {} }, message }
      }, createTranslatorState());
      expect(events).toMatchObject([{
        type: "error",
        terminal: false,
        error: { code: "UPSTREAM_STREAM_INTERRUPTED", retryable: true }
      }]);
    }

    const withGatewayStatus = translator.translate("error", {
      error: {
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
        message: "The request failed during streaming."
      }
    }, createTranslatorState());
    expect(withGatewayStatus).toMatchObject([{
      type: "error",
      error: { code: "NETWORK_ERROR", retryable: true }
    }]);
  });

  it("classifies context overflow from native 400, badRequest, and other error envelopes", () => {
    const translator = new CodexEventTranslator();
    const overflowErrors: readonly JsonObject[] = [
      {
        codexErrorInfo: "badRequest",
        message: "{\"error\":{\"code\":\"context_length\",\"message\":\"Input exceeds model window\"}}"
      },
      {
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } },
        message: "{\"error\":{\"type\":\"context_length\",\"message\":\"Context window exceeded\"}}"
      },
      {
        codexErrorInfo: "badRequest",
        message: "{\"error\":{\"type\":\"exceed_context_size_error\",\"message\":\"request (12400 tokens) exceeds the available context size (8192 tokens)\"}}"
      },
      {
        codexErrorInfo: "badRequest",
        message: "Invalid request",
        additionalDetails: "request (9000 tokens) exceeds the available context size (4096 tokens)"
      },
      {
        codexErrorInfo: "other",
        message: JSON.stringify({ error: { code: "context_length_exceeded", message: "Opaque provider detail" } })
      },
      {
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 413 } },
        message: JSON.stringify({ error: { type: "exceed_context_size_error" } })
      }
    ];
    for (const error of overflowErrors) {
      expect(translator.translate("error", { error }, createTranslatorState())).toMatchObject([{
        type: "error",
        error: { code: "CONTEXT_OVERFLOW", retryable: false }
      }]);
    }

    expect(translator.translate("error", {
      error: {
        codexErrorInfo: "badRequest",
        message: "{\"error\":{\"param\":\"context_length\",\"message\":\"Unknown parameter\"}}"
      }
    }, createTranslatorState())).toMatchObject([{
      type: "error",
      error: { code: "INVALID_REQUEST", retryable: false }
    }]);
    for (const message of [
      "The prompt is too long",
      'Tool printed: {"error":{"code":"context_length_exceeded"}}',
      '{"error":{"param":"context_length_exceeded"}}'
    ]) {
      expect(translator.translate("error", { error: { codexErrorInfo: "other", message } }, createTranslatorState()))
        .toMatchObject([{ type: "error", error: { code: "CODEX_TURN_FAILED" } }]);
    }
  });

  it("recognizes server_overloaded and server overloaded signals without matching tool output diagnostics", () => {
    const translator = new CodexEventTranslator();
    const capacityRejections: readonly JsonObject[] = [
      { codexErrorInfo: "server_overloaded", message: "Upstream busy" },
      { codexErrorInfo: { server_overloaded: {} }, message: "Upstream busy" },
      { message: "Server overloaded" },
      { codexErrorInfo: "other", message: "rate limit exceeded: SERVER OVERLOADED." },
      { codexErrorInfo: "other", message: "{\"error\":{\"code\":\"server_overloaded\",\"message\":\"Try again\"}}" }
    ];
    for (const error of capacityRejections) {
      expect(codexRejectedTurnKind(error)).toBe("capacity");
      expect(translator.translate("error", { error }, createTranslatorState())).toMatchObject([{
        type: "error",
        error: { code: "UPSTREAM_OVERLOADED", retryable: true }
      }]);
    }

    expect(translator.translate("error", {
      error: {
        codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 503 } },
        message: "Upstream error: server overloaded"
      }
    }, createTranslatorState())).toMatchObject([{
      type: "error",
      error: { code: "UPSTREAM_OVERLOADED", retryable: true }
    }]);

    expect(codexRejectedTurnKind({ message: "Tool printed: Server overloaded" })).toBeUndefined();
  });
});
