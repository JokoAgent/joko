import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs, { link, lstat, mkdtemp, open, readdir, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import { ordinaryParents, safeRelativePath } from "./include-files.js";
import { readGitStateFile } from "./operation-pins.js";
import type { WorktreeOperationControl } from "./operation.js";
import { absentOutsideSparseCheckout } from "./repository.js";
import { assertSparseCheckout } from "./sparse-profiles.js";
import { samePath, validateOrdinaryDirectory, type ManagedWorktreeArchiveSnapshot, type ManagedWorktreeEntry } from "./state.js";

type Snapshot = Exclude<ManagedWorktreeArchiveSnapshot, { kind: "operation" }>;
interface Asset {
  readonly path: string;
  readonly mode: string;
  readonly hash: string;
  readonly size: number;
}

const maxReceiptBytes = 4 * 1024 * 1024;
const pointerPattern = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize (?:0|[1-9]\d*)\n$/u;
const conflict = () => new WorktreeServiceError("SESSION_CONFLICT", "The Git LFS checkout no longer matches the original snapshot.");
const corrupt = () => new WorktreeServiceError("STATE_CORRUPT", "The private Git LFS recovery data is missing or changed.");
const noFilters = ["-c", "filter.lfs.process=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false"];
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const receiptPath = (entry: ManagedWorktreeEntry, receipt: string) => join(dirname(entry.path), "lfs-" + entry.id + "-" + receipt);
const snapshotId = (snapshot: Snapshot) => snapshot.kind === "dirty" ? snapshot.sha : snapshot.branchHeadSha;
const validPath = (path: string) => safeRelativePath(path) && !path.includes("\ufffd") && !path.split("/").includes(".")
  && (process.platform !== "win32" || !path.split("/").some(part => /[:]|[ .]$/u.test(part)));
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function lfsArchive(entry: ManagedWorktreeEntry): Snapshot | undefined {
  const snapshot = entry.archiveSnapshot;
  return snapshot?.kind !== "operation" && snapshot?.lfsReceipt ? snapshot : undefined;
}

/** Hash the opened file, not just its name. Recheck both identities after streaming. */
async function digest(path: string, control: WorktreeOperationControl, copyTo?: string) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || !samePath(path, await realpath(path)) || before.size > Number.MAX_SAFE_INTEGER) throw conflict();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const matches = (info: typeof before) => info.isFile() && info.ino === before.ino && info.dev === before.dev
      && info.size === before.size && info.mtimeNs === before.mtimeNs && info.ctimeNs === before.ctimeNs;
    if (!matches(await file.stat({ bigint: true }))) throw conflict();
    const out = copyTo ? await open(copyTo, "wx", 0o600) : undefined;
    const sha = createHash("sha256");
    const small: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 })) {
        control.check();
        const bytes = chunk as Buffer;
        sha.update(bytes);
        size += bytes.length;
        if (before.size <= 1024n) small.push(bytes);
        if (out) await out.writeFile(bytes);
      }
      if (out) await out.sync();
    } finally { await out?.close(); }
    if (BigInt(size) !== before.size || !matches(await file.stat({ bigint: true })) || !matches(await lstat(path, { bigint: true }))) throw conflict();
    return { hash: sha.digest("hex"), size, small: Buffer.concat(small), mode: before.mode };
  } finally { await file.close(); }
}

async function archiveTrees(entry: ManagedWorktreeEntry, snapshot: Snapshot, control: WorktreeOperationControl) {
  if (snapshot.kind === "clean") return [snapshot.branchHeadSha];
  const parents = (await runGit(["rev-list", "-n", "1", "--parents", snapshot.sha], entry.repositoryRoot, control)).stdout.trim().split(/\s+/u);
  if (parents[1] !== snapshot.branchHeadSha || (parents.length !== 3 && parents.length !== 4)) throw corrupt();
  return parents[3] ? [snapshot.sha, parents[3]] : [snapshot.sha];
}

async function inspectAssets(entry: ManagedWorktreeEntry, snapshot: Snapshot, control: WorktreeOperationControl) {
  const paths = (await runGit(["ls-files", "-z", "--cached", "--others", "--", ":(attr:filter=lfs)"],
    entry.path, control)).stdout.split("\0").filter(Boolean);
  if (!paths.length) return [];
  const cones = entry.source.sparseProfile && await assertSparseCheckout(entry.path, entry.source.sparseProfile, control);
  const trees = await archiveTrees(entry, snapshot, control);
  const assets: Asset[] = [];
  for (let start = 0; start < paths.length; start += 64) {
    const batch = paths.slice(start, start + 64);
    if (!batch.every(validPath)) throw conflict();
    const entries = new Map<string, { mode: string; oid: string }>();
    for (const tree of trees) {
      const listing = await runGit(["--literal-pathspecs", "ls-tree", "-z", tree, "--", ...batch], entry.path, control);
      for (const line of listing.stdout.split("\0").filter(Boolean)) {
        const [mode, type, oid] = line.slice(0, line.indexOf("\t")).split(" ");
        const path = line.slice(line.indexOf("\t") + 1);
        if (type !== "blob" || !oid || (mode !== "100644" && mode !== "100755") || entries.has(path)) throw conflict();
        entries.set(path, { mode, oid });
      }
    }
    for (const path of batch) {
      const target = join(entry.path, path);
      if (cones && await absentOutsideSparseCheckout(entry.path, path, cones, control)) continue;
      const expected = entries.get(path);
      if (!expected && !await lstat(target).catch(error => { if (!missing(error)) throw error; })) continue;
      if (!expected) throw conflict();
      await ordinaryParents(entry.path, target, false);
      const actual = await digest(target, control);
      const blob = (bytes: Buffer) => createHash(expected.oid.length === 64 ? "sha256" : "sha1")
        .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
      const pointer = Buffer.from("version https://git-lfs.github.com/spec/v1\noid sha256:" + actual.hash + "\nsize " + actual.size + "\n");
      if (blob(pointer) !== expected.oid && !(pointerPattern.test(actual.small.toString("utf8")) && blob(actual.small) === expected.oid)) {
        throw conflict();
      }
      if (process.platform !== "win32" && Boolean(actual.mode & 0o111n) !== (expected.mode === "100755")) throw conflict();
      assets.push({ path, mode: expected.mode, hash: actual.hash, size: actual.size });
    }
  }
  return assets;
}

function receiptFor(entry: ManagedWorktreeEntry, snapshot: Snapshot, files: readonly Asset[]) {
  return JSON.stringify({ id: entry.id, branch: entry.branch, head: snapshot.branchHeadSha, commit: snapshotId(snapshot), files });
}

async function readReceipt(entry: ManagedWorktreeEntry, snapshot: Snapshot, control: WorktreeOperationControl) {
  control.check();
  if (!snapshot.lfsReceipt) throw corrupt();
  const directory = receiptPath(entry, snapshot.lfsReceipt);
  try {
    await validateOrdinaryDirectory(directory, "STORAGE_UNSAFE", "The private Git LFS directory is unavailable.");
    const bytes = await readGitStateFile(join(directory, "receipt"), maxReceiptBytes);
    if (hash(bytes) !== snapshot.lfsReceipt) throw corrupt();
    const files = (JSON.parse(bytes.toString("utf8")) as { files: Asset[] }).files;
    if (!Array.isArray(files) || !files.length || receiptFor(entry, snapshot, files) !== bytes.toString("utf8")
      || !files.every(file => typeof file.path === "string" && validPath(file.path) && (file.mode === "100644" || file.mode === "100755")
        && typeof file.hash === "string" && /^[a-f0-9]{64}$/u.test(file.hash) && Number.isSafeInteger(file.size) && file.size >= 0)) throw corrupt();
    return { directory, files };
  } catch {
    control.check();
    throw corrupt();
  }
}

async function assertAsset(path: string, file: Asset, control: WorktreeOperationControl, privateCopy: boolean) {
  const actual = await digest(path, control);
  if (actual.hash !== file.hash || actual.size !== file.size || (!privateCopy && process.platform !== "win32"
    && Boolean(actual.mode & 0o111n) !== (file.mode === "100755"))) throw privateCopy ? corrupt() : conflict();
}

export async function verifyLfsArchive(entry: ManagedWorktreeEntry, control: WorktreeOperationControl, checkCheckout = false) {
  const snapshot = lfsArchive(entry);
  if (!snapshot) return;
  const { directory, files } = await readReceipt(entry, snapshot, control);
  try {
    for (const file of new Map(files.map(file => [file.hash, file])).values()) {
      await assertAsset(join(directory, file.hash), file, control, true);
    }
  } catch {
    control.check();
    throw corrupt();
  }
  if (checkCheckout) {
    for (const file of files) {
      const path = join(entry.path, file.path);
      await ordinaryParents(entry.path, path, false);
      await assertAsset(path, file, control, false);
    }
    return new Set(files.map(file => file.path));
  }
  return undefined;
}

/** Raw objects stay outside every Git ref, pack and shared LFS cache. */
export async function pinLfsArchive(entry: ManagedWorktreeEntry, snapshot: Snapshot, control: WorktreeOperationControl): Promise<string | undefined> {
  const files = await inspectAssets(entry, snapshot, control);
  if (!files.length) return undefined;
  const receipt = receiptFor(entry, snapshot, files);
  if (Buffer.byteLength(receipt) > maxReceiptBytes) throw conflict();
  const id = hash(receipt);
  const target = receiptPath(entry, id);
  const pinned = { ...entry, archiveSnapshot: { ...snapshot, lfsReceipt: id } };
  if (await lstat(target).catch(error => { if (!missing(error)) throw error; })) {
    await verifyLfsArchive(pinned, control, true);
    return id;
  }
  const unique = [...new Map(files.map(file => [file.hash, file])).values()];
  const bytes = unique.reduce((total, file) => total + BigInt(file.size) + 4096n, 0n);
  const space = await fs.statfs(dirname(target), { bigint: true });
  if (space.bavail * space.bsize < bytes + bytes / 100n + 64n * 1024n ** 2n) {
    throw new WorktreeServiceError("STORAGE_UNSAFE", "There is not enough space to preserve Git LFS files.");
  }
  const temp = await mkdtemp(join(dirname(target), ".lfs-"));
  let published = false;
  try {
    for (const file of unique) {
      const original = join(entry.path, file.path);
      await ordinaryParents(entry.path, original, false);
      const copied = await digest(original, control, join(temp, file.hash));
      if (copied.size !== file.size || copied.hash !== file.hash) throw conflict();
    }
    const handle = await open(join(temp, "receipt"), "wx", 0o600);
    try { await handle.writeFile(receipt); await handle.sync(); } finally { await handle.close(); }
    control.check();
    await rename(temp, target);
    published = true;
    await verifyLfsArchive(pinned, control, true);
    return id;
  } finally {
    if (!published) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** A stash contains pointers. Let Git LFS accept the local bytes before
 * retiring the last private copy. This command never contacts an LFS remote. */
export async function transferLfsToStash(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
  const snapshot = lfsArchive(entry);
  if (!snapshot) return;
  const { directory, files } = await readReceipt(entry, snapshot, control);
  for (const file of new Map(files.map(file => [file.hash, file])).values()) {
    const path = join(directory, file.hash);
    const actual = await digest(path, control);
    if (actual.hash !== file.hash || actual.size !== file.size) throw corrupt();
    if (pointerPattern.test(actual.small.toString("utf8"))) continue;
    const inputHandle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await lstat(path, { bigint: true });
      const opened = await inputHandle.stat({ bigint: true });
      if (!current.isFile() || !samePath(path, await realpath(path)) || current.dev !== opened.dev || current.ino !== opened.ino) throw corrupt();
      const result = await runGit(["lfs", "clean"], entry.repositoryRoot, control, {
        inputHandle, environment: { GIT_TERMINAL_PROMPT: "0" }
      });
      if (result.stdout !== "version https://git-lfs.github.com/spec/v1\noid sha256:" + actual.hash + "\nsize " + actual.size + "\n") throw conflict();
    } finally { await inputHandle.close(); }
  }
}

/** Retire only the objects identified by this lease's own receipt. */
export async function releaseLfsArchive(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
  const snapshot = lfsArchive(entry);
  if (!snapshot) return;
  const { directory, files } = await readReceipt(entry, snapshot, control);
  for (const id of new Set(files.map(file => file.hash))) await unlink(join(directory, id));
  await unlink(join(directory, "receipt"));
  await rmdir(directory);
}

/** Populate an originally empty slot. The real index, disk tree and untracked
 * tree can all disagree. No restore command may overwrite an existing file. */
export async function restoreLfsArchive(entry: ManagedWorktreeEntry, control: WorktreeOperationControl) {
  const snapshot = lfsArchive(entry);
  if (!snapshot) throw corrupt();
  const { directory, files } = await readReceipt(entry, snapshot, control);
  const assets = new Set(files.map(file => file.path));
  const root = entry.path;
  const cones = entry.source.sparseProfile && await assertSparseCheckout(root, entry.source.sparseProfile, control);
  const indexTree = snapshot.kind === "dirty" ? snapshot.sha + "^2" : snapshot.branchHeadSha;
  const index = (await runGit(["rev-parse", "--path-format=absolute", "--git-path", "index"], root, control)).stdout.trimEnd();
  const existing = await lstat(index).catch(error => { if (!missing(error)) throw error; });
  if (!existing) {
    const names = await readdir(root);
    if (names.length !== 1 || names[0] !== ".git") throw conflict();
    await runGit(["read-tree", indexTree], root, control);
  } else if (!existing.isFile() || !samePath(index, await realpath(index))) throw conflict();
  const expected = (await runGit(["rev-parse", indexTree + "^{tree}"], root, control)).stdout.trim();
  if ((await runGit(["write-tree"], root, control)).stdout.trim() !== expected) throw conflict();

  const temp = await mkdtemp(join(dirname(root), ".restore-"));
  try {
    const indexFile = join(temp, "index");
    const trees = await archiveTrees(entry, snapshot, control);
    for (const [treeIndex, tree] of trees.entries()) {
      await runGit(["read-tree", tree], root, control, { indexFile });
      const deleted = await runGit(["ls-files", "--deleted", "-z"], root, control, { indexFile });
      const paths: string[] = [];
      for (const path of deleted.stdout.split("\0").filter(Boolean)) {
        if (!validPath(path)) throw conflict();
        if (assets.has(path) || (treeIndex === 0 && cones && await absentOutsideSparseCheckout(root, path, cones, control))) continue;
        await ordinaryParents(root, join(root, path), true);
        paths.push(path);
      }
      if (paths.length) await runGit([...noFilters, "checkout-index", "-z", "--stdin"], root, control,
        { indexFile, input: paths.join("\0") + "\0" });
    }
    for (const file of files) {
      const path = join(root, file.path);
      await ordinaryParents(root, path, true);
      if (await lstat(path).catch(error => { if (!missing(error)) throw error; })) {
        await assertAsset(path, file, control, false);
        continue;
      }
      const staged = join(temp, "asset");
      const copied = await digest(join(directory, file.hash), control, staged);
      if (copied.size !== file.size || copied.hash !== file.hash) throw corrupt();
      const handle = await open(staged, "r");
      try { await handle.chmod((file.mode === "100755" ? 0o777 : 0o666) & ~process.umask()); }
      finally { await handle.close(); }
      await ordinaryParents(root, path, false);
      control.check();
      await link(staged, path);
      await unlink(staged);
    }
    if (cones) {
      const outside = [];
      const paths = (await runGit(["ls-files", "-z"], root, control)).stdout.split("\0").filter(Boolean);
      for (const path of paths) {
        if (await absentOutsideSparseCheckout(root, path, cones, control)) outside.push(path);
      }
      if (outside.length) await runGit(["update-index", "--skip-worktree", "-z", "--stdin"], root, control, { input: outside.join("\0") + "\0" });
    }
  } finally { await rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
  await verifyLfsArchive(entry, control, true);
}
