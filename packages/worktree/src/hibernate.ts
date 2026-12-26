import { createHash } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import { assertTrackedCheckoutBytes } from "./include-files.js";
import { verifyLfsArchive } from "./lfs-recovery.js";
import { checkoutRegistration, needsOperationCheckout } from "./operation-checkout.js";
import { operationPinPresent, readGitStateFile, recoveryPinCommit, writeOperationPin } from "./operation-pins.js";
import type { WorktreeOperationControl } from "./operation.js";
import { attachedWorktreeBranch, hasUnsafeTrackedIndexFlags, worktreeHeadCommit } from "./repository.js";
import { requireSparseProfile } from "./sparse-profiles.js";
import { samePath, type HibernationHistory, type ManagedWorktreeEntry } from "./state.js";

const historyNames = ["logs/HEAD", "ORIG_HEAD", "FETCH_HEAD"] as const;
const unsupported = (message: string) => new WorktreeServiceError("SESSION_CONFLICT", message);
const changed = () => unsupported("The worktree or its private Git history changed during hibernation.");
const fileInfo = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  throw error;
});

function pinName(entry: ManagedWorktreeEntry) { return "hibernate-" + entry.id; }
export function hibernationHistory(entry: ManagedWorktreeEntry) {
  return entry.archiveSnapshot?.kind === "operation" ? undefined : entry.archiveSnapshot?.history;
}

async function readHistoryFile(path: string, maximumBytes: number): Promise<string | null> {
  const before = await fileInfo(path);
  if (!before) return null;
  if (!before.isFile() || before.nlink !== 1n || !before.ino) throw changed();
  const data = await readGitStateFile(path, maximumBytes);
  const after = await fileInfo(path);
  if (!after || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
    after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw changed();
  return data.toString("base64");
}

async function readHistory(admin: string): Promise<readonly (string | null)[]> {
  const logs = await fileInfo(join(admin, "logs"));
  if (logs && (!logs.isDirectory() || logs.isSymbolicLink() || (await readdir(join(admin, "logs"))).some(name => name !== "HEAD"))) throw changed();
  let budget = 2 * 1024 * 1024;
  const files = [];
  for (const name of historyNames) {
    const file = await readHistoryFile(join(admin, name), budget);
    if (file) budget -= Buffer.byteLength(file, "base64");
    files.push(file);
  }
  return files;
}

async function historyPin(entry: ManagedWorktreeEntry, head: string, files: HibernationHistory["files"], control: WorktreeOperationControl) {
  const objects = new Set([head]);
  for (const [index, raw] of files.entries()) {
    if (!raw) continue;
    for (const row of Buffer.from(raw, "base64").toString("utf8").split(/\r?\n/u)) {
      if (!row) continue;
      for (const id of row.split(/[ \t]/u, index === 0 ? 2 : 1)) {
        if (id.length !== head.length || !/^[0-9a-f]+$/u.test(id)) throw changed();
        if (!/^0+$/u.test(id)) objects.add(id);
        if (objects.size > 4096) throw unsupported("The checkout has too many private Git history entries to hibernate safely.");
      }
    }
  }
  const digest = createHash("sha256").update(JSON.stringify([entry.id, entry.sessionId, entry.branch, head, files])).digest("hex");
  return recoveryPinCommit(entry.repositoryRoot, objects, "Hibernated checkout " + digest, control);
}

async function inspectAdmin(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
  const { admin, gitDirectoryId, registered } = await checkoutRegistration(entry.repositoryRoot, entry.path, control);
  if (!samePath(registered, join(entry.path, ".git"))) throw changed();
  const allowed = new Set(["gitdir", "commondir", "HEAD", "index", ...historyNames]);
  const sparse = entry.source.sparseProfile;
  if (sparse) {
    await requireSparseProfile(entry.repositoryRoot, sparse, control);
    allowed.add("config.worktree");
    allowed.add("info/sparse-checkout");
    const keys = await runGit(["config", "--worktree", "--name-only", "--list", "-z"], entry.path, control);
    const names = keys.stdout.split("\0").filter(Boolean);
    if (new Set(names).size !== names.length || names.some(k => !/^(?:core\.sparsecheckout(?:cone)?|joko\.worktreesparse(?:profile|revision)|index\.sparse|lfs\.fetch(?:include|exclude)|advice\.sparseindexexpanded)$/iu.test(k))) throw changed();
    if (names.includes("advice.sparseindexexpanded") &&
      (await runGit(["config", "--worktree", "--get", "advice.sparseIndexExpanded"], entry.path, control)).stdout.trim() !== "false") throw changed();
  }
  const pending = [""];
  for (const sub of pending) {
    control.check();
    for (const item of await readdir(join(admin, sub), { withFileTypes: true })) {
      const key = sub + item.name;
      if (item.isDirectory() && (key === "logs" || key === "refs" || key.startsWith("refs/") || sparse && key === "info")) {
        pending.push(key + "/");
      } else if (!item.isFile() || !allowed.has(key)) {
        throw unsupported("The checkout has a Git lock or private state which hibernation cannot reproduce.");
      }
    }
  }
  return { admin, gitDirectoryId };
}

async function checkAttributes(path: string, names: ReadonlySet<string>, control: WorktreeOperationControl) {
  if (!names.size) return;
  const input = [...names].join("\0") + "\0";
  for (const flags of [[], ["--cached"]]) {
    const { stdout } = await runGit(["check-attr", ...flags, "-z", "--stdin", "filter", "ident", "working-tree-encoding"], path, control, { input });
    const data = stdout.split("\0");
    if (data.length !== names.size * 9 + 1) throw changed();
    for (let i = 0; i + 2 < data.length; i += 3) {
      const name = data[i + 1], value = data[i + 2];
      if (value !== "unspecified" && value !== "unset" && !(name === "filter" && value === "lfs")) {
        throw unsupported("An unsupported Git transform prevents lossless worktree hibernation.");
      }
    }
  }
}

/** Inspect before any snapshot, and again before removal. Include tracked
 * deletions, clean gitlinks and hidden index changes which status may omit. */
export async function inspectHibernationSource(entry: ManagedWorktreeEntry, control: WorktreeOperationControl, cutoff?: number) {
  const { path } = entry;
  const info = await fileInfo(path);
  if (!info?.isDirectory() || info.isSymbolicLink() || !info.ino || await fileInfo(join(path, ".worktree-keep"))) throw changed();
  if (process.platform !== "win32") {
    const parent = await fileInfo(dirname(path));
    if (!parent?.isDirectory() || (parent.mode & 0o2000n) !== 0n) throw changed();
  }
  const { admin, gitDirectoryId } = await inspectAdmin(entry, control);
  const head = await worktreeHeadCommit(path, control);
  if (!head || await attachedWorktreeBranch(path, control) !== entry.branch
    || await hasUnsafeTrackedIndexFlags(path, control, entry.source.sparseProfile)) throw changed();
  const ignored = await runGit(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], path, control);
  if (ignored.stdout) throw unsupported("Ignored files prevent lossless worktree hibernation.");
  const names = new Set<string>();
  for (const args of [["ls-files", "--stage", "-z"], ["ls-tree", "-r", "-z", "HEAD"]]) {
    const listing = await runGit(args, path, control);
    for (const line of listing.stdout.split("\0")) {
      if (!line) continue;
      if (!/^(?:100644|100755|120000) /u.test(line) || line.includes("\uFFFD") || !line.includes("\t")) {
        throw unsupported("Submodules or unsupported Git entries prevent worktree hibernation.");
      }
      names.add(line.slice(line.indexOf("\t") + 1));
    }
  }
  for (const name of (await runGit(["ls-files", "-z", "--others", "--exclude-standard"], path, control)).stdout.split("\0")) {
    if (name) names.add(name);
  }
  // An unreported nested repository, socket or hard link cannot be recovered from Git trees.
  const directories = [""];
  for (const sub of directories) {
    control.check();
    const directory = join(path, sub);
    const before = await fileInfo(directory);
    if (!before?.isDirectory() || before.dev !== info.dev || process.platform !== "win32" && (before.mode & 0o7777n) !== 0o755n) {
      throw unsupported("The directory or its permissions cannot be reproduced by Git checkout.");
    }
    const entries = await readdir(directory, { withFileTypes: true });
    if (sub && !entries.length) throw unsupported("An empty directory would be lost during hibernation.");
    for (const item of entries) {
      const key = sub + item.name;
      if (key === ".git") continue;
      if (item.name === ".git" || key.includes("\uFFFD")) throw changed();
      if (item.isDirectory()) { directories.push(key + "/"); continue; }
      const file = await fileInfo(join(path, key));
      if (!names.has(key) || !file || file.nlink !== 1n || !file.isFile() && !file.isSymbolicLink()) throw changed();
      if (cutoff !== undefined && Math.max(Number(file.ctimeMs), Number(file.mtimeMs)) > cutoff) throw changed();
    }
    const after = await fileInfo(directory);
    if (!after || after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) throw changed();
  }
  await checkAttributes(path, names, control);
  if (await needsOperationCheckout(path, control)) throw unsupported("An unresolved Git operation prevents worktree hibernation.");
  const files = await readHistory(admin);
  return { head, gitDirectoryId, directoryId: `${info.dev}:${info.ino}:${info.birthtimeNs}`,
    history: { files, pinSha: await historyPin(entry, head, files, control) } };
}

export async function verifyHibernateBytes(entry: ManagedWorktreeEntry, head: string, dirty: string | undefined, control: WorktreeOperationControl) {
  // Offline recovery verifies the archived bytes directly. Asking Git to smudge
  // those same pointers would incorrectly require an external LFS server.
  const verifiedLfs = await verifyLfsArchive(entry, control, true);
  await assertTrackedCheckoutBytes(entry.path, dirty ?? head, control, entry.source.sparseProfile, true, verifiedLfs);
  if (dirty && (await runGit(["rev-list", "--parents", "-1", dirty], entry.path, control)).stdout.trim().split(/\s+/u).length === 4) {
    await assertTrackedCheckoutBytes(entry.path, dirty + "^3", control, undefined, true, verifiedLfs);
  }
}

export async function keepPrivateHistory(entry: ManagedWorktreeEntry, history: HibernationHistory, control: WorktreeOperationControl) {
  const ref = pinName(entry);
  if (!await operationPinPresent(entry.repositoryRoot, ref, history.pinSha, control)) {
    await writeOperationPin(entry.repositoryRoot, ref, history.pinSha, true, control);
  }
}

export async function verifyPrivateHistory(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
  const history = hibernationHistory(entry);
  if (!history || !entry.archiveSnapshot) return;
  if (!await operationPinPresent(entry.repositoryRoot, pinName(entry), history.pinSha, control)
    || await historyPin(entry, entry.archiveSnapshot.branchHeadSha, history.files, control) !== history.pinSha) throw changed();
}

export async function releasePrivateHistory(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
  const history = hibernationHistory(entry);
  if (history && await operationPinPresent(entry.repositoryRoot, pinName(entry), history.pinSha, control)) {
    await writeOperationPin(entry.repositoryRoot, pinName(entry), history.pinSha, false, control);
  }
}

/** Only a checkout just created for this lease may have its initial history
 * replaced. A pre-existing checkout must already match the archived history. */
export async function restorePrivateHistory(entry: ManagedWorktreeEntry, created: boolean, control: WorktreeOperationControl) {
  const history = hibernationHistory(entry);
  if (!history) return;
  await verifyPrivateHistory(entry, control);
  const { admin, gitDirectoryId } = await inspectAdmin(entry, control);
  const existing = await readHistory(admin);
  if (JSON.stringify(existing) === JSON.stringify(history.files)) return;
  if (!created) throw changed();
  for (const [i, name] of historyNames.entries()) {
    const bytes = history.files[i];
    if (bytes === existing[i]) continue;
    const target = join(admin, name), lock = target + ".lock";
    if (i === 0) await mkdir(join(admin, "logs")).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
    const file = await open(lock, "wx", 0o600);
    let consumed = false;
    try {
      if (bytes != null) { await file.writeFile(Buffer.from(bytes, "base64")); await file.sync(); }
      await file.close();
      const current = await checkoutRegistration(entry.repositoryRoot, entry.path, control);
      if (current.gitDirectoryId !== gitDirectoryId || !samePath(current.registered, join(entry.path, ".git"))
        || await readHistoryFile(target, 2 * 1024 * 1024) !== existing[i]) throw changed();
      control.check();
      if (bytes == null) await unlink(target);
      else { await rename(lock, target); consumed = true; }
    } finally {
      await file.close();
      if (!consumed) await unlink(lock);
    }
  }
  if (JSON.stringify(await readHistory(admin)) !== JSON.stringify(history.files)) throw changed();
}
