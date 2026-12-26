import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readdir, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import { assertTrackedCheckoutBytes, ordinaryParents, safeRelativePath } from "./include-files.js";
import { verifyLfsArchive } from "./lfs-recovery.js";
import { checkoutRegistration, needsOperationCheckout } from "./operation-checkout.js";
import { operationPinPresent, readGitStateFile, recoveryPinCommit, writeOperationPin } from "./operation-pins.js";
import type { WorktreeOperationControl } from "./operation.js";
import { absentOutsideSparseCheckout, attachedWorktreeBranch, hasUnsafeTrackedIndexFlags, worktreeHeadCommit } from "./repository.js";
import { assertSparseCheckout, requireSparseProfile } from "./sparse-profiles.js";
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

export function wakeLockReason(entry: ManagedWorktreeEntry) {
  const history = hibernationHistory(entry);
  return history && "Joko wake " + entry.id + " " + history.pinSha;
}

async function ownsWakeLock(entry: ManagedWorktreeEntry, admin: string) {
  const reason = wakeLockReason(entry);
  if (!reason) throw changed();
  const file = await readHistoryFile(join(admin, "locked"), 512);
  if (file === null) return false;
  const bytes = Buffer.from(file, "base64");
  if (!bytes.equals(Buffer.from(reason + "\n")) && !bytes.equals(Buffer.from(reason + "\r\n"))) throw changed();
  return true;
}

async function inspectAdmin(entry: ManagedWorktreeEntry, control: WorktreeOperationControl, waking = false) {
  const { admin, gitDirectoryId, registered } = await checkoutRegistration(entry.repositoryRoot, entry.path, control);
  if (!samePath(registered, join(entry.path, ".git"))) throw changed();
  const allowed = new Set(["gitdir", "commondir", "HEAD", "index", ...historyNames]);
  const locked = waking && await ownsWakeLock(entry, admin);
  if (locked) allowed.add("locked");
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
  return { admin, gitDirectoryId, locked };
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

/** The worktree, index, and untracked tree can hold different versions.
 * A merge or reset here could write AUTO_MERGE, ORIG_HEAD, and the reflog.
 * Only resume an interrupted write from the two recorded index trees. */
export async function restoreHibernatedEdits(entry: ManagedWorktreeEntry, snapshot: string,
  clean: boolean, control: WorktreeOperationControl) {
  const root = entry.path, profile = entry.source.sparseProfile;
  const archive = entry.archiveSnapshot;
  if (archive?.kind !== "dirty" || archive.sha !== snapshot || !archive.history
    || archive.lfsReceipt || await needsOperationCheckout(root, control) || await hasUnsafeTrackedIndexFlags(root, control, profile)
    || await attachedWorktreeBranch(root, control) !== entry.branch
    || await worktreeHeadCommit(root, control) !== archive.branchHeadSha) throw changed();
  await restorePrivateHistory(entry, false, control);
  const [work, staged] = (await runGit(["rev-parse", snapshot + "^{tree}", snapshot + "^2^{tree}"], root, control))
    .stdout.trim().split(/\s+/u);
  const indexTree = async () => (await runGit(["write-tree"], root, control)).stdout.trim();
  if (clean) {
    await assertTrackedCheckoutBytes(root, archive.branchHeadSha, control, profile, true);
    // Two-tree update preserves unrelated edits and refuses a late conflict.
    await runGit(["read-tree", "-m", "-u", "--no-recurse-submodules", "HEAD", snapshot], root, control);
  }
  const index = await indexTree();
  if (!staged || !work || index !== work && index !== staged) throw changed();
  await assertTrackedCheckoutBytes(root, snapshot, control, profile, true);
  if (index !== staged) {
    if (await indexTree() !== work) throw changed();
    await runGit(["read-tree", "-m", "--no-recurse-submodules", snapshot + "^2"], root, control);
  }
  if (await indexTree() !== staged) throw changed();
  if (profile) {
    const cones = await assertSparseCheckout(root, profile, control);
    const paths = (await runGit(["ls-files", "-z"], root, control)).stdout.split("\0").filter(Boolean);
    const outside = [];
    for (const path of paths) {
      if (await absentOutsideSparseCheckout(root, path, cones, control)) outside.push(path);
    }
    if (outside.length) await runGit(["update-index", "--skip-worktree", "-z", "--stdin"], root, control,
      { input: outside.join("\0") + "\0" });
  }
  if ((await runGit(["rev-list", "--parents", "-1", snapshot], root, control)).stdout.trim().split(/\s+/u).length !== 4) return;
  const temp = await mkdtemp(join(dirname(root), ".hibernate-untracked-"));
  try {
    const indexFile = join(temp, "index");
    await runGit(["read-tree", snapshot + "^3"], root, control, { indexFile });
    const missing = (await runGit(["ls-files", "--deleted", "-z"], root, control, { indexFile })).stdout.split("\0").filter(Boolean);
    for (const name of missing) {
      if (!safeRelativePath(name) || name.includes("\uFFFD")) throw changed();
      await ordinaryParents(root, join(root, name), true);
    }
    if (missing.length) await runGit(["checkout-index", "-z", "--stdin"], root, control,
      { indexFile, input: missing.join("\0") + "\0" });
  } finally { await rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
}

/** The exact Git lock survives a stop immediately after worktree add. Never
 * replace existing history, even on a checkout registered by this wake. */
export async function restorePrivateHistory(entry: ManagedWorktreeEntry, waking: boolean, control: WorktreeOperationControl) {
  const history = hibernationHistory(entry);
  if (!history) return;
  await verifyPrivateHistory(entry, control);
  const { admin, gitDirectoryId, locked } = await inspectAdmin(entry, control, waking);
  const existing = await readHistory(admin);
  if (!locked) {
    if (JSON.stringify(existing) !== JSON.stringify(history.files)) throw changed();
    return;
  }
  if (existing.some((file, i) => file !== null && file !== history.files[i])
    || await worktreeHeadCommit(entry.path, control) !== entry.archiveSnapshot?.branchHeadSha
    || await attachedWorktreeBranch(entry.path, control) !== entry.branch) throw changed();
  for (const [i, name] of historyNames.entries()) {
    const bytes = history.files[i];
    if (bytes === existing[i]) continue;
    const target = join(admin, name), lock = target + ".lock";
    if (i === 0) await mkdir(join(admin, "logs")).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
    const file = await open(lock, "wx", 0o600);
    try {
      if (bytes == null) throw changed();
      await file.writeFile(Buffer.from(bytes, "base64")); await file.sync();
      await file.close();
      const current = await checkoutRegistration(entry.repositoryRoot, entry.path, control);
      if (current.gitDirectoryId !== gitDirectoryId || !samePath(current.registered, join(entry.path, ".git"))
        || !await ownsWakeLock(entry, admin)) throw changed();
      control.check();
      await link(lock, target);
    } finally {
      await file.close();
      await unlink(lock);
    }
  }
  if (JSON.stringify(await readHistory(admin)) !== JSON.stringify(history.files)) throw changed();
  if (!entry.archiveSnapshot || entry.archiveSnapshot.kind === "operation") throw changed();
  if (!entry.archiveSnapshot.lfsReceipt && !await fileInfo(join(admin, "index"))) {
    const names = await readdir(entry.path);
    if (names.length !== 1 || names[0] !== ".git") throw changed();
    await runGit(["read-tree", "-m", "-u", "--no-recurse-submodules", "HEAD"], entry.path, control);
  }
  const original = await checkoutRegistration(entry.repositoryRoot, entry.path, control);
  if (original.gitDirectoryId !== gitDirectoryId || !samePath(original.registered, join(entry.path, ".git"))
    || !await ownsWakeLock(entry, admin)) throw changed();
  await runGit(["worktree", "unlock", entry.path], entry.repositoryRoot, control);
  await restorePrivateHistory(entry, false, control);
}
