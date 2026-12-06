import { mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { canonicalTaskCopyRoot, captureTaskCopyWorkspace, restoreTaskCopyWorkspace } from "./task-copy-workspace.js";
import { mkdtemp } from "./test-paths.js";

it("copies an approved workspace while leaving its separately managed checkout out of the archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-copy-workspace-"));
  const parent = join(root, "projects");
  const workspace = join(parent, "project");
  const checkout = join(workspace, "separate-checkout");
  const alias = join(root, "projects-shortcut");
  const capture = join(root, "capture"), unpack = join(root, "unpack"), destination = join(root, "destination");
  const scope = { maximumBytes: 1024 * 1024, signal: new AbortController().signal, assertCurrent() {} };
  try {
    await mkdir(checkout, { recursive: true });
    await Promise.all([mkdir(capture), mkdir(unpack), mkdir(destination)]);
    await symlink(parent, alias, process.platform === "win32" ? "junction" : "dir");
    await writeFile(join(workspace, "notes.txt"), "Ordinary workspace notes.\n");
    await writeFile(join(checkout, "draft.txt"), "Draft from a separate checkout.\n");

    const approvedRoot = await canonicalTaskCopyRoot(join(alias, "project"));
    expect(approvedRoot).toBe(await realpath(workspace));
    const snapshot = await captureTaskCopyWorkspace({ ...scope, root: approvedRoot, expectedRoot: approvedRoot,
      stage: capture, excludedRoots: [await realpath(checkout)] });
    await restoreTaskCopyWorkspace({ ...scope, archive: snapshot.archive, stage: unpack, destination });

    expect(await readdir(destination)).toEqual(["notes.txt"]);
    expect(await readFile(join(destination, "notes.txt"), "utf8")).toBe("Ordinary workspace notes.\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});
