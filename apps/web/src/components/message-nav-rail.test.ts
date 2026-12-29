import { describe, expect, it } from "vitest";

import type { TimelineItemView } from "../model.js";
import { translate } from "../i18n.js";
import type { Translator } from "./types.js";
import {
  deriveMessageNavEntries,
  messageNavTickProgress,
  messageNavHasRoom,
  normalizeMessageNavExcerpt,
  pickActiveMessageNavId,
  pickVisibleMessageNavRange,
  planMessageNavTicks,
  promptPreviewLine
} from "./message-nav-rail.js";

function item(id: string, kind: TimelineItemView["kind"], text = "", attachments?: TimelineItemView["attachments"]): TimelineItemView {
  return { id, kind, text, sequence: BigInt(id.replace(/\D/gu, "") || "0"), createdAt: 1, ...(attachments === undefined ? {} : { attachments }) };
}

const t: Translator = (key, values) => translate("en", key, values);

describe("message navigation rail model", () => {
  it("derives real user turns, attachment fallbacks, and the first assistant excerpt", () => {
    const attachment = { id: "a", blobId: "b", sourceRevealAvailable: false, title: "capture", kind: "image" as const, fileName: "capture.png", mediaType: "image/png", byteSize: 4 };
    expect(deriveMessageNavEntries([
      { ...item("u1", "user", "> quoted\n\nFix the parser"), inputDelivery: "prompt" },
      item("a2", "assistant", "## Done\n**Parser** is fixed."),
      item("a3", "assistant", "ignored"),
      { ...item("u4", "user", "", [attachment]), inputDelivery: "prompt" }
    ], t)).toEqual([
      { id: "u1", preview: "Fix the parser", answerExcerpt: "Done Parser is fixed." },
      { id: "u4", preview: "capture.png" }
    ]);
  });

  it("cleans previews without leaking quote markers or markdown noise", () => {
    expect(promptPreviewLine("> old answer\n\ncontinue here")).toBe("continue here");
    expect(normalizeMessageNavExcerpt("<!-- secret --> ## **Answer** [`file`](x)\n- ready")).toBe("## Answer file ready");
    expect(normalizeMessageNavExcerpt("<!<!-- inner -->-- nested hidden --> Visible **answer**")).toBe("Visible answer");
  });

  it("joins only the owner's unquoted words and never ends a preview on half an emoji", () => {
    const body = "> context\r\n  Compare \t  branches \n> ignored\n   and   commit ";
    expect(promptPreviewLine(">  only     quote\n> next", true)).toBe("only quote");
    const head = "x".repeat(159);
    expect(promptPreviewLine(head + "🌿\nnext", true)).toBe(head);
    expect(promptPreviewLine("x".repeat(158) + "🌿\nignored", true)).toBe("x".repeat(158) + "🌿");
    expect(promptPreviewLine("🌿".repeat(100), true)).toBe("🌿".repeat(80));
    const attachment = { id: "a", blobId: "b", sourceRevealAvailable: false, title: "capture", kind: "image" as const,
      fileName: head + "🌿.png", mediaType: "image/png", byteSize: 4 };
    expect(deriveMessageNavEntries([
      { ...item("u1", "user", body), inputDelivery: "prompt" },
      item("a1", "assistant", "<!-- hidden -->**" + "y".repeat(199) + "🌿**"),
      { ...item("u2", "user", body), inputDelivery: "scheduler" },
      { ...item("u3", "user", body), inputDelivery: "prompt", taskMessageSource: { senderSessionId: "remote" } },
      { ...item("u4", "user", "", [attachment]), inputDelivery: "prompt" }
    ], t)).toEqual([
      { id: "u1", preview: "Compare branches and commit", answerExcerpt: "y".repeat(199) },
      { id: "u2", preview: "Compare \t  branches" },
      { id: "u3", preview: "Compare \t  branches" },
      { id: "u4", preview: head }
    ]);
  });

  it("navigates only resolved questions with real answers, only once and in field order", () => {
    const question: NonNullable<TimelineItemView["interaction"]> = {
      id: "q", kind: "question", state: "resolved", title: "Choose", prompt: "Choose fields", questions: [
        { id: "q1", question: "First", answer: { kind: "text", values: [" left ", " right"] } },
        { id: "q2", question: "Skipped" },
        { id: "q3", question: "Confirm", answer: { kind: "boolean", value: false } }
      ]
    };
    const row = (id: string, patch: Partial<typeof question> = {}) => ({ ...item(id, "interaction"), interaction: { ...question, ...patch } });
    expect(deriveMessageNavEntries([
      row("p", { state: "pending" }), row("c", { state: "cancelled" }), row("d", { kind: "permission" }),
      row("s", { questions: [{ id: "skipped", question: "Skipped", answer: { kind: "text", values: [" "] } }] }),
      row("answer"), row("dup"), item("reply", "assistant", "Received"),
      row("long", { id: "second", questions: [{ id: "q", question: "Detail", answer: { kind: "text", values: ["a".repeat(159) + "🌿"] } }] })
    ], t)).toEqual([
      { id: "answer", preview: "left, right · No", answerExcerpt: "Received" }, { id: "long", preview: "a".repeat(159) }
    ]);
  });

  it("marks scheduler prompts without inferring automation from their text", () => {
    const automated = {
      ...item("u1", "user", "nightly check"),
      inputDelivery: "scheduler" as const,
      automationOrigin: { kind: "scheduler", scheduleId: "schedule-1" } as const
    };
    expect(deriveMessageNavEntries([automated, { ...item("u2", "user", "manual check"), inputDelivery: "prompt" }], t)).toEqual([
      { id: "u1", preview: "nightly check", isAutomation: true },
      { id: "u2", preview: "manual check" }
    ]);
  });

  it("keeps only explicit prompt and scheduler boundaries", () => {
    expect(deriveMessageNavEntries([
      { ...item("u1", "user", "initial"), inputDelivery: "prompt" },
      { ...item("u2", "user", "redirect"), inputDelivery: "steer" },
      { ...item("u3", "user", "continue"), inputDelivery: "followUp" },
      { ...item("u4", "user", "scheduled"), inputDelivery: "scheduler" },
      item("u5", "user", "untyped import"),
      { ...item("u6", "user", "future delivery"), inputDelivery: "future" as never }
    ], t).map((entry) => entry.id)).toEqual(["u1", "u4"]);
  });

  it("compresses then truncates ticks and chooses the last turn above the reading line", () => {
    expect(planMessageNavTicks(4, 36)).toEqual({ startIndex: 0, pitchPx: 9, hiddenCount: 0 });
    expect(planMessageNavTicks(8, 48)).toEqual({ startIndex: 0, pitchPx: 6, hiddenCount: 0 });
    expect(planMessageNavTicks(20, 50)).toEqual({ startIndex: 11, pitchPx: 5, hiddenCount: 11 });
    expect(pickActiveMessageNavId(["a", "b", "c"], 40, (index) => [10, 35, 70][index]!)).toBe("b");
    expect(messageNavHasRoom(1_014, 914)).toBe(true);
    expect(messageNavHasRoom(980, 914)).toBe(false);
  });

  it("tracks the visible turn range and graduated interaction scale", () => {
    const tops = [-100, 20, 300, 650, 900];
    expect(pickVisibleMessageNavRange(["a", "b", "c", "d", "e"], 40, 692, (index) => tops[index]!)).toEqual({
      startIndex: 1,
      endIndex: 3
    });
    expect(pickVisibleMessageNavRange(["a", "b"], -200, -10, (index) => [0, 100][index]!)).toBeUndefined();
    expect([undefined, 0, 1, 2, 3, 4].map(messageNavTickProgress)).toEqual([0, 1, 0.7, 0.4, 0.2, 0]);
  });
});
