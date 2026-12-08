import { describe, expect, it } from "vitest";
import { buildSessionHandoffText } from "./session-handoff-text.js";

describe("buildSessionHandoffText historical image mentions", () => {
  it("escapes historical @image mentions in replay and work ledger when handing off to Claude Code", () => {
    const messages = [
      { role: "user" as const, createdAt: 1, content: "Inspect @mockup.png and @\"screens/hero shot.webp\"" },
      {
        role: "tool_use" as const,
        createdAt: 2,
        content: {
          toolName: "Bash",
          input: { command: "cp @mockup.png out.png" }
        }
      },
      {
        role: "tool_use" as const,
        createdAt: 3,
        content: {
          toolName: "Edit",
          input: { file_path: "@banner.jpg" }
        }
      },
      {
        role: "tool_use" as const,
        createdAt: 4,
        content: {
          toolName: "Read",
          input: { file_path: "@missing.gif" }
        }
      },
      {
        role: "tool_result" as const,
        createdAt: 5,
        content: { isError: true, output: "ENOENT @missing.gif" }
      }
    ];

    const claudeHandoff = buildSessionHandoffText(messages, {
      sessionId: "sess-1",
      fromLabel: "Pi",
      toLabel: "Claude Code",
      mode: "full",
      includeToolResults: true
    });
    expect(claudeHandoff).toContain("\\u0040mockup.png");
    expect(claudeHandoff).toContain("\\u0040banner.jpg");
    expect(claudeHandoff).toContain("\\u0040missing.gif");
    expect(claudeHandoff).not.toMatch(/(^|\s)@(?:"screens\/hero shot\.webp"|mockup\.png|banner\.jpg|missing\.gif)/u);

    const piHandoff = buildSessionHandoffText(messages, {
      sessionId: "sess-1",
      fromLabel: "Claude Code",
      toLabel: "Pi",
      mode: "full",
      includeToolResults: true
    });
    expect(piHandoff).toContain("@mockup.png");
    expect(piHandoff).not.toContain("\\u0040mockup.png");
  });
});
