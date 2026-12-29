import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { nodeProjectHomeDirectorySuffix } from "@joko/contracts";
import { Code } from "@connectrpc/connect";
import { afterEach, expect, it } from "vitest";

import { expandServiceProjectHome, listProjectDirectories } from "./project-directory-browser.js";

const roots: string[] = [];
afterEach(async () => {
  const allowed = resolve(tmpdir()) + sep;
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(allowed)) throw new Error("Refusing cleanup outside the test temp directory.");
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps literal suffixes on POSIX and rejects rooted Windows suffixes on a Windows node", () => {
  for (const prefix of ["~/", "~\\"]) {
    expect(nodeProjectHomeDirectorySuffix(prefix + "\\name", false)).toBe("\\name");
    expect(nodeProjectHomeDirectorySuffix(prefix + "src\\name", false)).toBe("src\\name");
    expect(nodeProjectHomeDirectorySuffix(prefix + "\\name", true)).toBeUndefined();
    expect(nodeProjectHomeDirectorySuffix(prefix + "C:\\name", true)).toBeUndefined();
    for (const windows of [true, false]) {
      expect(nodeProjectHomeDirectorySuffix(prefix + "/other", windows)).toBeUndefined();
      expect(nodeProjectHomeDirectorySuffix(prefix + "bad\nname", windows)).toBeUndefined();
    }
  }
});

it("expands the service account's home shorthand using its native separators", async () => {
  const signal = new AbortController().signal;
  const home = await realpath(homedir());
  await expect(listProjectDirectories("~", signal)).resolves.toMatchObject({ path: home, parentPath: dirname(home) });
  await expect(listProjectDirectories("~/", signal)).resolves.toMatchObject({ path: home });
  expect(expandServiceProjectHome("~/projects/example")).toBe(join(homedir(), "projects", "example"));
  await expect(listProjectDirectories("~\\", signal)).resolves.toMatchObject({ path: home });
  expect(expandServiceProjectHome("~\\projects\\example")).toBe(join(homedir(), "projects\\example"));
  if (process.platform !== "win32") {
    expect(expandServiceProjectHome("~\\\\project")).toBe(join(homedir(), "\\project"));
    expect(expandServiceProjectHome("~/foo\\bar")).toBe(join(homedir(), "foo\\bar"));
  }
  for (const invalid of ["~someone", "~//outside", "~\\/outside", "~\\bad\0path"]) {
    await expect(listProjectDirectories(invalid, signal)).rejects.toMatchObject({ code: Code.InvalidArgument });
  }
});

it("returns bounded service-native directory paths, parent and empty states without files", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-project-browser-"));
  roots.push(root);
  await mkdir(join(root, "beta"));
  await mkdir(join(root, "alpha"));
  await writeFile(join(root, "notes.txt"), "not a directory");
  const signal = new AbortController().signal;
  const canonicalRoot = await realpath(root);

  expect(await listProjectDirectories(root, signal)).toEqual({
    path: canonicalRoot, parentPath: dirname(canonicalRoot), truncated: false,
    directories: [
      { name: "alpha", path: join(canonicalRoot, "alpha") },
      { name: "beta", path: join(canonicalRoot, "beta") }
    ]
  });
  expect((await listProjectDirectories(join(root, "alpha"), signal)).directories).toEqual([]);
  await expect(listProjectDirectories("relative/path", signal)).rejects.toMatchObject({ code: Code.InvalidArgument });
  await expect(listProjectDirectories(join(root, "notes.txt"), signal)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  await expect(listProjectDirectories(join(root, "missing"), signal)).rejects.toMatchObject({ code: Code.NotFound });
  const aborted = new AbortController();
  aborted.abort();
  await expect(listProjectDirectories(root, aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
});

it.skipIf(process.platform === "win32")("selects padded and literal-backslash project roots without switching siblings", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-project-browser-"));
  roots.push(root);
  const parent = await realpath(root), signal = new AbortController().signal;
  for (const name of ["repo", "repo ", "\\repo ", " "]) {
    const path = join(parent, name);
    await mkdir(path);
    await mkdir(join(path, name + "-child"));
    expect(await listProjectDirectories(path, signal)).toMatchObject({
      path, parentPath: parent, directories: [{ name: name + "-child", path: join(path, name + "-child") }]
    });
  }
});

it("marks large service directories as incomplete without loading an unbounded listing", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-project-browser-"));
  roots.push(root);
  await Promise.all(Array.from({ length: 205 }, (_, index) => mkdir(join(root, `dir-${index.toString().padStart(3, "0")}`))));
  const listing = await listProjectDirectories(root, new AbortController().signal);
  expect(listing.directories).toHaveLength(200);
  expect(listing.truncated).toBe(true);
});
