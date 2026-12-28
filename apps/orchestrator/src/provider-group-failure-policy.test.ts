import { expect, it } from "vitest";
import { decideProviderGroupFailure } from "./provider-group-failure-policy.js";

it.each(["CODEX_MODEL_ACCESS_DENIED", "CODEX_MODEL_UNAVAILABLE", "CLAUDE_CODE_MODEL_ACCESS_DENIED"])("does not cool the entire account for %s", code => {
  expect(decideProviderGroupFailure({ code }, "run")).toMatchObject({ action: "switch", cause: "unavailable", cool: false });
  expect(decideProviderGroupFailure({ code, stateMayHaveChanged: true }, "start")).toEqual({ action: "stay", why: "unknown-effect" });
});

it.each(["PI_REQUEST_BODY_LIMIT", "PI_INPUT_ITEM_LIMIT"])("keeps a Pi request limit on the original route (%s)", code => {
  expect(decideProviderGroupFailure({ code, message: "Too many items." }, "run")).toEqual({ action: "stay", why: "context" });
});

it.each([
  ["UPSTREAM_OVERLOADED", "overload"], ["SERVER_OVERLOADED", "overload"], ["RATE_LIMITED", "usage-limit"], ["QUOTA_EXCEEDED", "usage-limit"],
  ["BILLING_ERROR", "usage-limit"], ["REQUEST_BUDGET_EXCEEDED", "usage-limit"], ["AUTH_REQUIRED", "auth"]
])("retains the cooldown for public Adapter error %s after its native text is redacted", (code, cause) => {
  expect(decideProviderGroupFailure({ code, message: "The service could not complete the request." }, "run"))
    .toMatchObject({ action: "switch", cause, cool: true });
  expect(decideProviderGroupFailure({ code, stateMayHaveChanged: true }, "start")).toEqual({ action: "stay", why: "unknown-effect" });
});

it("classifies server_overloaded and reason upstream-overload as overload cooldown triggers", () => {
  expect(decideProviderGroupFailure({ reason: "upstream-overload" }, "run"))
    .toMatchObject({ action: "switch", cause: "overload", cool: true });
  expect(decideProviderGroupFailure({ codexErrorInfo: "server_overloaded" }, "run"))
    .toMatchObject({ action: "switch", cause: "overload", cool: true });
  expect(decideProviderGroupFailure({ message: "Upstream returned server overloaded" }, "run"))
    .toMatchObject({ action: "switch", cause: "overload", cool: true });
});
