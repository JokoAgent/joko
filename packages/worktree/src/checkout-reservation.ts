import { mkdir, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";
import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import { copyWorktreeIncludeFiles } from "./include-files.js";
import { assertCheckoutRegistration, directoryIdentity } from "./operation-checkout.js";
import { readGitStateFile } from "./operation-pins.js";
import type { WorktreeOperationControl } from "./operation.js";
import { assertReadOnlyGitReady, READ_ONLY_GIT_ENV } from "./read-only-git.js";
import { attachedWorktreeBranch, branchExists, isWorktreeCompletelyClean, worktreeHeadCommit } from "./repository.js";
import { applySparseProfile, assertSparseCheckout, requireSparseProfile } from "./sparse-profiles.js";
import { validateOrdinaryDirectory, type CheckoutReservation, type ManagedWorktreeEntry, type WorktreeStateStore } from "./state.js";

const conflict = () => new WorktreeServiceError("SESSION_CONFLICT", "The reserved checkout, branch or pinned commit changed.");
const marker = (entry: ManagedWorktreeEntry) => "gitdir: .joko-reserved-" + entry.id + "\n";
const reference = (entry: ManagedWorktreeEntry) => "refs/joko/reservations/" + entry.id;

async function slot(entry: ManagedWorktreeEntry, allowMissing = false) {
  const identity = await directoryIdentity(entry.path);
  if (!identity && allowMissing) return undefined;
  if (!identity || identity !== entry.reservation?.directory) throw conflict();
  return identity;
}

async function originalMarker(entry: ManagedWorktreeEntry) {
  await slot(entry);
  const items = await readdir(entry.path);
  if (!items.length) return false;
  if (items.length !== 1 || items[0] !== ".git") throw conflict();
  if ((await readGitStateFile(join(entry.path, ".git"), 128)).toString("utf8") !== marker(entry)) throw conflict();
  await slot(entry);
  return true;
}

async function pin(entry: ManagedWorktreeEntry, control: WorktreeOperationControl, action: "create" | "check" | "release") {
  const repo = entry.repositoryRoot;
  await validateOrdinaryDirectory(repo, "REPOSITORY_UNSAFE", "The original repository is unavailable.");
  await assertReadOnlyGitReady(repo, control);
  const git = (...args: string[]) => runGit(["--no-replace-objects", "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=" + devNull, "-c", "maintenance.auto=false", ...args], repo, control, { environment: READ_ONLY_GIT_ENV });
  const ref = reference(entry), commit = entry.source.commit;
  const list = async () => (await git("for-each-ref", "--format=%(refname) %(objectname) %(objecttype) %(symref)", ref)).stdout.trimEnd();
  if (action === "create") {
    if (await list() || (await git("cat-file", "-t", commit)).stdout.trim() !== "commit") throw conflict();
    await git("update-ref", "--no-deref", ref, commit, "0".repeat(commit.length));
  }
  const value = await list();
  if (action === "release" && !value) return;
  if (value !== ref + " " + commit + " commit") throw conflict();
  if (action === "release") await git("update-ref", "--no-deref", "-d", ref, commit);
  control.check();
}

export async function verifyReservation(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
  if (entry.reservation?.phase !== "ready") throw conflict();
  await pin(entry, control, "check");
  if (!await originalMarker(entry)) throw conflict();
  control.check();
}

/** The state file precedes each transition. A reserved directory is never a
 * checkout, a pool candidate or a writable fallback to the primary repository. */
export class CheckoutReservations {
  constructor(private readonly store: WorktreeStateStore, private readonly now: () => number) {}

  async #save(entry: ManagedWorktreeEntry, phase: CheckoutReservation["phase"], control: WorktreeOperationControl,
    directory = entry.reservation?.directory) {
    await this.store.set({ ...entry, status: "reserved", reservation: { phase, directory }, updatedAt: this.now() }, control);
    return this.store.get(entry.id)!;
  }

  async create(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
    const intent = await this.#save(entry, "creating", control);
    control.check();
    await mkdir(entry.path, { mode: 0o700 });
    const directory = await directoryIdentity(entry.path);
    if (!directory) throw conflict();
    let owned: ManagedWorktreeEntry;
    try {
      owned = await this.#save(intent, "creating", control, directory);
    } catch (error) {
      // Cancellation between mkdir and recording the directory must not
      // orphan a new slot or remove a replacement in the same location.
      if (await directoryIdentity(entry.path) === directory) await rmdir(entry.path);
      throw error;
    }
    await pin(owned, control, "create");
    await slot(owned);
    control.check();
    await writeFile(join(entry.path, ".git"), marker(owned), { flag: "wx", mode: 0o600 });
    if (!await originalMarker(owned)) throw conflict();
    return this.#save(owned, "ready", control);
  }

  async release(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
    const phase = entry.reservation?.phase;
    if (phase !== "ready" && phase !== "creating" && phase !== "releasing") throw conflict();
    if (phase === "ready") await verifyReservation(entry, control);
    const intent = phase === "ready" ? await this.#save(entry, "releasing", control) : entry;
    if (await slot(intent, true)) {
      if (await originalMarker(intent)) {
        control.check();
        await unlink(join(intent.path, ".git"));
      }
      await slot(intent);
      control.check();
      // Never recursively delete a slot that another process populated.
      await rmdir(intent.path);
    }
    await pin(intent, control, "release");
    await this.store.delete(intent.id, control);
  }

  async activate(entry: ManagedWorktreeEntry, control: WorktreeOperationControl, unconfirmed: (closed: Promise<void>) => void) {
    await verifyReservation(entry, control);
    const profile = entry.source.sparseProfile && await requireSparseProfile(entry.repositoryRoot, entry.source.sparseProfile, control);
    if (await branchExists(entry.repositoryRoot, entry.branch, control)) throw conflict();
    const intent = await this.#save(entry, "activating", control);
    if (!await originalMarker(intent)) throw conflict();
    control.check();
    await unlink(join(intent.path, ".git"));
    await slot(intent);
    if ((await readdir(intent.path)).length) throw conflict();
    await pin(intent, control, "check");
    await runGit(["--no-replace-objects", "-c", "core.longpaths=true", "worktree", "add",
      "--no-track", ...(profile ? ["--no-checkout"] : []), "-b", intent.branch, intent.path, intent.source.commit],
    intent.repositoryRoot, control, { onUnconfirmedExit: unconfirmed });
    await this.#originalCheckout(intent, control);
    if (profile) await applySparseProfile(intent.path, profile, control, unconfirmed);
    return this.#finish(intent, control);
  }

  async recover(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
    if (entry.reservation?.phase === "activating") {
      await pin(entry, control, "check");
      await slot(entry);
      const names = await readdir(entry.path);
      if (!names.length || names.length === 1 && names[0] === ".git"
        && (await readGitStateFile(join(entry.path, ".git"), 32_768)).toString("utf8") === marker(entry)) {
        if (await branchExists(entry.repositoryRoot, entry.branch, control)) throw conflict();
        if (!names.length) {
          control.check();
          await writeFile(join(entry.path, ".git"), marker(entry), { flag: "wx", mode: 0o600 });
        }
        if (!await originalMarker(entry)) throw conflict();
        return this.#save(entry, "ready", control);
      }
      return this.#finish(entry, control);
    }
    if (entry.reservation?.phase === "prepared") return this.#publish(entry, control);
    await verifyReservation(entry, control);
    return entry;
  }

  async #originalCheckout(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
    await slot(entry);
    await assertCheckoutRegistration(entry, control);
    if (await attachedWorktreeBranch(entry.path, control) !== entry.branch
      || await worktreeHeadCommit(entry.path, control) !== entry.source.commit) throw conflict();
  }

  async #finish(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
    await pin(entry, control, "check");
    await this.#originalCheckout(entry, control);
    if (entry.source.sparseProfile) await assertSparseCheckout(entry.path, entry.source.sparseProfile, control);
    if (!await isWorktreeCompletelyClean(entry.path, control, entry.source.sparseProfile)) throw conflict();
    const prepared = await this.#save(entry, "prepared", control);
    return this.#publish(prepared, control);
  }

  async #publish(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
    await this.#originalCheckout(entry, control);
    if (entry.source.sparseProfile) {
      await requireSparseProfile(entry.repositoryRoot, entry.source.sparseProfile, control);
      await assertSparseCheckout(entry.path, entry.source.sparseProfile, control);
    }
    await copyWorktreeIncludeFiles(entry.repositoryRoot, entry.path, control);
    await this.#originalCheckout(entry, control);
    await pin(entry, control, "release");
    const { reservation: _reservation, ...ready } = entry;
    await this.store.set({ ...ready, status: "active", updatedAt: this.now() }, control);
    return this.store.get(entry.id)!;
  }
}
