import type { InteractionRecord, PersistedSessionEvent } from "@joko/store";
import { describe, expect, it } from "vitest";
import { ACP_HANDOFF_MAX_UTF8_BYTES, buildSessionHandoff, buildSessionHandoffText, estimateSessionHandoffTokens, fitSessionHandoffForInput, sessionHandoffMessages } from "./session-handoff-text.js";

const handoffOptions = { sessionId: "sess-1", fromLabel: "Pi", toLabel: "Claude Code", includeToolResults: true };

function historyEvent(cursor: number, runId: string, payload: PersistedSessionEvent["payload"]): PersistedSessionEvent {
  return {
    id: `event-${cursor}`, globalCursor: BigInt(cursor), sequence: BigInt(cursor), revision: 1n,
    emittedAt: 1, backendId: "pi", targetId: "workspace", sessionId: handoffOptions.sessionId,
    generation: 1, traceId: "test", runId, payload
  };
}

const refusedError = {
  code: "CONTENT_POLICY", message: "Private provider detail", phase: "stream", retryable: false,
  stateMayHaveChanged: true, recovery: ""
};

describe("provider refusals in Session handoff", () => {
  it("carries text and work status across an inline media failure without replaying payloads or diagnostics", () => {
    const history = sessionHandoffMessages([
      historyEvent(1, "media", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Verify page two data:image/jpeg;base64,private-bytes" }] }),
      historyEvent(2, "media", { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Page one completed" }] }),
      historyEvent(3, "media", { type: "tool_start", callId: "read-page", name: "read", input: '{"data":"private-image"}' }),
      historyEvent(4, "media", { type: "tool_result", callId: "read-page", name: "read", output: "private-output", isError: false }),
      historyEvent(5, "media", { type: "error", terminal: true, error: { ...refusedError, code: "ACP_INLINE_MEDIA_LIMIT", message: "private-diagnostic" } })
    ], { withoutMedia: true });
    const handoff = buildSessionHandoffText(history, { ...handoffOptions, mode: "full" });
    expect(handoff).toContain("Verify page two");
    expect(handoff).toContain("Page one completed");
    expect(handoff).toContain("read-page");
    expect(handoff).not.toMatch(/private-|base64|data:image/iu);
  });

  it.each(["error", "run_state"] as const)("closes the refused run from a durable %s event", kind => {
    const refusal: PersistedSessionEvent["payload"] = kind === "error"
      ? { type: "error", terminal: true, error: refusedError }
      : { type: "run_state", state: "failed", error: refusedError };
    const history = [
      historyEvent(1, "refused", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Earlier user text" }] }),
      historyEvent(2, "refused", { type: "text_delta", blockId: "partial", delta: "Earlier partial text" }),
      historyEvent(3, "refused", { type: "tool_start", callId: "old", name: "Edit", input: '{"path":"earlier.txt"}' }),
      historyEvent(4, "refused", refusal),
      historyEvent(5, "safe", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Next user text" }] }),
      historyEvent(6, "refused", { type: "run_state", state: "failed", error: refusedError }),
      historyEvent(7, "refused", { type: "text_delta", blockId: "late", delta: "Late refused output" }),
      historyEvent(8, "safe", { type: "tool_start", callId: "new", name: "Edit", input: '{"path":"next.txt"}' })
    ];
    const all = sessionHandoffMessages(history);
    for (const [mode, messages] of [["full", all], ["delta", sessionHandoffMessages(history, { afterCursor: 4n })]] as const) {
      const handoff = buildSessionHandoffText(messages, { ...handoffOptions, mode, workStateMessages: all });
      expect(handoff.match(/The provider declined an earlier turn\. It is closed\./gu)).toHaveLength(1);
      expect(handoff).toContain("Next user text");
      expect(handoff).toContain("next.txt");
      expect(handoff).not.toMatch(/Earlier user text|Earlier partial text|earlier\.txt|Late refused output|Private provider detail|search_chat_history/u);
    }
  });

  it.each(["full", "delta"] as const)("closes a refused Run with no remaining user row at a tied timestamp in %s replay", mode => {
    const history = [
      historyEvent(1, "refused", { type: "tool_start", callId: "same", name: "Edit", input: '{"path":"discarded.txt"}' }),
      historyEvent(2, "refused", { type: "text_delta", blockId: "old", delta: "closed fragment" }),
      historyEvent(3, "refused", { type: "run_state", state: "failed", error: refusedError }),
      historyEvent(4, "next", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Check the final file" }] }),
      historyEvent(5, "next", { type: "tool_start", callId: "same", name: "Edit", input: '{"path":"final.txt"}' }),
      historyEvent(6, "refused", { type: "tool_result", callId: "same", name: "Edit", output: "late rejected work", isError: false }),
      historyEvent(7, "refused", { type: "error", terminal: true, error: refusedError })
    ];
    const all = sessionHandoffMessages(history);
    const replay = mode === "full" ? all : sessionHandoffMessages(history, { afterCursor: 3n });
    const note = buildSessionHandoffText(replay, { ...handoffOptions, mode, crossBackend: true, workStateMessages: all });
    expect(note.match(/The provider declined an earlier turn\. It is closed\./gu)).toHaveLength(1);
    expect(note).toContain("Check the final file");
    expect(note).toContain("final.txt");
    expect(note).not.toMatch(/discarded\.txt|closed fragment|late rejected work|Private provider detail/u);
  });

  it("preserves ordinary errors and notices that did not close the run", () => {
    const error = { ...refusedError, code: "INVALID_REQUEST", message: "Provider content policy mentioned in a regular validation error" };
    const history = sessionHandoffMessages([
      historyEvent(1, "ordinary", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Retained user text" }] }),
      historyEvent(2, "ordinary", { type: "error", terminal: false, error: { ...refusedError, message: "Temporary policy notice" } }),
      historyEvent(3, "ordinary", { type: "error", terminal: true, error })
    ]);
    const handoff = buildSessionHandoffText(history, { ...handoffOptions, mode: "full" });
    expect(handoff).toContain("Retained user text");
    expect(handoff).toContain(error.message);
    expect(handoff).toContain("search_chat_history");
    expect(handoff).not.toContain("It is closed.");
  });
});

describe("work ledger in Session handoff", () => {
  const workLedger = (history: readonly PersistedSessionEvent[]): string =>
    buildSessionHandoffText(sessionHandoffMessages(history), { ...handoffOptions, mode: "full" })
      .split("== Work ledger (auto-extracted) ==\n")[1]!.split("\n\n")[0]!;

  it("finds bounded failed paths after long diagnostics, with explicit FAIL ahead of fallback paths", () => {
    const output = [
      "x".repeat(240_000), "XFAIL misleading first.spec.ts:1 FAIL\tchosen/path.ts",
      "Trace src/a.test.spec.ts:3 other.test.ts", "here: test/cli.spec.mjs:4", "FAIL ignored.ts"
    ].join("\n");
    const ledger = workLedger([
      historyEvent(1, "long", { type: "tool_start", callId: "run", name: "command", input: "pnpm test" }),
      historyEvent(2, "long", { type: "tool_result", callId: "run", name: "command", output, isError: true })
    ]);
    expect(ledger.split("Failed attempts:\n")[1]).toBe("- chosen/path.ts\n- src/a.test.spec.ts\n- test/cli.spec.mjs");
  });

  it.each(["full", "delta"] as const)("extracts failed PowerShell paths without tags or bare suffixes in a %s handoff", mode => {
    const command = (at: number, output: string, isError: boolean) => [
      historyEvent(at, "run", { type: "tool_start", callId: String(at), name: "PowerShell", input: '{"command":"pnpm test"}' }),
      historyEvent(at + 1, "run", { type: "tool_result", callId: String(at), name: "PowerShell", output, isError })
    ];
    const failure = "<tool_use_error>FAIL src\\or\0der.ts</tool_use_error>";
    const messages = sessionHandoffMessages([
      ...command(1, failure, true),
      ...command(3, "kind .spec.ts src\\read.spec.ts:1\r\nkind .test.ts src\\copy.test.test.ts:2", true),
      ...command(5, "<tool_use_error>FAIL example.ts</tool_use_error>", false),
      ...command(7, failure, true)
    ]);
    const note = buildSessionHandoffText(messages, { ...handoffOptions, mode, crossBackend: true, includeToolResults: false });
    expect(note.split("Failed attempts:\n")[1]?.split("\n\n")[0]).toBe(
      "- src\\order.ts\n- src\\read.spec.ts\n- src\\copy.test.test.ts\n- src\\order.ts"
    );
    expect(note).not.toMatch(/tool_use_error|example\.ts|\0/u);
  });

  it("drops NUL before media elision, tool serialization, excerpting and budgeting without changing layout", () => {
    const output = "before\0\0after\n\t\x1b[31mred\x1b[0m";
    const history = [
      historyEvent(1, "binary", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Use\0this" }] }),
      historyEvent(2, "binary", { type: "tool_start", callId: "bin", name: "bash", input: JSON.stringify({ cmd: "che\0ck" }) }),
      historyEvent(3, "binary", { type: "tool_result", callId: "bin", name: "bash", output, isError: false }),
      historyEvent(4, "binary", { type: "tool_result", callId: "pic", name: "Read", output: "data:image/png;base\u000064,ABCD", isError: false })
    ];
    const messages = sessionHandoffMessages(history);
    const note = buildSessionHandoffText(messages, { ...handoffOptions, mode: "full" });
    expect(note).toContain("Usethis");
    expect(note).toContain("beforeafter\n\t\x1b[31mred\x1b[0m");
    expect(note).toContain('{"cmd":"check"}');
    expect(note).toContain("[image omitted]");
    expect(note).not.toMatch(/\0|\uFFFD|\\u0000|ABCD/u);
    expect(fitSessionHandoffForInput(note + "\0", { input: "next", sessionId: handoffOptions.sessionId, maxUtf8Bytes: Buffer.byteLength(note) })).toBe(note);
  });

  it("uses Pi and Codex tool inputs and pairs repeated call IDs by their original Run", () => {
    const history = [
      historyEvent(1, "pi", { type: "tool_start", callId: "edit", name: "edit", input: '{"path":"notes  2.txt"}' }),
      historyEvent(2, "pi", { type: "tool_start", callId: "same", name: "PowerShell", input: '{"cmd":"Get-ChildItem"}' }),
      historyEvent(3, "codex", { type: "tool_start", callId: "move", name: "file_change",
        input: JSON.stringify({ changes: [{ path: "old.txt", kind: { type: "update", movePath: "new.txt" }, diff: "Original patch text" }] }) }),
      historyEvent(4, "codex", { type: "tool_start", callId: "same", name: "command", input: "/bin/bash -lc 'echo second task'" }),
      historyEvent(5, "pi", { type: "tool_result", callId: "same", name: "PowerShell", output: "", isError: false }),
      historyEvent(6, "codex", { type: "tool_result", callId: "same", name: "command", output: "FAIL fixture.test.ts", isError: true })
    ];
    const ledger = workLedger(history);
    for (const row of ["- notes  2.txt", "- old.txt", "- new.txt", "- Get-ChildItem → ok", "- echo second task → failed", "- fixture.test.ts"]) {
      expect(ledger.split("\n")).toContain(row);
    }
    expect(ledger).not.toMatch(/bash -lc|Original patch text/u);
  });

  it("bounds the work ledger when a run touches many long paths", () => {
    const history = Array.from({ length: 20 }, (_, index) => historyEvent(index + 1, "large", {
      type: "tool_start", callId: `write-${index}`, name: "write", input: JSON.stringify({ path: `${index}-${"a".repeat(280)}.txt` })
    }));
    const ledger = workLedger(history);
    expect(ledger.length).toBeLessThan(4000);
    expect(ledger).toContain("(ledger shortened)");
    const note = buildSessionHandoffText([{ role: "assistant", content: "Latest result", createdAt: 25 }], {
      ...handoffOptions, mode: "full", targetContextWindow: 4_000, workStateMessages: sessionHandoffMessages(history)
    });
    const section = note.split("\n\n").find(part => part.startsWith("== Work ledger"));
    expect(section).toContain("(ledger shortened)");
    // 30% of the window, at 2.5 ASCII characters per token, with a quarter reserved for the ledger.
    expect(section!.length).toBeLessThanOrEqual(750);
    expect(note).toContain("Latest result");
    const units = [...note].reduce((sum, char) => sum + (char.codePointAt(0)! < 128 ? 4 : char.length * 10), 0);
    expect(units).toBeLessThanOrEqual(12_000);
  });

  it("uses the last input-only update without forgetting the tool's work kind", () => {
    const ledger = workLedger([
      historyEvent(1, "tools", { type: "tool_start", callId: "cmd", name: "Check", work: { kind: "execute" }, input: "old" }),
      historyEvent(2, "tools", { type: "tool_update", callId: "cmd", name: "Check", output: "", input: '{"command":"pnpm test"}' }),
      historyEvent(3, "tools", { type: "tool_result", callId: "cmd", name: "Check", output: "", isError: false })
    ]);
    expect(ledger).toContain("pnpm test → ok");
    expect(ledger).not.toContain("old");
  });

  it("keeps whole characters at path and command limits and both ends of a long tool input", () => {
    const history = [
      historyEvent(1, "long", { type: "tool_start", callId: "edit", name: "Edit",
        input: JSON.stringify({ path: "p".repeat(239) + "📄.txt", patch: "a".repeat(860), option: "keep-last-field" }) }),
      historyEvent(2, "long", { type: "tool_start", callId: "cmd", name: "Bash",
        input: JSON.stringify({ command: "c".repeat(119) + "📋 next" }) })
    ];
    const text = buildSessionHandoffText(sessionHandoffMessages(history), { ...handoffOptions, mode: "full" });
    expect(text).not.toContain("\uFFFD");
    expect(text).toContain("keep-last-field");
    expect(text).not.toContain("a".repeat(800));
  });

  it("omits image payloads on both sides of tools and preserves ordinary literal results", () => {
    const media = { type: "image", data: "private-pixels", mimeType: "image/png" };
    const literal = ' { "text" : "ordinary", "length" : 10 } ';
    const history = [
      historyEvent(1, "media", { type: "tool_start", callId: "i", name: "Compare",
        input: JSON.stringify({ before: media, after: "data:image/png;base64,ABCD" }) }),
      historyEvent(2, "media", { type: "tool_result", callId: "i", name: "Compare",
        output: JSON.stringify({ result: [media, "ok"] }), isError: false }),
      historyEvent(3, "media", { type: "tool_result", callId: "l", name: "Read", output: literal, isError: false })
    ];
    const text = buildSessionHandoffText(sessionHandoffMessages(history), { ...handoffOptions, mode: "full" });
    expect(text).not.toMatch(/private-pixels|ABCD/u);
    expect(text.match(/\[image omitted\]/gu)).toHaveLength(3);
    expect(text).toContain(literal);
  });
});

describe("native Session handoff budget", () => {
  const options = { ...handoffOptions, mode: "full" as const, targetContextWindow: 1_000_000 };

  it("admits the exact 250K ASCII and 100KB ACP limits and clips the next scalar at dispatch", () => {
    const turn = { sessionId: options.sessionId, targetContextWindow: options.targetContextWindow, input: "Continue." };
    const ascii = "x".repeat(249_996) + "tail";
    expect(fitSessionHandoffForInput(ascii, turn)).toBe(ascii);
    const clipped = fitSessionHandoffForInput("z" + ascii, turn);
    expect(clipped.length).toBeLessThanOrEqual(250_000);
    expect(clipped).toContain("tail");
    const acp = { ...turn, maxUtf8Bytes: ACP_HANDOFF_MAX_UTF8_BYTES };
    const unicode = "😀".repeat((100_000 - 4) / 4) + "tail";
    expect(fitSessionHandoffForInput(unicode, acp)).toBe(unicode);
    const bounded = fitSessionHandoffForInput("甲" + unicode, acp);
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(100_000);
    expect(bounded).toContain("tail");
    expect(bounded).not.toContain("\uFFFD");
  });

  it("replays entire history within the target budget and reduces it for a cross-Backend token cap", () => {
    const text = "begin " + "old conversation ".repeat(5_500) + " original ending";
    const messages = [
      { role: "user", content: text, createdAt: 1 },
      { role: "assistant", content: "Latest reply to retain", createdAt: 2 }
    ];
    const full = buildSessionHandoffText(messages, options);
    expect(full).toContain(text);
    expect(full.length).toBeGreaterThan(20_000);
    const cross = buildSessionHandoffText(messages, { ...options, crossBackend: true });
    expect(cross).not.toContain(text);
    expect(cross).toContain("Latest reply to retain");
    const unknown = buildSessionHandoffText(messages, { ...options, targetContextWindow: undefined });
    expect(unknown.length).toBeLessThanOrEqual(16_000);
    expect(unknown).toContain("Latest reply to retain");
  });

  it("keeps literal JSON from completed user and assistant messages", () => {
    const user = '{"files":["one.ts","two.ts"]}';
    const assistant = '["confirmed", {"reviewed":2}]';
    const history = [
      historyEvent(1, "json", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: user }] }),
      historyEvent(2, "json", { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: assistant }] })
    ];
    const note = buildSessionHandoffText(sessionHandoffMessages(history), options);
    expect(note).toContain("[User]\n" + user);
    expect(note).toContain("[Assistant]\n" + assistant);
  });

  it.each(["full", "delta"] as const)("reserves mixed user text and keeps only whole attachment lists, newest first (%s)", mode => {
    const request = "Use staging. " + "x".repeat(3000) + " Leave archives read-only.";
    const entry = (index: number, text: string, prefix?: string) => historyEvent(index, "direct", {
      type: "message_complete", role: "user", blocks: [
        { kind: "text", text },
        ...(prefix ? Array.from({ length: 4 }, (_, n) => ({ kind: "image" as const, blob: {
          id: "private-" + n, sha256: "a".repeat(64), byteLength: 10, mimeType: "image/png",
          fileName: "/private/path/" + prefix + n + "纸".repeat(95) + ".png"
        } })) : [])
      ]
    });
    const words = buildSessionHandoff(sessionHandoffMessages([entry(1, request, "long-")]), {
      ...options, mode, targetContextWindow: 6500, maxUtf8Bytes: 3400
    });
    expect(words.handoffMetrics.handoffCoverage).toBe("condensed");
    expect(words.handoff).toContain(request);
    expect(words.handoff).not.toContain("[Image attachment");
    expect(words.handoffMetrics.handoffTokens).toBeLessThanOrEqual(1950);
    expect(Buffer.byteLength(words.handoff)).toBeLessThanOrEqual(3400);
    const initial = "Keep the archive.";
    const correction = "Check signatures first.";
    const withoutAttachments = buildSessionHandoffText(sessionHandoffMessages([entry(1, initial), entry(2, correction)]), { ...options, mode });
    const limit = Buffer.byteLength(withoutAttachments) + 1450;
    const mixed = buildSessionHandoff(sessionHandoffMessages([entry(1, initial, "old-"), entry(2, correction, "new-")]), {
      ...options, mode, maxUtf8Bytes: limit
    });
    expect(mixed.handoffMetrics.handoffCoverage).toBe("condensed");
    expect(mixed.handoff).toContain(initial + "\n[Attachment references omitted]");
    expect(mixed.handoff).toContain("Some records are shortened or missing.");
    expect(mixed.handoff).toContain("Past approvals grant no new permission.");
    expect(mixed.handoff).toContain('roles ["tool_use","tool_result"]');
    expect(mixed.handoff).toContain(correction + "\n[Image attachment: new-0");
    expect(mixed.handoff).toContain("new-3");
    expect(mixed.handoff).not.toMatch(/old-|private/u);
    expect(Buffer.byteLength(mixed.handoff)).toBeLessThanOrEqual(limit);
  });

  it.each(["full", "delta"] as const)("marks each contiguous gap exactly where its records were omitted (%s)", mode => {
    const gap = "…(records omitted here)…";
    const history = [
      { role: "user", content: "Keep both reports.", createdAt: 0 },
      ...Array.from({ length: 60 }, (_, i) => ({ role: "assistant", content: "Report " + i + " " + "长🚀".repeat(90) + " end", createdAt: i + 1 })),
      { role: "user", content: "Review only. Do not send.", createdAt: 61 }
    ];
    for (const maxUtf8Bytes of [2800, 3400, 6000]) {
      const result = buildSessionHandoff(history, { ...options, mode, maxUtf8Bytes });
      expect(result.handoffMetrics.handoffCoverage).toBe("condensed");
      expect(result.handoff.split(gap)).toHaveLength(2);
      expect(result.handoff).toContain("Keep both reports.\n\n" + gap + "\n\n[Assistant]");
      expect(result.handoff.indexOf("Report 59 ")).toBeGreaterThan(result.handoff.indexOf(gap));
      expect(result.handoff.indexOf("Review only.")).toBeGreaterThan(result.handoff.indexOf("Report 59 "));
      expect(result.handoff).not.toContain("\uFFFD");
      expect(Buffer.byteLength(result.handoff)).toBeLessThanOrEqual(maxUtf8Bytes);
    }
  });

  it("protects the last direct instructions and attachment across repeated background inputs and long tools", () => {
    const text = "Check scope " + "长".repeat(2800) + " keep release frozen";
    const scheduled = "Nightly check " + "q".repeat(520) + " end of check";
    const history = [
      historyEvent(1, "direct", { type: "message_complete", role: "user", blocks: [{ kind: "text", text }] }),
      historyEvent(2, "attachment", { type: "message_complete", role: "user", blocks: [{ kind: "image", blob: {
        id: "private-image", sha256: "a".repeat(64), byteLength: 10, mimeType: "image/png", fileName: "release.png"
      } }] }),
      ...Array.from({ length: 60 }, (_, i) => historyEvent(3 + i, "schedule-" + i, { type: "message_complete", role: "user",
        automationOrigin: { kind: "scheduler", scheduleName: "Recurring", scheduleId: "private-schedule" },
        blocks: [{ kind: "text", text: scheduled }] })),
      historyEvent(63, "update", { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Last analysis" }] }),
      historyEvent(64, "tools", { type: "tool_start", callId: "call", name: "ReadRules", input: '{"path":"rules.txt"}' }),
      historyEvent(65, "tools", { type: "tool_result", callId: "call", name: "ReadRules", isError: false,
        output: "Begin results " + "🚀".repeat(15000) + " actual verdict" }),
      historyEvent(66, "tools", { type: "tool_start", callId: "last", name: "NextCheck", input: "{}" })
    ];
    const messages = sessionHandoffMessages(history);
    const complete = buildSessionHandoff(messages, options);
    expect(complete.handoffMetrics.handoffCoverage).toBe("complete");
    expect(complete.handoff.split(scheduled)).toHaveLength(61);
    for (const mode of ["full", "delta"] as const) {
      const { handoff, handoffMetrics } = buildSessionHandoff(messages, { ...handoffOptions, mode });
      expect(handoffMetrics.handoffCoverage).toBe("condensed");
      expect(handoff.length).toBeLessThanOrEqual(16_000);
      expect(handoff.split(scheduled)).toHaveLength(2);
      expect(handoff).not.toMatch(/private-|\uFFFD/u);
      let position = -1;
      for (const field of ["Check scope", "keep release frozen", "release.png", "Same scheduled instruction",
        scheduled, "Last analysis", "ReadRules", "rules.txt", "Begin results", "actual verdict", "NextCheck"]) {
        const next = handoff.indexOf(field);
        expect(next, field).toBeGreaterThan(position);
        position = next;
      }
    }
  });

  it("uses durable event order even when clocks regress and a partial reply never closes", () => {
    const messages = sessionHandoffMessages([
      { ...historyEvent(1, "a", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "First" }] }), emittedAt: 10 },
      historyEvent(2, "a", { type: "text_delta", blockId: "p", delta: "Partial" }),
      historyEvent(3, "b", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Second" }] })
    ]);
    expect(messages.map(message => message.content)).toEqual(["First", "Partial", "Second"]);
  });

  it("never substitutes a repeat when schedules differ or the later instruction will not fit", () => {
    const text = "Review the release " + "x".repeat(12_000) + " before sending";
    const messages = ["one", "two", "two"].map((scheduleId, createdAt) => ({
      role: "user", content: text, createdAt, scheduleId, background: true as const
    }));
    for (const [window, byteLimit] of [[4_000, 1_300], [20_000, 6_000], [1_000_000, 13_500]] as const) {
      const { handoff, handoffMetrics } = buildSessionHandoff(messages, {
        ...options, targetContextWindow: window, maxUtf8Bytes: byteLimit
      });
      expect(handoffMetrics.handoffCoverage).toBe("condensed");
      expect(handoffMetrics.handoffTokens).toBeLessThanOrEqual(Math.floor(window * 0.30));
      expect(Buffer.byteLength(handoff)).toBeLessThanOrEqual(byteLimit);
      if (handoff.includes("Same scheduled instruction")) {
        expect(handoff.match(/Same scheduled instruction/gu)).toHaveLength(1);
        expect(handoff).toContain(text);
      } else {
        expect(handoff).toContain("Review the release");
        expect(handoff).toContain("before sending");
      }
    }
  });

  it("bounds scheduled handoff injection even when the ordinary turn would carry the entire note", () => {
    const earlier = "Long context from earlier work. ".repeat(1_200);
    const messages = [
      { role: "user", content: earlier, createdAt: 1 },
      { role: "assistant", content: "Remember the last finding.", createdAt: 2 }
    ];
    const prepared = buildSessionHandoffText(messages, options);
    const turn = { sessionId: handoffOptions.sessionId, targetContextWindow: options.targetContextWindow, input: "Run the scheduled review." };
    expect(fitSessionHandoffForInput(prepared, turn)).toBe(prepared);
    const scheduled = fitSessionHandoffForInput(prepared, { ...turn, compactMode: true });
    expect(scheduled.length).toBeLessThanOrEqual(20_000);
    expect(scheduled).not.toContain(earlier);
    expect(scheduled).toContain("Remember the last finding.");
  });

  it("fits ACP's UTF-8 envelope for CJK and emoji even when the complete replay fits the context window", () => {
    const text = "全文 " + "资料".repeat(15_000) + "🧭".repeat(4_000) + " 原记录结束";
    const messages = [
      { role: "user", content: text, createdAt: 1 },
      { role: "assistant", content: "最后的回复", createdAt: 2 }
    ];
    expect(buildSessionHandoffText(messages, options)).toContain(text);
    const bounded = buildSessionHandoffText(messages, { ...options, maxUtf8Bytes: ACP_HANDOFF_MAX_UTF8_BYTES });
    expect(bounded).not.toContain(text);
    expect(bounded).toContain("最后的回复");
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(ACP_HANDOFF_MAX_UTF8_BYTES);
    expect(bounded).not.toContain("\uFFFD");
  });

  it("reserves the exact new input before sending and keeps the refusal closure when space permits", () => {
    const messages = [
      { role: "error", providerRefusal: true as const, content: "", createdAt: 1 },
      { role: "user", content: "Continue from here. ".repeat(120), createdAt: 2 }
    ];
    const prepared = buildSessionHandoffText(messages, options);
    const targetContextWindow = 4_000;
    const brief = fitSessionHandoffForInput(prepared, {
      sessionId: handoffOptions.sessionId, targetContextWindow, input: "x".repeat(2_450)
    });
    const estimatedUnits = [...brief].reduce((sum, character) => sum + (character.codePointAt(0)! < 128 ? 4 : character.length * 10), 0);
    expect(estimatedUnits).toBeLessThanOrEqual(1_480);
    expect(brief).toContain("The provider declined an earlier turn. It is closed.");
    expect(brief).not.toContain("search_chat_history");
    expect(brief).toMatch(/End of handoff note; the user's new message follows ==$/u);
    expect(fitSessionHandoffForInput(prepared, {
      sessionId: handoffOptions.sessionId, targetContextWindow, input: "x".repeat(2_600)
    })).toBe("");
    expect(buildSessionHandoffText(messages, { ...options, targetContextWindow: 10 })).toBe("");
  });

  const omitted = "Earlier records omitted.\n\n== End of handoff note; the user's new message follows ==";
  const switchHistory = [
    ...Array.from({ length: 60 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant",
      content: "Check the selected workspace. ".repeat(70), createdAt: i })),
    { role: "user", content: "Keep the last correction.", createdAt: 60 },
    { role: "assistant", content: "The updated result is ready.", createdAt: 61 }
  ];
  it.each([
    { occupied: 40_000, inputLength: 15_000, cap: 15_000 },
    { occupied: 40_000, inputLength: 25_000, cap: 5_000 },
    { occupied: 40_000, inputLength: 30_000, cap: 0 },
    { occupied: undefined, inputLength: 20_000, cap: 4_000 },
    { occupied: 0, inputLength: 24_000, cap: 0 }
  ])("reserves the first assembled input of $inputLength against parked use $occupied", ({ occupied, inputLength, cap }) => {
    const target = { ...options, mode: "delta" as const, crossBackend: true, targetContextWindow: 100_000 };
    const prepared = buildSessionHandoff(switchHistory, { ...target, parkedContextTokens: occupied });
    expect(prepared.handoffMetrics.handoffTokens).toBeLessThanOrEqual(occupied ? 15_000 : 12_000);
    const fitted = fitSessionHandoffForInput(prepared.handoff, { sessionId: target.sessionId, targetContextWindow: target.targetContextWindow,
      input: "界".repeat(inputLength), switchContext: prepared.switchContext });
    if (!cap) expect(fitted).toBe(omitted);
    else {
      expect(fitted).toContain("Keep the last correction.");
      expect(fitted).toContain("The updated result is ready.");
      expect(estimateSessionHandoffTokens(fitted)).toBeLessThanOrEqual(cap);
      expect(estimateSessionHandoffTokens(fitted)).toBeGreaterThan(cap * 0.7);
    }
  });

  it("reserves a bounded unknown parked window even before the next input arrives", () => {
    const target = { ...options, mode: "delta" as const, crossBackend: true, targetContextWindow: 40_000 };
    const prepared = buildSessionHandoff(switchHistory, target);
    expect(prepared.handoffMetrics.handoffTokens).toBeLessThanOrEqual(7_000);
    expect(prepared.handoffMetrics.handoffTokens).toBeGreaterThan(5_000);
    expect(buildSessionHandoff(switchHistory, { ...target, crossBackend: false }).handoffMetrics.handoffTokens).toBeGreaterThan(7_000);
  });

  it("distinguishes empty engine switches from an omitted attachment or ledger without exceeding the byte limit", () => {
    const target = { ...options, mode: "full" as const, crossBackend: true, targetContextWindow: 100_000 };
    const fit = (prepared: ReturnType<typeof buildSessionHandoff>, length: number, bytes?: number) =>
      fitSessionHandoffForInput(prepared.handoff, { sessionId: target.sessionId, targetContextWindow: target.targetContextWindow,
        input: "字".repeat(length), switchContext: prepared.switchContext, maxUtf8Bytes: bytes });
    expect(buildSessionHandoff([], target).handoff).toBe("");
    const delta = buildSessionHandoff([], { ...target, mode: "delta", parkedContextTokens: 40_000 });
    expect(fit(delta, 3)).toContain("No new messages while you were away");
    expect(fit(delta, 30_000)).toBe("");
    const file = buildSessionHandoff([{ role: "user", content: "", createdAt: 1, attachmentOnly: true,
      attachmentReplay: { text: "", marker: "[Attachment: brief.pdf]" } }], target);
    const ledger = buildSessionHandoff([], { ...target, workStateMessages: [
      { role: "tool_use", content: { toolName: "Edit", input: { file_path: "index.ts" } }, createdAt: 1 }
    ] });
    for (const note of [file, ledger]) {
      for (const length of [64_965, 64_999, 65_000, 120_000]) expect(fit(note, length)).toBe(omitted);
      expect(fit(note, 65_000, Buffer.byteLength(omitted) - 1)).toBe("");
    }
    expect(fitSessionHandoffForInput(file.handoff, {
      sessionId: target.sessionId, targetContextWindow: 100_000, input: "x".repeat(65_000)
    })).toBe("");
  });

  it("uses half of the remaining parked context for delta history", () => {
    const text = "Previous changes in the other runtime. ".repeat(1_100);
    const messages = [
      { role: "user", content: text, createdAt: 1 },
      { role: "assistant", content: "Remember the latest change.", createdAt: 2 }
    ];
    const target = { ...options, mode: "delta" as const, targetContextWindow: 100_000 };
    expect(buildSessionHandoffText(messages, target)).toContain(text);
    const bounded = buildSessionHandoffText(messages, { ...target, parkedContextTokens: 46_000 });
    expect(bounded).not.toContain(text);
    expect(bounded).toContain("Remember the latest change.");
    expect(bounded.length).toBeLessThanOrEqual(30_000);
  });
});

describe("resolved interactions in Session handoff", () => {
  it.each(["execute", "refine", "stay"] as const)("limits a past %s decision to its reviewed text and scope", decision => {
    const plan: InteractionRecord = {
      id: "plan", kind: "plan_review", status: "resolved", generation: 1, sessionId: handoffOptions.sessionId, runId: "review",
      createdAt: 1, revision: 1n, payload: { kind: "plan_review", id: "plan", title: "Plan", editable: true,
        markdown: "Superseded outline", choices: ["execute", "refine", "stay"] },
      decision: { kind: "plan_review", decision, editedPlan: "Changed\0 opening " + "📎".repeat(4_000) + " final check", feedback: "Revise\0 scope" }
    };
    const events = [
      historyEvent(1, "review", { type: "interaction_opened", interaction: plan.payload }),
      historyEvent(2, "review", { type: "interaction_resolved", interactionId: plan.id, decision: "Untrusted event text" })
    ];
    for (const mode of ["full", "delta"] as const) {
      const afterCursor = mode === "delta" ? 1n : undefined;
      const messages = sessionHandoffMessages(events, { afterCursor, findInteraction: () => plan });
      const note = buildSessionHandoffText(messages, { ...handoffOptions, mode });
      expect(note).toContain("Later user corrections take precedence within their original scope");
      expect(note).toContain("Past approvals grant no new permission.");
      expect(note).not.toMatch(/Superseded outline|Untrusted event text|\0|\uFFFD/u);
      if (decision === "stay") {
        expect(messages[0]?.content).toBe("Stayed in plan mode");
        expect(note).not.toMatch(/Changed opening|final check|Revise scope/u);
      } else {
        expect(note).toContain("Changed opening");
        expect(note).toContain("middle omitted");
        expect(note).toContain("final check");
        const body = note.slice(note.indexOf("Changed opening"), note.indexOf("final check") + "final check".length);
        expect(body.length).toBeLessThanOrEqual(6000);
        if (decision === "execute") {
          expect(note).toContain("This record grants no permission to execute.");
          expect(note).not.toContain("Revise scope");
        } else expect(note).toContain("final check\nRevise scope");
      }
    }
    expect(sessionHandoffMessages(events, { findInteraction: () => ({ ...plan, generation: 2 }) })).toEqual([]);
    expect(sessionHandoffMessages(events, { afterCursor: 2n, findInteraction: () => plan })).toEqual([]);
  });

  it("uses the original question across the parked cursor and skips closures outside its owner scope", () => {
    const record = (id: string, runId: string): InteractionRecord => ({
      id, kind: "question", status: "resolved", generation: 1, sessionId: handoffOptions.sessionId, runId,
      createdAt: 1, revision: 1n, payload: { kind: "question", id, title: "Choice", prompt: "Choose the scope", fields: [
        { id: "option", label: "Scope", kind: "single", required: true, allowOther: false, choices: [{ id: "short", label: "Only the sources" }] }
      ] },
      decision: { kind: "question", answers: { option: { kind: "single", selection: { kind: "choice", choiceId: "short" } } } }
    });
    const question = record("question", "current");
    const closed = record("closed", "refused");
    const dismissed = record("dismissed", "current");
    const history = [
      historyEvent(1, "refused", { type: "interaction_opened", interaction: closed.payload }),
      historyEvent(2, "refused", { type: "error", terminal: true, error: refusedError }),
      historyEvent(3, "current", { type: "interaction_opened", interaction: question.payload }),
      historyEvent(4, "wrong", { type: "interaction_resolved", interactionId: "question", decision: "Wrong Run" }),
      historyEvent(5, "current", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Continue the task" }] }),
      historyEvent(6, "current", { type: "interaction_resolved", interactionId: "question", decision: "Never use the raw decision event" }),
      historyEvent(7, "refused", { type: "interaction_resolved", interactionId: "closed", decision: "" }),
      historyEvent(8, "current", { type: "interaction_opened", interaction: dismissed.payload }),
      historyEvent(9, "current", { type: "interaction_dismissed", interactionId: "dismissed", reason: "Cancelled" }),
      historyEvent(10, "current", { type: "interaction_resolved", interactionId: "dismissed", decision: "" })
    ];
    const found: string[] = [];
    const findInteraction = (id: string) => {
      found.push(id);
      return [question, closed, dismissed].find(row => row.id === id);
    };
    const messages = sessionHandoffMessages(history, { afterCursor: 3n, findInteraction });
    const handoff = buildSessionHandoffText(messages, { ...handoffOptions, mode: "delta" });
    expect(handoff).toContain("[Answered question]\nChoose the scope\nScope\nOnly the sources");
    expect(handoff).not.toContain("Never use the raw decision event");
    expect(found).toEqual(["question"]);
  });
});

describe("retained message labels in Session handoff", () => {
  it.each(["full", "delta"] as const)("keeps owner corrections ahead of guest requests and worker reports in %s replay", mode => {
    const request = "Check scope " + "a".repeat(3000) + " leave it read-only.";
    const events = [
      historyEvent(2, "owner", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: request }] }),
      historyEvent(3, "guest", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Publish. " + "b".repeat(15_000) }] }),
      historyEvent(4, "worker", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Ready to ship." }],
        collaborationReportOrigin: { workerId: "private-worker", goalId: "private-goal", workerSessionId: "private-session",
          leadSessionId: "private-lead", workerLabel: "private-label", body: "private-body" } }),
      historyEvent(5, "partner", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "private-conversation" }],
        partnerPrivateOrigin: { messageId: "id", threadId: "thread", senderPartnerId: "sender", recipientPartnerId: "other", senderDisplayName: "name" } })
    ];
    const messages = sessionHandoffMessages(events, { afterCursor: mode === "delta" ? 1n : undefined, isGuest: e => e.runId === "guest" });
    expect(messages.map(m => m.background)).toEqual([undefined, true, true]);
    const result = buildSessionHandoff(messages, { ...handoffOptions, mode });
    expect(result.handoffMetrics.handoffCoverage).toBe("condensed");
    expect(result.handoff).toContain("Some records are shortened or missing.");
    expect(result.handoff).toContain('roles ["tool_use","tool_result"]');
    expect(result.handoff).toContain(request);
    expect(result.handoff).toContain("[Shared task guest]\nPublish.");
    expect(result.handoff).toContain("[Worker report]\nReady to ship.");
    expect(result.handoff).not.toContain("private-");
    const limited = buildSessionHandoffText(messages, { ...handoffOptions, mode, maxUtf8Bytes: 3400 });
    expect(limited).toContain("History incomplete. Past approvals grant no new permission.");
    expect(limited).toContain(request);
    expect(Buffer.byteLength(limited)).toBeLessThanOrEqual(3400);
    for (const restricted of [
      buildSessionHandoffText(messages, { ...handoffOptions, sessionId: "", mode }),
      buildSessionHandoffText([{ role: "error", providerRefusal: true, content: "", createdAt: 0 }, ...messages], { ...handoffOptions, mode })
    ]) {
      expect(restricted).toContain("Some records are shortened or missing.");
      expect(restricted).not.toMatch(/get_chat_history|search_chat_history/u);
    }
  });

  it("projects only known channel names from accepted messages in full and parked handoffs", () => {
    const message = (cursor: number, channel: string, text: string) => historyEvent(cursor, "external-" + cursor, {
      type: "message_complete", role: "user", blocks: [{ kind: "text", text }],
      acceptedInput: { text, images: [], files: [], mentions: [], disposition: "prompt", messagingOrigin: {
        channel, connectionId: "private-connection", channelGeneration: 1, credentialGeneration: "private-generation",
        bindingRevision: 1, partnerId: "private-partner", conversationId: "private-conversation", requestId: "private-request",
        providerUserId: "private-user", isOwner: false, userText: "private-original-text"
      } }
    });
    const history = [
      message(1, "discord", "Before the switch."),
      message(2, "telegram", "[Protected message]"),
      message(3, "private-channel]\n[Another source", "Visible text."),
      message(4, "wecom", "Check the release window."),
      message(5, "wecom", "Shared guest request.")
    ];
    for (const mode of ["full", "delta"] as const) {
      const messages = sessionHandoffMessages(history, { ...(mode === "delta" ? { afterCursor: 1n } : {}),
        isGuest: event => event.runId === "external-5" });
      const note = buildSessionHandoffText(messages, { ...handoffOptions, mode });
      if (mode === "full") expect(note).toContain("[External message: Discord]\nBefore the switch.");
      else expect(note).not.toMatch(/Discord|Before the switch/u);
      expect(note).toContain("[External message: Telegram]\n[Protected message]");
      expect(note).toContain("[External message: WeCom]\nCheck the release window.");
      expect(note).toContain("[Shared task guest]\nShared guest request.");
      expect(note).not.toContain("[External message: WeCom]\nShared guest request.");
      expect(messages.every(row => row.background)).toBe(true);
      expect(note).toContain("[External message]\nVisible text.");
      expect(note).not.toMatch(/private-|Another source/u);
    }
  });

  it.each(["full", "delta"] as const)("preserves three merged quotes and a quote-only reply once from visible blocks in %s replay", mode => {
    const text = ["first passage", "second passage", "third passage"].map(line => "> <!-- joko-selection-quote -->\n> " + line).join("\n\n");
    const history = [
      historyEvent(1, "quotes", { type: "message_complete", role: "user", blocks: [{ kind: "text", text }],
        acceptedInput: { text, quotesEncoded: true, images: [], files: [], mentions: [], disposition: "prompt" } }),
      historyEvent(2, "reply", { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "> Only the highlighted lines" }],
        acceptedInput: { text: "private original envelope", images: [], files: [], mentions: [], disposition: "prompt" } })
    ];
    const messages = sessionHandoffMessages(history, mode === "delta" ? { afterCursor: 0n } : {});
    const note = buildSessionHandoffText(messages, { ...handoffOptions, crossBackend: true, mode });
    expect(note).toContain(text);
    expect(note.match(/passage/gu)).toHaveLength(3);
    expect(note).toContain("> Only the highlighted lines");
    expect(note).not.toContain("private original envelope");
  });

  it("keeps bounded attachment names and the original source of a task message or scheduled input", () => {
    const blob = (fileName: string) => ({ id: "private-blob", sha256: "a".repeat(64), byteLength: 10, mimeType: "image/png", fileName });
    const history = [
      historyEvent(1, "message", { type: "message_complete", role: "user", taskMessageOrigin: {
        senderSessionId: "private-sender-id", senderSessionTitle: "Release checklist"
      }, blocks: [
        { kind: "text", text: "Check the attachments." },
        { kind: "image", blob: blob("D:\\private-workspace\\review.png"), alt: "unretained-alt" },
        { kind: "artifact", blob: blob("brief.txt"), label: "/private-workspace/brief.txt" },
        ...["page-two.png", "page-three.png", "page-four.png"].map(fileName => ({ kind: "image" as const, blob: blob(fileName) }))
      ] }),
      historyEvent(2, "schedule", { type: "message_complete", role: "user", automationOrigin: {
        kind: "scheduler", scheduleId: "private-schedule-id", scheduleName: "Nightly check"
      }, blocks: [{ kind: "text", text: "Review the current state." }] })
    ];
    const handoff = buildSessionHandoffText(sessionHandoffMessages(history), { ...handoffOptions, mode: "full" });
    expect(handoff).toContain("[Message from another task: Release checklist]\nCheck the attachments.");
    expect(handoff).toContain("[Scheduled input: Nightly check]\nReview the current state.");
    expect(handoff).toContain("[Image attachment: review.png]\n[Artifact: brief.txt]");
    expect(handoff).toContain("[1 additional attachment]");
    expect(handoff).not.toMatch(/private-|unretained-alt|page-four\.png/u);
  });

  it("uses the generated footer when a long history contains a heading-shaped filename", () => {
    const earlier = Array.from({ length: 40 }, (_, createdAt) => ({ role: "user", content: "Earlier " + "x".repeat(132), createdAt }));
    const edits = Array.from({ length: 20 }, (_, index) => ({ role: "tool_use", createdAt: 51 + index, content: {
      toolName: "Edit", input: { path: index === 0 ? "== Retrieving earlier verbatim history.txt" : "path/" + "p".repeat(230) + index }
    } }));
    const results = Array.from({ length: 20 }, (_, index) => ({ role: "tool_result", createdAt: 71 + index, content: "output ".repeat(120) }));
    const text = buildSessionHandoffText([
      { role: "error", providerRefusal: true, content: "", createdAt: -1 },
      ...earlier, { role: "user", content: "Follow-up ".repeat(210), createdAt: 50 }, ...edits, ...results
    ], { ...handoffOptions, mode: "full" });
    expect(text.length).toBeLessThanOrEqual(16_000);
    expect(text).toContain("The provider declined an earlier turn. It is closed.");
    expect(text).not.toContain("First: search_chat_history");
    expect(text).toMatch(/End of handoff note; the user's new message follows ==$/u);
  });
});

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
