import { describe, expect, it } from "vitest";
import { htmlToText } from "./hosted-agent-claude-web-fetch.js";

describe("hosted-agent-claude-web-fetch htmlToText", () => {
  it("iteratively strips nested HTML tags, nested comments, and nested script/style blocks while preserving literal decoded entities", () => {
    const html = [
      "<!DOCTYPE html><html><head>",
      "<title>Hello <b<span>>World</b> &amp; &lt;tag&gt;</title>",
      "</head><body>",
      "<!<!-- inner -->-- hidden comment -->",
      "<scr<script>ipt>alert(1)</script></scr<script>ipt>",
      "<p>Visible <sp<div>an>text</span> and &lt;literal&gt; &amp;amp; entity</p>",
      "<pre>const x = &lt;1&gt;;</pre>",
      "</body></html>"
    ].join("");
    const result = htmlToText(html);
    expect(result.title).toBe("Hello World & <tag>");
    expect(result.text).toContain("Visible text and <literal> &amp; entity");
    expect(result.text).toContain("const x = <1>;");
    expect(result.text).not.toContain("hidden comment");
    expect(result.text).not.toContain("alert(1)");
    expect(result.text).not.toContain("<script>");
  });
});
