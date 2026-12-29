import { createHash } from "node:crypto";
import { existsSync, promises as fs, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { expect, it, vi } from "vitest";
import { DocumentOutputError, markdownToDocxBuffer, publishDocumentOutput, readDocumentInput, type DocumentPathAuthorizer } from "./index.js";

it("preserves Markdown task state, line breaks and literal text in editable Word output", async () => {
  const markdown = [
    "- [x] **Approved**",
    "",
    "  Keep the original.",
    "",
    "- [ ] Send",
    "  1. [X] Attach",
    "  2. [ ] Review",
    "- Ordinary",
    "",
    "Before",
    "",
    "<br>",
    "<BR />",
    "After **one<br>two**",
    "",
    "| Item |",
    "| --- |",
    "| R&amp;D<br/>&#65; &copy; &#x1F331; &lt;br&gt; &amp;lt; |",
    "",
    "Literal `<br> &amp;` and <kbd>Tab</kbd> and \\&lt; &unknown; &amp &#1; &#xFFFF;",
    "",
    "```",
    "&gt;",
    "```"
  ].join("\n");
  const zip = await JSZip.loadAsync(await markdownToDocxBuffer(markdown));
  const xml = await zip.file("word/document.xml")!.async("string");
  const visible = xml.replaceAll("<w:br/>", "\n").replace(/<w:p\/>|<\/w:p>/g, "|").replace(/<[^>]*>/g, "");
  expect(visible).toContain("☑ Approved|Keep the original.|☐ Send|☑ Attach|☐ Review|Ordinary|");
  expect(visible).toContain("Before|||After one\ntwo|");
  expect(visible).toContain("R&amp;D\nA © 🌱 &lt;br&gt; &amp;lt;|");
  expect(visible).toContain("Literal &lt;br&gt; &amp;amp; and &lt;kbd&gt;Tab&lt;/kbd&gt; and &amp;lt; &amp;unknown; &amp;amp &amp;#1; &amp;#xFFFF;");
  expect(visible).toContain("&amp;gt;");
});

it("builds editable Word structure and publishes it only inside the task root", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-document-"));
  const outside = await mkdtemp(join(tmpdir(), "joko-document-outside-"));
  try {
    const bytes = await markdownToDocxBuffer([
      "# Main heading",
      "",
      "Body with **bold**, *italic*, and [a link](https://example.test/).",
      "",
      "1. First",
      "2. Second",
      "",
      "| Item | Amount |",
      "| --- | ---: |",
      "| One | 42 |",
      "",
      "> A quoted line",
      "",
      "```ts",
      "const answer = 42;",
      "```",
      "",
      "<!-- pagebreak -->"
    ].join("\n"), { title: "Report", subtitle: "Editable example", theme: "navy" });
    const first = await publishDocumentOutput({ root, outPath: "documents/report.docx", bytes, overwrite: false });
    expect(first.relativePath).toBe(join("documents", "report.docx"));
    expect(first.bytes).toBe(bytes.length);
    expect(first.existingTarget).toBe(false);
    const archive = await JSZip.loadAsync(await readFile(first.path));
    const document = await archive.file("word/document.xml")!.async("string");
    const styles = await archive.file("word/styles.xml")!.async("string");
    const relationships = await archive.file("word/_rels/document.xml.rels")!.async("string");
    expect(document).toContain("Main heading");
    expect(document).toContain("const answer = 42;");
    expect(document).toContain("<w:tbl>");
    expect(document).toContain("<w:br w:type=\"page\"");
    expect(styles).toContain("Heading1");
    expect(relationships).toContain("https://example.test/");
    await expect(publishDocumentOutput({ root, outPath: "documents/report.docx", bytes, overwrite: false }))
      .rejects.toMatchObject({ code: "FILE_EXISTS" });
    const replacement = await markdownToDocxBuffer("Replacement body");
    const replaced = await publishDocumentOutput({ root, outPath: "documents/report.docx", bytes: replacement, overwrite: true });
    expect(replaced).toMatchObject({ existingTarget: true, sha256: createHash("sha256").update(replacement).digest("hex") });
    expect(await readFile(first.path)).toEqual(replacement);
    expect(await publishDocumentOutput({ root, outPath: "documents/report.docx", bytes: replacement, overwrite: true }))
      .toEqual(replaced);
    await expect(publishDocumentOutput({ root, outPath: "../escape.docx", bytes, overwrite: false }))
      .rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
    await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    await expect(publishDocumentOutput({ root, outPath: "linked/escape.docx", bytes, overwrite: false }))
      .rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
    await expect(readFile(join(outside, "escape.docx"))).rejects.toMatchObject({ code: "ENOENT" });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(publishDocumentOutput({ root, outPath: "documents/cancelled.docx", bytes, overwrite: false, signal: cancelled.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    await expect(readFile(join(root, "documents", "cancelled.docx"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

it("publishes only to the exact approved directory and verifies its identity before touching the output", async () => {
  const temp = await mkdtemp(join(tmpdir(), "joko-document-approved-"));
  try {
    const base = await realpath(temp);
    const root = join(base, "workspace");
    const outside = join(base, "outside");
    await Promise.all([mkdir(root), mkdir(outside)]);
    const inputPath = join(outside, "table.csv");
    await writeFile(inputPath, "one,two\n");
    const authorizeRead: DocumentPathAuthorizer = async request => {
      expect(request).toMatchObject({ path: inputPath, operation: "read" });
      return () => {};
    };
    expect(await readDocumentInput({ root, inPath: inputPath, maxBytes: 128, authorizePath: authorizeRead }))
      .toEqual(Buffer.from("one,two\n"));
    const bytes = await markdownToDocxBuffer("# Approved");
    const nested = join(outside, "new", "report.docx");
    await expect(publishDocumentOutput({ root, outPath: nested, bytes, overwrite: true, authorizePath: async request => {
      expect(request).toMatchObject({ path: nested, operation: "write", overwrite: true });
      return () => {};
    } })).resolves.toMatchObject({ path: nested, existingTarget: false });
    expect(await readFile(nested)).toEqual(bytes);

    const retired = join(base, "retired");
    const output = join(outside, "report.docx");
    const oldContent = Buffer.from("original output");
    await writeFile(output, oldContent);
    await expect(publishDocumentOutput({ root, outPath: output, bytes, overwrite: true, authorizePath: async request => {
      expect(request).toMatchObject({ path: output, operation: "write", overwrite: true });
      await rename(outside, retired);
      await mkdir(outside);
      await writeFile(output, "replacement directory output");
      return () => {};
    } })).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
    expect(await readFile(join(retired, "report.docx"))).toEqual(oldContent);
    expect(await readFile(output, "utf8")).toBe("replacement directory output");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("preserves the workspace document when its owner is retired after staging", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-document-retired-"));
  try {
    const path = join(root, "report.docx");
    const previous = Buffer.from("original document");
    await writeFile(path, previous);
    await expect(publishDocumentOutput({
      root, outPath: "report.docx", bytes: Buffer.from("new document"), overwrite: true,
      assertCurrent: () => {
        if (readdirSync(root).some(name => name.endsWith(".tmp"))) throw new Error("The document run ended.");
      }
    })).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
    expect(await readFile(path)).toEqual(previous);
    expect(readdirSync(root)).toEqual(["report.docx"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(["grows", "disappears"] as const)("bounds document readback when the published file %s", async change => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-document-readback-")));
  const output = join(root, "report.docx");
  const bytes = Buffer.from("published content");
  const larger = Buffer.alloc(1024 * 1024);
  const allocate = vi.spyOn(Buffer, "allocUnsafeSlow");
  const resolveFile = fs.realpath.bind(fs);
  let observed: Buffer | undefined;
  try {
    const publication = publishDocumentOutput({ root, outPath: "report.docx", bytes, overwrite: false,
      assertCurrent: () => {
        if (observed !== undefined || !existsSync(output)) return;
        vi.spyOn(fs, "realpath").mockImplementationOnce(async path => {
          const canonical = await resolveFile(path);
          observed = await readFile(canonical);
          if (change === "grows") await writeFile(canonical, larger);
          else await rm(canonical);
          return canonical;
        });
      } });
    await expect(publication).rejects.toBeInstanceOf(DocumentOutputError);
    await expect(publication).rejects.toMatchObject({ code: "OUTPUT_FAILED" });
    expect(observed).toEqual(bytes);
    expect(allocate).not.toHaveBeenCalledWith(larger.byteLength);
    if (change === "grows") expect((await fs.stat(output)).size).toBe(larger.byteLength);
    else expect(existsSync(output)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
