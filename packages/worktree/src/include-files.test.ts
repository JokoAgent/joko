import { execFile } from "node:child_process";
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { copyWorktreeIncludeFiles, readWorktreeIncludeMatcher } from "./include-files.js";
import * as git from "./git.js";
import { WorktreeOperationControl } from "./operation.js";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture({ gitRepositories = true, filesystemRoot = tmpdir() } = {}) {
  const root = await mkdtemp(join(filesystemRoot, "joko-includes-")); roots.push(root);
  const source = join(root, "source"), destination = join(root, "destination"), outside = join(root, "outside");
  for (const path of [source, destination, outside]) await mkdir(path);
  if (gitRepositories) {
    for (const path of [source, destination]) {
      await exec("git", ["init", "--initial-branch=main"], { cwd: path, windowsHide: true });
      await exec("git", ["-c", "user.name=Joko Test", "-c", "user.email=test@invalid.example", "commit", "--allow-empty", "-m", "initial"], { cwd: path, windowsHide: true });
    }
  }
  return { source, destination, outside, control: new WorktreeOperationControl(undefined, 30_000) };
}

describe("local worktree include boundaries", () => {
  it("keeps root anchors, directory-only rules, ordered negation and independent rule files", async () => {
    const { source } = await fixture({ gitRepositories: false });
    await writeFile(join(source, ".worktreeinclude"), "/.env\ncache/\n!cache/private/**\nconfig/**\n!extra.json\nsecret**.json\n");
    await writeFile(join(source, ".jokoworktreeinclude"), "extra.json\noutput/**\n.GIT/**\n");
    const matches = (await readWorktreeIncludeMatcher(source))!;
    expect([".env", "cache/item.bin", "sub/cache/item.bin", "config/deep/config.json", "extra.json", "output", "output/item", "secrets.json"].filter(matches))
      .toHaveLength(8);
    for (const key of ["sub/.env", "cache", "cache/private/secret", "config", "sub/config/item", "secret/path.json", "../.env", ".git/config", ".GIT/config"]) expect(matches(key), key).toBe(false);
  });

  it("skips the Git file inventory when the project has no effective include rules", async () => {
    const { source, destination, control } = await fixture({ gitRepositories: false });
    const commands = vi.spyOn(git, "runGit").mockRejectedValue(new Error("No Git inventory should start without include rules."));
    try {
      await copyWorktreeIncludeFiles(source, destination, control);
      await writeFile(join(source, ".worktreeinclude"), "  # only a comment\n\n");
      await writeFile(join(source, ".jokoworktreeinclude"), "  \n");
      await copyWorktreeIncludeFiles(source, destination, control);
      expect(commands).not.toHaveBeenCalled();
    } finally { commands.mockRestore(); }
  });

  it.skipIf(process.platform === "win32")("keeps ordinary includes when another selected link has no current target", async () => {
    const { source, destination, control } = await fixture();
    await writeFile(join(source, ".worktreeinclude"), "temporary-link\nnotes.txt\n");
    await symlink("future-output.txt", join(source, "temporary-link"));
    await writeFile(join(source, "notes.txt"), "included");
    await copyWorktreeIncludeFiles(source, destination, control);
    await expect(readFile(join(destination, "notes.txt"), "utf8")).resolves.toBe("included");
    await expect(lstat(join(destination, "temporary-link"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("copies ordinary and ignored matches while excluding the top-level dependency directory from the Git listing", async () => {
    const { source, destination, control } = await fixture();
    await writeFile(join(source, ".gitignore"), "node_modules/\nlocal.txt\nignored.log\n");
    await writeFile(join(source, ".worktreeinclude"), "*.txt\n");
    for (const dir of ["node_modules", "nested/node_modules"]) await mkdir(join(source, dir), { recursive: true });
    const selected = ["local.txt", "notes.txt", "nested/node_modules/module.txt"];
    for (const key of [...selected, "node_modules/module.txt", "ordinary.log", "ignored.log"]) await writeFile(join(source, key), key);
    const listed: string[] = [];
    const run = git.runGit;
    const commands = vi.spyOn(git, "runGit").mockImplementation(async (...args) => {
      const result = await run(...args);
      listed.push(...result.stdout.split("\0"));
      return result;
    });
    try {
      await copyWorktreeIncludeFiles(source, destination, control);
      for (const key of selected) expect(await readFile(join(destination, key), "utf8")).toBe(key);
      await expect(readFile(join(destination, "node_modules/module.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(listed).not.toContain("node_modules/module.txt");
      expect(listed).not.toContain("ordinary.log");
      expect(listed).not.toContain("ignored.log");
    } finally { commands.mockRestore(); }
  });

  it("copies a selected file across a large Git inventory and protects absent HEAD parents and children", async () => {
    const { source, destination, control } = await fixture();
    const name = "résumé-资料.txt";
    await writeFile(join(source, ".worktreeinclude"), "*.txt\n");
    await mkdir(join(source, "parent"));
    for (const path of [name, "parent/child.txt", "shadow.txt"]) await writeFile(join(source, path), path);

    const blob = (await git.runGit(["hash-object", "-w", "--stdin"], source, control, { input: "tracked" })).stdout.trim();
    await git.runGit(["hash-object", "-w", "--stdin"], destination, control, { input: "tracked" });
    const record = (path: string) => `100644 ${blob}\t${path}\0`;
    const inventory = Array.from({ length: 6000 }, (_, index) => `inventory/${"界".repeat(60)}-${index}`);
    await git.runGit(["update-index", "-z", "--index-info"], source, control, { input: inventory.map(record).join("") });
    await git.runGit(["update-index", "-z", "--index-info"], destination, control, { input: record("parent") + record("shadow.txt/child") });
    await exec("git", ["-c", "user.name=Joko Test", "-c", "user.email=test@invalid.example", "commit", "-m", "protected paths"], { cwd: destination, windowsHide: true });

    const seen = new Set<string>();
    const retained = await git.runGit(["ls-files", "-z"], source, control, { selectOutputPath: path => {
      seen.add(path);
      return path === inventory[0];
    } });
    expect(seen).toEqual(new Set(inventory));
    expect(retained.stdout).toBe(`${inventory[0]}\0`);
    await expect(git.runGit(["ls-files", "-z"], source, control, { selectOutputPath: () => true }))
      .rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
    await copyWorktreeIncludeFiles(source, destination, control);
    expect(await readFile(join(destination, name), "utf8")).toBe(name);
    for (const path of ["parent/child.txt", "shadow.txt"]) {
      await expect(readFile(join(destination, path))).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, 30_000);

  it("refuses destination symlink parents and leaves outside files untouched", async () => {
    const { source, destination, outside, control } = await fixture();
    await writeFile(join(source, ".worktreeinclude"), "config/**\n");
    await mkdir(join(source, "config"));
    await writeFile(join(source, "config", "local.txt"), "source config");
    await writeFile(join(outside, "local.txt"), "outside config");
    await symlink(outside, join(destination, "config"), process.platform === "win32" ? "junction" : "dir");
    await expect(copyWorktreeIncludeFiles(source, destination, control)).rejects.toMatchObject({ code: "PATH_UNSAFE" });
    expect(await readFile(join(outside, "local.txt"), "utf8")).toBe("outside config");
  });

  it("never replaces a file tracked only by the selected destination branch", async () => {
    const { source, destination, control } = await fixture();
    await writeFile(join(source, ".worktreeinclude"), "config.json\n");
    await writeFile(join(source, "config.json"), "source private config");
    await writeFile(join(destination, "config.json"), "selected branch config");
    await exec("git", ["add", "config.json"], { cwd: destination, windowsHide: true });
    await exec("git", ["-c", "user.name=Joko Test", "-c", "user.email=test@invalid.example", "commit", "-m", "branch config"], { cwd: destination, windowsHide: true });
    await copyWorktreeIncludeFiles(source, destination, control);
    expect(await readFile(join(destination, "config.json"), "utf8")).toBe("selected branch config");
  });

  it.skipIf(process.platform !== "linux")("follows Linux checkout casing for tracked parents and ordinary includes", async () => {
    const filesystemRoot = process.env.JOKO_WORKTREE_CASEFOLD_TEST_ROOT;
    const { source, destination, control } = await fixture({ filesystemRoot });
    await writeFile(join(source, ".worktreeinclude"), "settings/**\nnotes.txt\n");
    await mkdir(join(source, "settings"));
    await writeFile(join(source, "settings", "local.txt"), "local settings");
    await writeFile(join(source, "notes.txt"), "ordinary include");
    await writeFile(join(destination, "Settings"), "tracked settings");
    await git.runGit(["add", "Settings"], destination, control);
    await git.runGit(["-c", "user.name=Joko Test", "-c", "user.email=test@invalid.example", "commit", "-m", "tracked settings"], destination, control);

    const parentAliasExists = await lstat(join(destination, "settings")).then(() => true, error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    });
    if (filesystemRoot !== undefined) expect(parentAliasExists).toBe(true);
    await copyWorktreeIncludeFiles(source, destination, control);
    await expect(readFile(join(destination, "Settings"), "utf8")).resolves.toBe("tracked settings");
    await expect(readFile(join(destination, "notes.txt"), "utf8")).resolves.toBe("ordinary include");
    const localSettings = readFile(join(destination, "settings", "local.txt"), "utf8");
    if (parentAliasExists) await expect(localSettings).rejects.toMatchObject({ code: "ENOTDIR" });
    else await expect(localSettings).resolves.toBe("local settings");
  });
});
