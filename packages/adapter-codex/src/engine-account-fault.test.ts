import { expect, it } from "vitest";
import { remoteRpcFault } from "./errors.js";

it("recognizes only provider quota prefixes on an ACP prompt and preserves the stated HTTP status", () => {
  const prompt = (message: string, data?: unknown, code = -32603) =>
    remoteRpcFault(code, message, data, undefined, "session/prompt");
  for (const [code, message] of [
    [-32003, "Quota exceeded: 429 个人额度已耗尽"],
    [-32003, "Quota exceeded: 429"],
    [-32603, "Internal error: provider.quota HTTP 429 — private details"],
    [-32603, "provider.quota HTTP 429"]
  ] as const) {
    const fault = prompt(message, undefined, code);
    expect(fault.acpAccountFailure).toEqual({ kind: "usage-limit", errorStatus: 429 });
    expect(fault.acpTransientFault).toBeUndefined();
    expect(JSON.stringify(fault)).not.toContain("private");
    for (const method of ["session/new", "session/load", "session/resume", "thread/start"]) {
      expect(remoteRpcFault(code, message, undefined, undefined, method).acpAccountFailure).toBeUndefined();
    }
  }
  const message = "provider.quota HTTP 429";
  expect(prompt(message, { _meta: { joko: { kind: "usage-limit", resetsAt: 1234 } } }).acpAccountFailure)
    .toEqual({ kind: "usage-limit", resetsAt: 1234, errorStatus: 429 });
  expect(prompt(message, { _meta: { joko: { kind: "auth-required" } } }).acpAccountFailure).toEqual({ kind: "auth-required" });
  expect(prompt(message, { error: { code: "content_policy_violation" } }).acpAccountFailure).toBeUndefined();
  for (const value of ["Quota exceeded: 4290", "Internal error: out of credits", "HTTP 429", "User quoted: " + message]) {
    expect(prompt(value, { detail: message }).acpAccountFailure).toBeUndefined();
  }
});

it("takes only safe ACP prompt input overflow numbers and gives media, account and refusal failures precedence", () => {
  const reason = "The input token count exceeds the maximum number of tokens allowed (1048576)";
  const full = "INVALID_ARGUMENT (code 400): " + reason + "; input token count: 1110505.";
  const fault = (message: string, data?: unknown, method = "session/prompt", code = -32603) =>
    remoteRpcFault(code, message, data, undefined, method);
  expect(fault(full).acpInputOverflow).toEqual({ contextWindow: 1048576, contextTokens: 1110505 });
  expect(fault(reason + ".").acpInputOverflow).toEqual({ contextWindow: 1048576, contextTokens: 1048576 });
  expect(fault("upstream: input token count exceeds the maximum number of tokens allowed (1024).").acpInputOverflow)
    .toEqual({ contextWindow: 1024, contextTokens: 1024 });
  expect(JSON.stringify(fault(full))).not.toContain("INVALID_ARGUMENT");
  for (const other of [fault("User quoted: " + full), fault(full + " was quoted"), fault(full.replace("input", "output")),
    fault(full.replace("400", "429")), fault(reason + " per minute."), fault(full.replace("1048576", "0")),
    fault(full.replace("1048576", "9007199254740992")), fault("request inline media budget exceeded: " + full),
    fault(full, undefined, "session/load"), fault(full, undefined, "session/prompt", -32602),
    fault("rejected", { message: full }), fault(full, { diagnosticOnly: true }), fault(full, { status: 429 }),
    fault(full, { error: { code: "content_policy_violation" } }), fault(full, { _meta: { joko: { kind: "usage-limit" } } }),
    ...["1048576", "1024", "0", "-1", "1110505.3", "9007199254740992"].map(n => fault(full.replace("1110505", n)))]) {
    expect(other.acpInputOverflow).toBeUndefined();
  }
});

it("isolates an unreadable ACP media rejection from quoted text, quota, transient failures and unrelated methods", () => {
  const reason = "INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.";
  const fault = (message: string, data?: unknown, method = "session/prompt") => remoteRpcFault(-32603, message, data, undefined, method);
  for (const prefix of ["", "agent executor error: ", "generating and executing: ", "agent executor error: generating and executing: "]) {
    const result = fault(prefix + reason);
    expect(result.acpMediaFailure).toBe("unreadable");
    expect(result.acpTransientFault).toBeUndefined();
    expect(result.acpAccountFailure).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("INVALID_ARGUMENT");
  }
  for (const other of [fault("User quoted: " + reason), fault(reason + " was quoted"), fault(reason.replace("400", "429")),
    fault(reason.replace("INVALID_ARGUMENT", "INTERNAL")), fault(reason.replace("file or media data", "request")),
    fault("rejected", { message: reason }), fault(reason, undefined, "session/load"), fault(reason, { diagnosticOnly: true }),
    fault(reason, { status: 429 }), fault(reason, { _meta: { joko: { kind: "usage-limit" } } }),
    fault(reason, { error: { code: "content_policy_violation" } })]) expect(other.acpMediaFailure).toBeUndefined();
});

it("keeps only an exact ACP prompt inline media limit, never a quota, diagnostic, refusal or quoted payload", () => {
  const message = "private-native-text: resolving message[340] media: request inline media budget exceeded: 25165824";
  const fault = (data?: unknown, text = message, method = "session/prompt", code = -32603) =>
    remoteRpcFault(code, text, data, undefined, method);
  for (const data of [undefined, { reason: "acp-request-failed" }]) {
    const matched = fault(data);
    expect(matched.acpMediaFailure).toBe("inline_limit");
    expect(matched.acpTransientFault).toBeUndefined();
    expect(JSON.stringify(matched)).not.toContain("private-native-text");
  }
  for (const other of [fault({ reason: "acp-usage-limit" }), fault({ diagnosticOnly: true }),
    fault({ _meta: { joko: { kind: "usage-limit" } } }), fault({ status: 429 }),
    fault({ message }, "other failure"), fault(undefined, "budget exceeded"), fault(undefined, "quota: " + message),
    fault(undefined, message, "session/new"), fault(undefined, message, "session/prompt", -32602),
    fault(undefined, message.replace("exceeded", "exceededAgain"))]) expect(other.acpMediaFailure).toBeUndefined();
});

it("keeps only an account refusal's class and reset time on the four ACP session methods", () => {
  const data = { _meta: { joko: { kind: "usage-limit", resetsAt: 123_456, model: "private-model", credentials: "private-data" } } };
  for (const method of ["session/new", "session/load", "session/resume", "session/prompt"]) {
    const fault = remoteRpcFault(-32603, "private-native-text", data, undefined, method);
    expect(fault.acpAccountFailure).toEqual({ kind: "usage-limit", resetsAt: 123_456 });
    expect(fault.acpLimitedModel).toBe("private-model");
    expect(JSON.stringify(fault)).not.toContain("private");
  }
  for (const model of ["", " ", "x".repeat(257), "line\nbreak", 42]) {
    expect(remoteRpcFault(-32603, "quota", { _meta: { joko: { kind: "usage-limit", model } } },
      undefined, "session/load").acpLimitedModel).toBeUndefined();
  }
  expect(remoteRpcFault(-32000, "", undefined, undefined, "session/new").acpAccountFailure).toEqual({ kind: "auth-required" });
  expect(remoteRpcFault(-32000, "", data, undefined, "thread/start").acpAccountFailure).toBeUndefined();
  expect(remoteRpcFault(-32603, "quota", { _meta: { joko: { kind: "other" } } }, undefined, "session/prompt").acpAccountFailure).toBeUndefined();
});
