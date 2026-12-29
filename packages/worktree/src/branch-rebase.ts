import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { GitCommandError, runGit } from "./git.js";
import type { WorktreeOperationControl } from "./operation.js";
import {
  READ_ONLY_GIT_ENV,
  ReadOnlyGitUnavailableError,
  assertMergeTreeRunsNoProgram,
  isMissingObjectError,
  withTemporaryObjectStore
} from "./read-only-git.js";

const operationMarkers = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "BISECT_LOG"];
const environment = { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" };

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export async function inspectMergeTree(root: string, local: string, remote: string, control: WorktreeOperationControl,
  gitCommonDirectory?: string): Promise<string[] | undefined> {
  await assertMergeTreeRunsNoProgram(root, control);
  const merge = await withTemporaryObjectStore(root, control, objectDirectory => runGit(
    ["-c", "core.fsmonitor=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", local, remote],
    root, control, { environment: READ_ONLY_GIT_ENV, objectDirectory, timeoutCapMs: 5_000, expectedExitCodes: [1] }
  ), gitCommonDirectory);
  return merge.exitCode === 1
    ? [...new Set(merge.stdout.split("\0").slice(1).filter(Boolean))].slice(0, 6)
    : undefined;
}

export async function inspectDivergence(root: string, local: string, remote: string, checkout: string | undefined,
  dirtyFiles: number, control: WorktreeOperationControl, gitCommonDirectory?: string): Promise<{ canRebase: boolean; conflictFiles: string[] }> {
  const blocked = { canRebase: false, conflictFiles: [] };
  const git = (args: string[], cwd = root) => runGit(["-c", "core.fsmonitor=false", ...args], cwd, control, {
    environment: READ_ONLY_GIT_ENV,
    timeoutCapMs: 5_000
  });
  try {
    const conflictFiles = await inspectMergeTree(root, local, remote, control, gitCommonDirectory);
    if (conflictFiles) return { canRebase: false, conflictFiles };
    if (!checkout || dirtyFiles) return blocked;
    const directory = (await git(["rev-parse", "--absolute-git-dir"], checkout)).stdout.trimEnd();
    for (const marker of operationMarkers) if (await exists(join(directory, marker))) return blocked;
    const base = (await git(["merge-base", local, remote])).stdout.trim();
    if (!base || (await git(["rev-list", "--max-count=1", "--min-parents=2", base + ".." + local])).stdout.trim()) return blocked;
    const added = (await git(["diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", base, remote])).stdout.split("\0").filter(Boolean);
    if (added.length > 200) return blocked;
    const existing: string[] = [];
    for (const path of added) {
      // A file or symlink in a parent component could be replaced when a directory is checked out.
      const parts = path.split("/");
      let prefix = "";
      for (const part of parts.slice(0, -1)) {
        prefix = prefix ? prefix + "/" + part : part;
        try { if (!(await lstat(join(checkout, prefix))).isDirectory()) return blocked; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; }
      }
      try {
        if ((await lstat(join(checkout, path))).isDirectory()) return blocked;
        existing.push(path);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    if (existing.length) {
      const ignored = await runGit(["-c", "core.fsmonitor=false", "check-ignore", "--no-index", "--stdin", "-z"], checkout, control,
        { environment: READ_ONLY_GIT_ENV, input: existing.join("\0") + "\0", expectedExitCodes: [1], timeoutCapMs: 5_000 });
      if (ignored.exitCode === 0) return blocked;
    }
    return { canRebase: true, conflictFiles: [] };
  } catch (error) {
    control.check();
    // Includes Git versions without merge-tree, unsafe custom merge/filter drivers, and an unobservable checkout.
    if (error instanceof ReadOnlyGitUnavailableError || isMissingObjectError(error)
      || error instanceof GitCommandError || typeof (error as NodeJS.ErrnoException).code === "string") return blocked;
    throw error;
  }
}

export async function rebaseCheckout(checkout: string, localRef: string, local: string, remote: string,
  control: WorktreeOperationControl, assertCurrent: () => void): Promise<boolean> {
  const directory = (await runGit(["rev-parse", "--absolute-git-dir"], checkout, control)).stdout.trimEnd();
  assertCurrent(); control.check();
  try {
    await runGit(["-c", "rerere.enabled=false", "rebase", "--merge", "--no-autostash", "--no-update-refs", "--no-rebase-merges",
      "--no-autosquash", "--no-fork-point", remote], checkout, control, { environment, timeoutCapMs: 6 * 60_000 });
    return true;
  } catch (error) {
    if (!(error instanceof GitCommandError)) throw error;
    // The final trees may merge cleanly even when replaying an intermediate commit conflicts.
    // Abort only a rebase whose operation files still identify our exact checkout and commits.
    const rebaseDir = join(directory, "rebase-merge");
    const read = async (name: string) => (await readFile(join(rebaseDir, name), "utf8")).trimEnd();
    if (!await exists(rebaseDir) || await read("head-name") !== localRef || await read("orig-head") !== local || await read("onto") !== remote) throw error;
    assertCurrent(); control.check();
    await runGit(["rebase", "--abort"], checkout, control, { environment });
    return false;
  }
}
