import type { PersistedEvent, PersistedSessionEvent } from "@joko/store";
import { describe, expect, it } from "vitest";
import {
  cleanSingleLinePreview,
  computeSessionContextBreakdown,
  estimateTextTokens,
  formatToolLabel,
  TOKENS_PER_IMAGE
} from "./context-breakdown.js";

function makeEvent(id: string, sequence: number, payload: PersistedSessionEvent["payload"], emittedAt = 1_700_000_000_000 + sequence * 1_000): PersistedEvent {
  return {
    id,
    globalCursor: BigInt(sequence),
    revision: BigInt(sequence),
    sessionId: "sess-1",
    backendId: "pi",
    targetId: "target-1",
    generation: 1,
    traceId: "trace-1",
    sequence: BigInt(sequence),
    emittedAt,
    payload
  };
}

describe("computeSessionContextBreakdown", () => {
  it("estimates CJK and Latin tokens, cleans previews, and formats tool labels", () => {
    expect(estimateTextTokens("abcd")).toBe(1);
    expect(estimateTextTokens("你好世界")).toBe(3); // Math.ceil(4 / 1.5)
    expect(estimateTextTokens("你好abcd")).toBe(3); // ceil(2/1.5)=2 + ceil(4/4)=1
    expect(cleanSingleLinePreview("hello   \n  data:image/png;base64,AAAA==   world")).toBe("hello [Image] world");
    expect(formatToolLabel("read_file")).toBe("Read");
    expect(formatToolLabel("bash")).toBe("Bash");
    expect(formatToolLabel("browser_open")).toBe("Browser_open");
  });

  it("attributes user, assistant, tools, media, and unattributed runtime overhead accurately", () => {
    const events: PersistedEvent[] = [
      makeEvent("ev-user-1", 1, {
        type: "message_complete",
        role: "user",
        blocks: [
          { kind: "text", text: "Please inspect this screenshot and summarize the stack trace." },
          { kind: "image", blob: { id: "blob-1", sha256: "a".repeat(64), byteLength: 120_000, mimeType: "image/png" } }
        ]
      }),
      makeEvent("ev-tool-start-1", 2, {
        type: "tool_start",
        callId: "call-1",
        name: "read_file",
        input: JSON.stringify({ path: "src/app.ts" })
      }),
      makeEvent("ev-tool-result-1", 3, {
        type: "tool_result",
        callId: "call-1",
        name: "read_file",
        output: "const x = 1;\n".repeat(400) + "\n[output truncated to fit context]",
        isError: false
      }),
      makeEvent("ev-assistant-1", 4, {
        type: "message_complete",
        role: "assistant",
        blocks: [
          { kind: "text", text: "Here is the root cause and fix." },
          // Duplicate tool_call already tracked via standalone tool_start should not double count
          { kind: "tool_call", callId: "call-1", name: "read_file", input: JSON.stringify({ path: "src/app.ts" }) }
        ]
      })
    ];

    const breakdown = computeSessionContextBreakdown({
      sessionId: "sess-1",
      accountFingerprint: "acct-fp-1",
      reportedContextTokens: 10_000,
      reportedContextWindow: 200_000,
      events,
      now: 1_700_001_000_000
    });

    expect(breakdown.accountFingerprint).toBe("acct-fp-1");
    expect(breakdown.hasTruncatedToolResults).toBe(true);
    expect(breakdown.hasContextRebuild).toBe(false);
    expect(breakdown.totalBasisTokens).toBe(10_000);
    expect(breakdown.messageCount).toBe(4);

    const byKey = new Map(breakdown.categories.map(item => [item.key, item]));
    expect(byKey.get("media")?.estimatedTokens).toBe(TOKENS_PER_IMAGE);
    expect(byKey.get("user")?.estimatedTokens).toBeGreaterThan(0);
    expect(byKey.get("assistant")?.estimatedTokens).toBeGreaterThan(0);
    expect(byKey.get("tools")?.estimatedTokens).toBeGreaterThan(1_000);
    expect(byKey.get("unattributed")?.estimatedTokens).toBe(10_000 - breakdown.estimatedVisibleTokens);

    const topTool = breakdown.topItems.find(item => item.role === "tool_result");
    expect(topTool?.eventId).toBe("ev-tool-start-1");
    expect(topTool?.label).toBe("Read");
    expect(topTool?.truncated).toBe(true);
  });

  it("slices active context after compaction or context_rebuild and attributes handoff tokens to unattributed", () => {
    const events: PersistedEvent[] = [
      makeEvent("ev-old-user", 1, {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "x".repeat(8_000) }]
      }),
      makeEvent("ev-rebuild", 2, {
        type: "context_rebuild",
        reason: "context_overflow",
        handoff: "summary ".repeat(200),
        replayScheduled: false
      }),
      makeEvent("ev-new-user", 3, {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Continue from here." }]
      })
    ];

    const breakdown = computeSessionContextBreakdown({
      sessionId: "sess-1",
      accountFingerprint: "acct-fp-2",
      reportedContextTokens: 0,
      reportedContextWindow: 200_000,
      events
    });

    expect(breakdown.hasContextRebuild).toBe(true);
    expect(breakdown.messageCount).toBe(1);
    const byKey = new Map(breakdown.categories.map(item => [item.key, item]));
    expect(byKey.get("user")?.estimatedTokens).toBe(estimateTextTokens("Continue from here."));
    expect(byKey.get("unattributed")?.estimatedTokens).toBe(estimateTextTokens("summary ".repeat(200)));
    expect(breakdown.topItems.map(item => item.eventId)).toEqual(["ev-new-user"]);
  });

  it("resets history after context_cleared and skips hidden host continuation messages", () => {
    const events: PersistedEvent[] = [
      makeEvent("ev-before-clear", 1, {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Old prompt before clear" }]
      }),
      makeEvent("ev-clear", 2, { type: "context_cleared" }),
      makeEvent("ev-hidden-cont", 3, {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Hidden continuation" }],
        automaticContinuation: { recoveryId: "rec-1" }
      }),
      makeEvent("ev-after-clear", 4, {
        type: "message_complete",
        role: "assistant",
        blocks: [{ kind: "text", text: "Fresh start." }]
      })
    ];

    const breakdown = computeSessionContextBreakdown({
      sessionId: "sess-1",
      accountFingerprint: "acct-fp-3",
      reportedContextTokens: 0,
      reportedContextWindow: 200_000,
      events
    });

    expect(breakdown.hasContextRebuild).toBe(false);
    expect(breakdown.messageCount).toBe(1);
    expect(breakdown.topItems.map(item => item.eventId)).toEqual(["ev-after-clear"]);
  });
});
