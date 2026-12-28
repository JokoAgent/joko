import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import { checkoutRegistration, verifyRegistrationDirectory, worktreeAdminRoot } from "./operation-checkout.js";
import type { WorktreeOperationControl } from "./operation.js";
import { captureWorktreeRemovalEvidence, removeCoveredWorktreeFiles, sameRemovalInventory, type WorktreeRemovalEvidence } from "./removal-evidence.js";
import { samePath, type ManagedWorktreeEntry } from "./state.js";

const conflict = () => new WorktreeServiceError("SESSION_CONFLICT", "The interrupted removal no longer matches the original Git registration.");

export async function captureRegisteredRemoval(
  entry: ManagedWorktreeEntry, checkout: WorktreeRemovalEvidence, control: WorktreeOperationControl
) {
  const { admin, registered } = await checkoutRegistration(entry.repositoryRoot, entry.path, control);
  if (!samePath(registered, join(entry.path, ".git"))) throw conflict();
  const files = await captureWorktreeRemovalEvidence(admin, control);
  // A Git lock may be lifted by its owner before a manual retry. A lock
  // still present at retry time will fail both the listing and the inventory.
  if (!files) return checkout;
  return { ...checkout, registration: { name: basename(admin),
    files: { root: files.root, members: files.members.filter(([name]) => name !== "locked") } } };
}

async function absent(path: string) {
  try { await lstat(path); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}

async function listing(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
  const { stdout } = await runGit(["worktree", "list", "--porcelain", "-z"], entry.repositoryRoot, control);
  return stdout.split("\0\0").map(record => record.split("\0")).filter(([first]) =>
    first?.startsWith("worktree ") && samePath(first.slice(9), entry.path));
}

/** Git can lose the checkout's .git file before retiring the registration.
 * Never prune the repository or remove an unrelated disconnected checkout. */
export async function finishRegisteredRemoval(
  entry: ManagedWorktreeEntry, evidence: WorktreeRemovalEvidence, control: WorktreeOperationControl,
  manual: boolean, assertCanRecycle: () => Promise<void>
) {
  if (!(await listing(entry, control)).length) return false;
  const { registration } = evidence;
  const head = entry.archiveSnapshot?.branchHeadSha;
  if (!registration || !manual || !head || !entry.recycle) throw conflict();
  const admin = join(await worktreeAdminRoot(entry.repositoryRoot, control), registration.name);
  const check = async () => {
    const matches = await listing(entry, control);
    if (matches.length !== 1 || !matches[0]!.includes("branch refs/heads/" + entry.branch)
      || !matches[0]!.includes("HEAD " + head) || matches[0]!.some(line => /^(?:locked|detached|bare)\b/u.test(line))) throw conflict();
    const { registered } = await verifyRegistrationDirectory(entry.repositoryRoot, admin, control);
    if (!samePath(registered, join(entry.path, ".git"))
      || !sameRemovalInventory(await captureWorktreeRemovalEvidence(admin, control), registration.files)) throw conflict();
    await assertCanRecycle();
    control.check();
    if (!await absent(join(admin, "locked")) || !await absent(join(admin, "index.lock"))) throw conflict();
  };
  if (!await absent(entry.path)) {
    await removeCoveredWorktreeFiles(entry.path, evidence, control, async () => {
      await check();
      if (!await absent(join(entry.path, ".git"))) throw conflict();
    });
  }
  await check();
  if (!await absent(entry.path)) throw conflict();
  await runGit(["worktree", "remove", entry.path], entry.repositoryRoot, control);
  if ((await listing(entry, control)).length || !await absent(entry.path)) throw conflict();
  return true;
}
