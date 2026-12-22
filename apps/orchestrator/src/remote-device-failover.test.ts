import { describe, expect, it } from "vitest";
import { remoteDeviceFailureNotice } from "./messaging-manager.js";

describe("remoteDeviceFailureNotice", () => {
  it("formats offline remote computer failures with device name, model, and channel commands", () => {
    const notice = remoteDeviceFailureNotice({
      code: "HOSTED_AGENT_DEVICE_UNREACHABLE",
      message: "The remote computer could not be reached.",
      phase: "turn",
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Retry later."
    }, {
      channel: "telegram",
      deviceName: "Studio Mac",
      modelId: "claude-opus-4-6"
    });
    expect(notice).toContain('Remote computer "Studio Mac" is currently offline or unreachable.');
    expect(notice).toContain("Current model: claude-opus-4-6");
    expect(notice).toContain("/model or /new");
  });

  it("formats access-revoked remote failures and uses Slack commands for Slack channels", () => {
    const notice = remoteDeviceFailureNotice({
      code: "BACKEND_RUN_FAILED",
      message: "Execution blocked [DEVICE_LINK_ACCESS_REVOKED]",
      phase: "turn",
      retryable: false,
      stateMayHaveChanged: false,
      recovery: "Re-authorize the remote computer."
    }, {
      channel: "slack",
      deviceName: "Office Linux"
    });
    expect(notice).toContain('Remote computer "Office Linux" no longer allows remote model access.');
    expect(notice).toContain("!model or !new");
  });

  it("explains an account-wide pause without telling members to switch models or exposing their usage", () => {
    const notice = remoteDeviceFailureNotice({ code: "HOSTED_AGENT_MEMBER_TOKEN_LIMIT_PAUSED", message: "private member 35%" },
      { channel: "slack", deviceName: "Private host", modelId: "original-model" });
    expect(notice).toContain("30-day token limit");
    expect(notice).not.toMatch(/private|35|!model|original-model/iu);
  });

  it("offers a model change for a member limit without declaring the device unavailable or exposing private usage", () => {
    for (const channel of ["slack", "telegram"] as const) {
      const notice = remoteDeviceFailureNotice({ code: "HOSTED_AGENT_MEMBER_BUDGET_PAUSED", message: "private member 35%" },
        { channel, deviceName: "Private host", modelId: "original-model" });
      expect(notice).toContain("shared account limit");
      expect(notice).toContain("original-model");
      expect(notice).toContain(channel === "slack" ? "!model or !new" : "/model or /new");
      expect(notice).not.toMatch(/35%|private|offline|unreachable|revoked/iu);
    }
  });

  it("returns undefined for ordinary non-remote failures", () => {
    expect(remoteDeviceFailureNotice({
      code: "UPSTREAM_OVERLOADED",
      message: "The upstream service is busy.",
      phase: "turn",
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Retry."
    }, { channel: "telegram" })).toBeUndefined();
  });
});
