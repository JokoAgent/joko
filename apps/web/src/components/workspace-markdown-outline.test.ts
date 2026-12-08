import { describe, expect, it } from "vitest";
import { extractMarkdownOutline } from "./workspace-markdown-outline.js";

describe("extractMarkdownOutline", () => {
  it("extracts ATX headings with line numbers and cleans inline formatting", () => {
    const md = [
      "# Introduction ##",
      "Some text",
      "## Getting `Started` with [Joko](https://example.test) <!-- note -->",
      "### **Deep** Dive",
      "####Not a heading"
    ].join("\n");
    expect(extractMarkdownOutline(md).map(({ level, text, line }) => ({ level, text, line }))).toEqual([
      { level: 1, text: "Introduction", line: 1 },
      { level: 2, text: "Getting Started with Joko", line: 3 },
      { level: 3, text: "Deep Dive", line: 4 }
    ]);
  });

  it("ignores headings inside fenced code blocks, list/blockquote fences, and HTML comments", () => {
    const md = [
      "# Top",
      "```md",
      "# Inside Backtick Fence",
      "```",
      "~~~",
      "## Inside Tilde Fence",
      "~~~",
      "<!--",
      "```",
      "## Unclosed fence inside comment",
      "-->",
      "## After Comment",
      "- ```md",
      "  ### Inside List Fence",
      "  ```",
      "> ```md",
      "> ### Inside Quote Fence",
      "## After Quote Exit"
    ].join("\n");
    expect(extractMarkdownOutline(md).map(({ level, text, line }) => ({ level, text, line }))).toEqual([
      { level: 1, text: "Top", line: 1 },
      { level: 2, text: "After Comment", line: 12 },
      { level: 2, text: "After Quote Exit", line: 18 }
    ]);
  });

  it("stays linear on pathological repeated backticks and line separators", () => {
    const hostile = `${"`".repeat(20_000)}\u2028\u2029\`\n# Safe Heading`;
    const started = performance.now();
    const items = extractMarkdownOutline(hostile);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(items).toEqual([expect.objectContaining({ level: 1, text: "Safe Heading", line: 2 })]);
  });
});
