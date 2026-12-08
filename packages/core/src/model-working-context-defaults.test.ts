import { describe, expect, it } from "vitest";
import {
  CLAUDE_DEFAULT_WORKING_CONTEXT_TOKENS,
  claudeDefaultWorkingContext,
  claudeWireModelId,
  isClaude1MModelIdentity
} from "./model-working-context-defaults.js";

describe("Claude 1M working context defaults and wire channel resolution", () => {
  it("projects 1M Claude chat/responses models to 400K across sources while excluding 200K, private, and non-Anthropic identities", () => {
    expect(claudeDefaultWorkingContext({ id: "claude-opus-4-6" }, 1_000_000)).toBe(CLAUDE_DEFAULT_WORKING_CONTEXT_TOKENS);
    expect(claudeDefaultWorkingContext({ id: "anthropic/claude-sonnet-4-6" }, 1_000_000)).toBe(400_000);
    expect(claudeDefaultWorkingContext({ id: "claude-opus-5-5[1m]", mode: "responses" }, 1_000_000)).toBe(400_000);
    expect(claudeDefaultWorkingContext({ id: "claude-haiku-4-5" }, 200_000)).toBeUndefined();
    expect(claudeDefaultWorkingContext({ id: "private/claude-opus-5-5" }, 1_000_000)).toBeUndefined();
    expect(claudeDefaultWorkingContext({ id: "claude-opus-5-5", mode: "audio_speech" }, 1_000_000)).toBeUndefined();
    expect(claudeDefaultWorkingContext({ id: "claude-alias", resolvedPublicId: "openai/gpt-5" }, 1_000_000)).toBeUndefined();
    expect(isClaude1MModelIdentity({ id: "alias", resolvedPublicId: "anthropic/claude-opus-4-6" })).toBe(true);
  });

  it("retains the [1m] wire suffix from physical capacity rather than working context budget", () => {
    expect(claudeWireModelId("claude-opus-4-6", 1_000_000)).toBe("claude-opus-4-6[1m]");
    expect(claudeWireModelId("opus", 1_000_000)).toBe("opus[1m]");
    expect(claudeWireModelId("claude-opus-4-6[1m]", 1_000_000)).toBe("claude-opus-4-6[1m]");
    expect(claudeWireModelId("claude-haiku-4-5", 200_000)).toBe("claude-haiku-4-5");
    expect(claudeWireModelId("haiku", 1_000_000)).toBe("haiku");
    expect(claudeWireModelId("gpt-6-astra", 1_050_000)).toBe("gpt-6-astra");
  });
});
