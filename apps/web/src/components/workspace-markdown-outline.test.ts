import { describe, expect, it } from "vitest";
import { OUTLINE_TOGGLE_MIN_HEADINGS, extractMarkdownOutline, stripInlineMarkdown } from "./workspace-markdown-outline.js";

describe("extractMarkdownOutline", () => {
  it("extracts ATX headings with line numbers and cleans inline formatting", () => {
    const md = [
      "# Introduction ##",
      "Some text",
      "## Getting `Started` with [Joko](https://example.test) <!-- note -->",
      "### **Deep** Dive",
      "####Not a heading"
    ].join("\n");
    expect(OUTLINE_TOGGLE_MIN_HEADINGS).toBe(2);
    expect(extractMarkdownOutline(md).map(({ level, text, line }) => ({ level, text, line }))).toEqual([
      { level: 1, text: "Introduction", line: 1 },
      { level: 2, text: "Getting Started with Joko", line: 3 },
      { level: 3, text: "Deep Dive", line: 4 }
    ]);
  });

  it("skips leading YAML frontmatter closed by --- or ... without swallowing headings after a horizontal rule", () => {
    const md = [
      "---",
      "title: Example",
      "# YAML comment inside frontmatter",
      "---",
      "# First Visible Heading",
      "---",
      "## After Horizontal Rule"
    ].join("\n");
    expect(extractMarkdownOutline(md).map(({ level, text, line }) => ({ level, text, line }))).toEqual([
      { level: 1, text: "First Visible Heading", line: 5 },
      { level: 2, text: "After Horizontal Rule", line: 7 }
    ]);

    const dotClosed = ["---", "# Ignored in frontmatter", "...", "# Visible"].join("\n");
    expect(extractMarkdownOutline(dotClosed).map(({ level, text, line }) => ({ level, text, line }))).toEqual([
      { level: 1, text: "Visible", line: 4 }
    ]);
  });

  it("ignores headings inside fenced code blocks, 4+ space indented list fences, unclosed list fences, blockquote fences, and HTML comments", () => {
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
      "10. ```md",
      "    ### Inside 4-Space Ordered List Fence",
      "    ```",
      "  - ```sh",
      "    ### Inside 4-Space Nested List Fence",
      "    ```",
      "- ```sh",
      "  ### Inside Unclosed List Fence",
      "## After Leaving Unclosed List Fence",
      "> ```md",
      "> ### Inside Quote Fence",
      "## After Quote Exit"
    ].join("\n");
    expect(extractMarkdownOutline(md).map(({ level, text, line }) => ({ level, text, line }))).toEqual([
      { level: 1, text: "Top", line: 1 },
      { level: 2, text: "After Comment", line: 12 },
      { level: 2, text: "After Leaving Unclosed List Fence", line: 24 },
      { level: 2, text: "After Quote Exit", line: 27 }
    ]);
  });

  it.each([
    ["- Notes", "  <!--", "  ## Example", ""],
    ["1. Notes", "", "   ~~~md", "   ## Example"],
    ["> - Notes", ">   - Nested", ">     <!--", ">     ## Example"],
    ["- Notes", "  > A quotation", "  > ~~~md", "  > ## Example"]
  ])("recognizes the next real section after leaving %s", (...prefix) => {
    const source = [...prefix, "## Next section", "", "### Details"].join("\n");
    expect(extractMarkdownOutline(source).map(({ text, line }) => [text, line])).toEqual([
      ["Next section", 5], ["Details", 7]
    ]);
  });

  it("preserves intraword underscores, inline code spans, and math comparisons while stripping HTML tags and emphasis", () => {
    expect(stripInlineMarkdown("foo_bar_baz and _italic_ with `x_y * <z>` and a < b > c <span>tag</span>")).toBe(
      "foo_bar_baz and italic with x_y * <z> and a < b > c tag"
    );
  });

  it("stays linear on pathological repeated backticks and line separators", () => {
    const hostile = `${"`".repeat(20_000)}\u2028\u2029\`\n# Safe Heading`;
    const started = performance.now();
    const items = extractMarkdownOutline(hostile);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(items).toEqual([expect.objectContaining({ level: 1, text: "Safe Heading", line: 2 })]);
  });
});
