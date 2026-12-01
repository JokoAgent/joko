import { expect, it } from "vitest";
import { remoteRpcFault } from "./errors.js";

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
