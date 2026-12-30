import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The link only exists after a large document, a sibling script and its JSON request all succeed. */
export async function provisionWorkspaceGuide(workspace: string) {
  const directory = join(workspace, "html-guide");
  const assets = join(directory, "assets");
  await mkdir(directory);
  await mkdir(assets);
  const start = '<meta name="viewport" content="width=device-width"><!--' + "x".repeat(2_100_000) + "-->";
  const entry = join(directory, "large.html"), chapter = join(assets, "large.htm");
  const page = (title: string) => Buffer.from(start + '<h1 id="chapter">' + title + '</h1>');
  const files = new Map([
    [entry, Buffer.from(start + '<a style="display:block;padding:20px;font-size:24px"></a><script src="assets/guide.js"></script>')],
    [join(assets, "guide.js"), Buffer.from(`fetch("assets/guide.json").then(response => response.json()).then(data => {
    const link = document.querySelector("a"); link.href = data.href; link.textContent = data.label;
  });`)],
    [join(assets, "guide.json"), Buffer.from(JSON.stringify({ href: "./assets/large.htm#chapter", label: "Open the guide" }))],
    [chapter, page("Large workspace chapter")]
  ]);
  for (const [file, bytes] of files) await writeFile(file, bytes);
  const verify = async () => {
    for (const [file, expected] of files) {
      if (!(await readFile(file)).equals(expected)) throw new Error("The original workspace guide changed.");
    }
    const describe = (file: string) => {
      const bytes = files.get(file)!;
      return { digest: createHash("sha256").update(bytes).digest("hex"), count: String(bytes.length) };
    };
    const original = describe(entry), linked = describe(chapter);
    return { digest: original.digest, entryBytes: original.count, chapter: linked.digest, chapterBytes: linked.count };
  };
  return {
    verify,
    async revise() {
      await verify();
      const revised = page("Refreshed large workspace chapter");
      await writeFile(chapter, revised);
      files.set(chapter, revised);
      return verify();
    }
  };
}
