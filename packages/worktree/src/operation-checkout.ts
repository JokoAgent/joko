import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import { inspectGitLink } from "./git-link.js";
import { runGit } from "./git.js";
import { operationPinCommit, operationPinPresent, readGitStateFile, writeOperationPin } from "./operation-pins.js";
import type { WorktreeOperationControl } from "./operation.js";
import { samePath, type ManagedWorktreeEntry, type OperationCheckoutArchive } from "./state.js";

const operationDirectories = new Set(["rebase-merge", "rebase-apply", "sequencer"]);
const operationNames = new Set([
  "MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START",
  ...operationDirectories
]);

const changed = () => new WorktreeServiceError("SESSION_CONFLICT", "The interrupted Git operation no longer matches its managed checkout.");

async function gitDirectory(path: string, control: WorktreeOperationControl): Promise<string> {
  return resolve((await runGit(["rev-parse", "--absolute-git-dir"], path, control)).stdout.trimEnd());
}

/** Git status can be clean during a merge, an edit stop or a sequencer pause. */
export async function hasGitOperation(path: string, control: WorktreeOperationControl): Promise<boolean> {
  control.check();
  const gitfile = join(path, ".git");
  const info = await inspectGitLink(path);
  if (info === false) throw changed();
  let admin: string;
  if (info?.isDirectory()) admin = gitfile;
  else if (info?.isFile()) {
    const pointer = await readGitPath(gitfile);
    if (!pointer.startsWith("gitdir: ")) throw changed();
    admin = resolve(path, pointer.slice(8));
  } else admin = await gitDirectory(path, control);
  const names = await readdir(admin);
  return names.some(name => operationNames.has(name));
}

/** An index populated with read-tree can have conflict stages without an operation marker. */
export async function needsOperationCheckout(path: string, control: WorktreeOperationControl): Promise<boolean> {
  if (await hasGitOperation(path, control)) return true;
  return (await runGit(["diff-files", "--quiet", "--diff-filter=U", "--"], path, control, { expectedExitCodes: [0, 1] })).exitCode === 1;
}

export async function directoryIdentity(path: string): Promise<string | undefined> {
  const info = await lstat(path, { bigint: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (!info.isDirectory() || info.isSymbolicLink() || !info.ino || !samePath(path, await realpath(path))) throw changed();
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function readGitPath(path: string): Promise<string> {
  const value = (await readGitStateFile(path, 32_768)).toString("utf8").replace(/\r?\n$/u, "");
  if (!value || /[\0\r\n\uFFFD]/u.test(value)) throw changed();
  return value;
}

/** Git records the original branch when rebase or bisect detaches the checkout. */
async function operationStartedOnBranch(admin: string, branch: string): Promise<boolean> {
  const states = [
    ["rebase-merge/head-name", `refs/heads/${branch}`],
    ["rebase-apply/head-name", `refs/heads/${branch}`],
    ["BISECT_START", branch]
  ] as const;
  for (const [file, expected] of states) {
    try {
      if (await readGitPath(join(admin, file)) === expected) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

function archivePath(entry: ManagedWorktreeEntry): string {
  return join(dirname(entry.path), `operation-${entry.id}`);
}

export async function checkoutRegistration(repositoryRoot: string, path: string, control: WorktreeOperationControl) {
  const gitfile = await readGitPath(join(path, ".git"));
  if (!gitfile.startsWith("gitdir: ")) throw changed();
  const admin = resolve(path, gitfile.slice(8));
  return verifyRegistrationDirectory(repositoryRoot, admin, control);
}

export async function worktreeAdminRoot(repositoryRoot: string, control: WorktreeOperationControl) {
  const [common, root] = (await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
    repositoryRoot, control)).stdout.trimEnd().split(/\r?\n/u);
  if (!common || !root || !samePath(root, repositoryRoot)) throw changed();
  return join(common, "worktrees");
}

export async function verifyRegistrationDirectory(repositoryRoot: string, admin: string, control: WorktreeOperationControl) {
  const parent = await worktreeAdminRoot(repositoryRoot, control);
  if (!samePath(dirname(admin), parent)) throw changed();
  const common = dirname(parent);
  const gitDirectoryId = await directoryIdentity(admin);
  if (!gitDirectoryId || !samePath(resolve(admin, await readGitPath(join(admin, "commondir"))), common)) throw changed();
  const registered = resolve(admin, await readGitPath(join(admin, "gitdir")));
  return { admin, gitDirectoryId, registered };
}

/** A matching branch or commit alone cannot identify a linked checkout. */
export async function assertCheckoutRegistration(entry: Pick<ManagedWorktreeEntry, "path" | "repositoryRoot">,
  control: WorktreeOperationControl): Promise<void> {
  try {
    const { registered } = await checkoutRegistration(entry.repositoryRoot, entry.path, control);
    if (!samePath(registered, join(entry.path, ".git"))) throw changed();
  } catch (error) {
    control.check();
    if (error instanceof WorktreeServiceError && error.code !== "SESSION_CONFLICT") throw error;
    throw new WorktreeServiceError("SESSION_CONFLICT", "The checkout no longer matches the project's Git worktree registration.");
  }
}

/** The native checkout retains its live index, operation files, rewritten refs and raw worktree bytes. */
async function inspectOperationCheckout(entry: ManagedWorktreeEntry, path: string, control: WorktreeOperationControl) {
  const directoryId = await directoryIdentity(path);
  if (!directoryId) throw changed();
  const { admin, gitDirectoryId, registered } = await checkoutRegistration(entry.repositoryRoot, path, control);
  if (!samePath(admin, await gitDirectory(path, control))) throw changed();
  const branch = await runGit(["symbolic-ref", "--quiet", "HEAD"], path, control, { expectedExitCodes: [0, 1] });
  const detached = branch.exitCode === 1;
  if (detached ? !await operationStartedOnBranch(admin, entry.branch) : branch.stdout.trimEnd() !== `refs/heads/${entry.branch}`) throw changed();
  const [headSha, branchHeadSha] = (await runGit(["rev-parse", "HEAD^{commit}", `refs/heads/${entry.branch}^{commit}`], path, control)).stdout.trim().split(/\r?\n/u);
  if (!headSha || !branchHeadSha || ![headSha, branchHeadSha].every(id => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(id))) throw changed();
  const snapshot = { kind: "operation" as const, directoryId, gitDirectoryId, headSha, branchHeadSha, detached };
  return { snapshot, registered, admin };
}

export async function isManagedDetachedOperation(entry: ManagedWorktreeEntry, control: WorktreeOperationControl): Promise<boolean> {
  if (!await operationStartedOnBranch(await gitDirectory(entry.path, control), entry.branch)) return false;
  const { snapshot, registered } = await inspectOperationCheckout(entry, entry.path, control);
  return snapshot.detached && samePath(registered, join(entry.path, ".git"));
}

async function assertOperationUnlocked(admin: string, control: WorktreeOperationControl): Promise<void> {
  const directories = [admin];
  for (const directory of directories) {
    control.check();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.endsWith(".lock")) {
        throw new WorktreeServiceError("SESSION_CONFLICT", "The interrupted Git operation has an active lock.");
      }
      if (entry.isDirectory() && (directory !== admin || operationDirectories.has(entry.name))) {
        directories.push(join(directory, entry.name));
      }
    }
  }
}

export async function prepareOperationArchive(entry: ManagedWorktreeEntry, control: WorktreeOperationControl): Promise<OperationCheckoutArchive> {
  if (await directoryIdentity(archivePath(entry))) throw changed();
  const { snapshot, registered, admin } = await inspectOperationCheckout(entry, entry.path, control);
  if (!samePath(registered, join(entry.path, ".git"))) throw changed();
  await assertOperationUnlocked(admin, control);
  const pinSha = await operationPinCommit(entry.path, admin, [snapshot.headSha, snapshot.branchHeadSha], control);
  if (await operationPinPresent(entry.path, entry.id, pinSha, control)) throw changed();
  return { ...snapshot, pinSha };
}

async function locateOperationArchive(entry: ManagedWorktreeEntry, expected: OperationCheckoutArchive, control: WorktreeOperationControl) {
  const saved = archivePath(entry);
  const [activeId, savedId] = await Promise.all([directoryIdentity(entry.path), directoryIdentity(saved)]);
  if ((activeId === undefined) === (savedId === undefined) || (activeId ?? savedId) !== expected.directoryId) throw changed();
  const physical = activeId ? entry.path : saved;
  const { snapshot, registered, admin } = await inspectOperationCheckout(entry, physical, control);
  if (snapshot.directoryId !== expected.directoryId || snapshot.gitDirectoryId !== expected.gitDirectoryId
    || snapshot.headSha !== expected.headSha || snapshot.branchHeadSha !== expected.branchHeadSha
    || snapshot.detached !== expected.detached || ![entry.path, saved].some(path => samePath(registered, join(path, ".git")))) throw changed();
  return { physical, registered, admin };
}

export async function isOperationCheckoutArchived(entry: ManagedWorktreeEntry, expected: OperationCheckoutArchive, control: WorktreeOperationControl) {
  const { physical, registered } = await locateOperationArchive(entry, expected, control);
  return samePath(physical, archivePath(entry)) && samePath(registered, join(physical, ".git"))
    && await operationPinPresent(physical, entry.id, expected.pinSha, control);
}

/** Either side can be observed after a restart. Only the original directory and Git admin pair can finish the move. */
export async function moveOperationCheckout(entry: ManagedWorktreeEntry, expected: OperationCheckoutArchive,
  archived: boolean, control: WorktreeOperationControl, assertCurrent: () => Promise<void>): Promise<"ready" | "kept"> {
  const destination = archived ? archivePath(entry) : entry.path;
  await assertCurrent();
  let { physical, registered, admin } = await locateOperationArchive(entry, expected, control);
  const pinned = await operationPinPresent(physical, entry.id, expected.pinSha, control);
  if (!samePath(physical, entry.path) && !pinned) throw changed();
  if (!samePath(registered, join(physical, ".git"))) {
    // Git moved the directory but did not finish updating its gitdir backlink.
    await assertOperationUnlocked(admin, control);
    await runGit(["--git-dir", admin, "--work-tree", physical, "worktree", "repair", physical], physical, control);
    await assertCurrent();
    ({ physical, registered, admin } = await locateOperationArchive(entry, expected, control));
    if (!samePath(registered, join(physical, ".git"))) throw changed();
  }
  if (!samePath(physical, destination)) {
    if (archived && await lstat(join(physical, ".worktree-keep")).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    })) {
      if (pinned) await writeOperationPin(physical, entry.id, expected.pinSha, false, control);
      return "kept";
    }
    await assertOperationUnlocked(admin, control);
    if (archived) {
      if (await operationPinCommit(physical, admin, [expected.headSha, expected.branchHeadSha], control) !== expected.pinSha) throw changed();
      if (!pinned) await writeOperationPin(physical, entry.id, expected.pinSha, true, control);
    }
    if (await directoryIdentity(destination)) throw changed();
    await runGit(["worktree", "move", "--", physical, destination], entry.repositoryRoot, control);
    const moved = await locateOperationArchive(entry, expected, control);
    if (!samePath(moved.physical, destination) || !samePath(moved.registered, join(destination, ".git"))) throw changed();
  }
  if (archived && !await operationPinPresent(destination, entry.id, expected.pinSha, control)) throw changed();
  if (!archived && pinned) await writeOperationPin(destination, entry.id, expected.pinSha, false, control);
  return "ready";
}
