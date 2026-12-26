import { expect, it } from "vitest";
import { remoteRpcFault } from "./errors.js";

it("keeps only an exact ACP prompt inline media limit, never a quota, diagnostic, refusal or quoted payload", () => {
  const message = "private-native-text: resolving message[340] media: request inline media budget exceeded: 25165824";
  const fault = (data?: unknown, text = message, method = "session/prompt", code = -32603) =>
    remoteRpcFault(code, text, data, undefined, method);
  for (const data of [undefined, { reason: "acp-request-failed" }]) {
    const matched = fault(data);
    expect(matched.acpInlineMediaLimit).toBe(true);
    expect(matched.acpTransientFault).toBeUndefined();
    expect(JSON.stringify(matched)).not.toContain("private-native-text");
  }
  for (const other of [fault({ reason: "acp-usage-limit" }), fault({ diagnosticOnly: true }),
    fault({ _meta: { joko: { kind: "usage-limit" } } }), fault({ status: 429 }),
    fault({ message }, "other failure"), fault(undefined, "budget exceeded"), fault(undefined, "quota: " + message),
    fault(undefined, message, "session/new"), fault(undefined, message, "session/prompt", -32602),
    fault(undefined, message.replace("exceeded", "exceededAgain"))]) expect(other.acpInlineMediaLimit).toBe(false);
});

it("keeps only an account refusal's class and reset time on the four ACP session methods", () => {
  const data = { _meta: { joko: { kind: "usage-limit", resetsAt: 123_456, model: "private-model", credentials: "private-data" } } };
  for (const method of ["session/new", "session/load", "session/resume", "session/prompt"]) {
    const fault = remoteRpcFault(-32603, "private-native-text", data, undefined, method);
    expect(fault.acpAccountFailure).toEqual({ kind: "usage-limit", resetsAt: 123_456 });
    expect(JSON.stringify(fault)).not.toContain("private");
  }
  expect(remoteRpcFault(-32000, "", undefined, undefined, "session/new").acpAccountFailure).toEqual({ kind: "auth-required" });
  expect(remoteRpcFault(-32000, "", data, undefined, "thread/start").acpAccountFailure).toBeUndefined();
  expect(remoteRpcFault(-32603, "quota", { _meta: { joko: { kind: "other" } } }, undefined, "session/prompt").acpAccountFailure).toBeUndefined();
});
