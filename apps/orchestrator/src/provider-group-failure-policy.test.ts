import { expect, it } from "vitest";
import { decideProviderGroupFailure } from "./provider-group-failure-policy.js";

it.each([
  ["UPSTREAM_OVERLOADED", "overload"], ["RATE_LIMITED", "usage-limit"], ["QUOTA_EXCEEDED", "usage-limit"],
  ["BILLING_ERROR", "usage-limit"], ["AUTH_REQUIRED", "auth"]
])("retains the cooldown for public Adapter error %s after its native text is redacted", (code, cause) => {
  expect(decideProviderGroupFailure({ code, message: "The service could not complete the request." }, "run"))
    .toMatchObject({ action: "switch", cause, cool: true });
  expect(decideProviderGroupFailure({ code, stateMayHaveChanged: true }, "start")).toEqual({ action: "stay", why: "unknown-effect" });
});
