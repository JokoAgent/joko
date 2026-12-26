import JSZip from "jszip";
import { expect, it } from "vitest";
import { prepareTaskAttachment } from "./index.js";

it("renders an on-demand attachment from the approved copy without adding any document relationships to external resources", async () => {
  const input = { format: "docx", title: "项目简报", content: "## Findings\n\nA **stable** baseline." };
  const prepared = prepareTaskAttachment(input);
  input.content = "replaced";
  const zip = await JSZip.loadAsync(await prepared.render());
  const xml = await zip.file("word/document.xml")!.async("string");
  expect(xml).toContain("项目简报");
  expect(xml).toContain("stable");
  expect(xml).not.toContain("replaced");
  for (const relationship of zip.file(/\.rels$/u)) {
    expect(await relationship.async("string")).not.toContain('TargetMode="External"');
  }
  for (const format of ["md", "txt"]) {
    const text = prepareTaskAttachment({ format, title: "小结", content: "One\nTwo ✨" });
    expect(text.fileName).toBe("document." + format);
    expect((await text.render()).toString("utf8")).toBe((format === "md" ? "# " : "") + "小结\n\nOne\nTwo ✨");
  }
});

it("rejects resources, path controls and oversized on-demand document bodies before rendering", () => {
  for (const content of [" ", "[text](other.md)", "![alt](../private.png)", "<script>unsafe</script>",
    "[hidden]: private.txt", "a\u0000b", "\u202eabc", "file:/private", "https://example.test", "a\ud800b",
    "www.example.test", "mail@example.test", "字".repeat(90_000)]) {
    expect(() => prepareTaskAttachment({ format: "md", content })).toThrow();
  }
  for (const override of [{ title: "Two\nlines" }, { title: "字".repeat(86) }, { title: "[ref](x)" },
    { path: "note.txt" }, { outPath: "elsewhere" }, { format: "html" }, { content: 3 }]) {
    expect(() => prepareTaskAttachment({ format: "txt", content: "sample", ...override })).toThrow();
  }
});
