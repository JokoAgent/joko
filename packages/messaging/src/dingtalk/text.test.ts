import { describe, expect, it } from "vitest";

import { DINGTALK_TEXT_LIMIT, dingTalkMarkdownTitle, splitDingTalkText } from "./text.js";

describe("dingTalkMarkdownTitle", () => {
  it("uses readable link text and counts the notification limit in Unicode code points", () => {
    expect(dingTalkMarkdownTitle("---\r\n\r\n- **[周报](https://example.test)**\n正文")).toBe("周报");
    expect(dingTalkMarkdownTitle("# " + "🚀".repeat(64))).toBe("🚀".repeat(64));
    expect(dingTalkMarkdownTitle("# " + "🚀".repeat(65))).toBe("🚀".repeat(63) + "…");
    expect(dingTalkMarkdownTitle("~~~js\n  \n---\n~~~")).toBe("Joko");
  });
});

describe("splitDingTalkText", () => {
  it("prefers line boundaries and never splits a surrogate pair", () => {
    const chunks = splitDingTalkText(`${"a".repeat(DINGTALK_TEXT_LIMIT - 2)}\n\n😀tail`);

    expect(chunks.join("\n").replace(/\n+/gu, "\n")).toBe(`${"a".repeat(DINGTALK_TEXT_LIMIT - 2)}\n😀tail`);
    expect(chunks.every((chunk) => chunk.length <= DINGTALK_TEXT_LIMIT)).toBe(true);
    expect(chunks.some((chunk) => /[\ud800-\udbff]$/u.test(chunk))).toBe(false);
    expect(splitDingTalkText("   ")).toEqual(["(Empty response)"]);
  });
});
