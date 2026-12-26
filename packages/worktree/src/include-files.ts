import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readlink, realpath, rm, rmdir, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import { MAXIMUM_WORKTREE_OPERATION_TIMEOUT_MS, type WorktreeOperationControl } from "./operation.js";
import { absentOutsideSparseCheckout } from "./repository.js";
import { assertSparseCheckout } from "./sparse-profiles.js";
import type { WorktreeSparseProfileSelection } from "./types.js";

type Matcher = (path: string) => boolean;
const RULE_FILES = [".jokoworktreeinclude", ".worktreeinclude"] as const;

/** The two project-owned rule files independently select untracked local files. */
export async function readWorktreeIncludeMatcher(root: string): Promise<Matcher | undefined> {
  const matchers: Matcher[] = [];
  for (const name of RULE_FILES) {
    let handle;
    try {
      handle = await open(join(root, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const info = await handle.stat();
      if (!info.isFile() || info.size > 256 * 1024 || (await lstat(join(root, name))).isSymbolicLink()) {
        throw new WorktreeServiceError("PATH_UNSAFE", "The worktree include rules are unsafe.");
      }
      const lines = (await handle.readFile("utf8")).split(/\r?\n/u).map(line => line.trim())
        .filter(line => line !== "" && !line.startsWith("#"));
      if (lines.length > 0) matchers.push(name === ".worktreeinclude" ? gitignoreMatcher(lines) : globMatcher(lines));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally { await handle?.close(); }
  }
  if (matchers.length === 0) return undefined;
  return path => safeRelativePath(path) && matchers.some(matches => matches(path));
}

export function safeRelativePath(path: string): boolean {
  return path !== "" && !isAbsolute(path) && !path.includes("\\") && !path.includes("\0")
    && !path.split("/").some(part => part === ".." || part.toLowerCase() === ".git" || part === "");
}

function gitignoreGlob(pattern: string): RegExp {
  let expression = "";
  const segments = pattern.split("/");
  for (const [index, segment] of segments.entries()) {
    if (segment === "**") { expression += index === segments.length - 1 ? ".*" : "(?:.*\\/)?"; continue; }
    expression += segment.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*+/gu, "[^/]*").replaceAll("?", "[^/]");
    if (index !== segments.length - 1) expression += "\\/";
  }
  return new RegExp(`^${expression}$`, "u");
}

function globMatcher(patterns: readonly string[]): Matcher {
  const regexes = patterns.map(pattern => {
    let expression = "";
    for (let index = 0; index < pattern.length; index++) {
      const character = pattern[index]!;
      if (character === "*" && pattern[index + 1] === "*") {
        index++;
        if (pattern[index + 1] === "/") { expression += "(?:.*\\/)?"; index++; }
        else if (index === pattern.length - 1 && expression.endsWith("/")) {
          expression = `${expression.slice(0, -1)}(?:/.*)?`;
        } else expression += ".*";
      } else if (character === "*") expression += "[^/]*";
      else if (character === "?") expression += "[^/]";
      else expression += character.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
    return new RegExp(`^${expression}$`, "u");
  });
  return path => regexes.some(regex => regex.test(path));
}

/** Ordered negation, root anchoring and directory selection follow the native convention. */
function gitignoreMatcher(patterns: readonly string[]): Matcher {
  const rules = patterns.flatMap(raw => {
    const negate = raw.startsWith("!");
    let pattern = negate ? raw.slice(1) : raw;
    const contentsOnly = pattern.endsWith("/**");
    if (contentsOnly) pattern = pattern.slice(0, -3);
    const directoryOnly = contentsOnly || pattern.endsWith("/");
    if (pattern.endsWith("/")) pattern = pattern.slice(0, -1);
    const anchored = contentsOnly || pattern.includes("/");
    if (pattern.startsWith("/")) pattern = pattern.slice(1);
    if (pattern === "") return contentsOnly ? [{ regex: /^.+$/u, negate, directoryOnly: false }] : [];
    return [{ regex: gitignoreGlob(anchored ? pattern : `**/${pattern}`), negate, directoryOnly }];
  });
  return path => {
    const segments = path.split("/");
    const parents = segments.slice(1).map((_, index) => segments.slice(0, index + 1).join("/"));
    let included = false;
    for (const rule of rules) {
      if ((!rule.directoryOnly && rule.regex.test(path)) || parents.some(parent => rule.regex.test(parent))) included = !rule.negate;
    }
    return included;
  };
}

function inside(root: string, path: string): boolean {
  const key = relative(root, path);
  return key === "" || !isAbsolute(key) && key !== ".." && !key.startsWith(`..${sep}`);
}

function* pathAndParents(path: string): Iterable<string> {
  for (;;) {
    yield path;
    const slash = path.lastIndexOf("/");
    if (slash < 0) return;
    path = path.slice(0, slash);
  }
}

function firstPathInSet(path: string, paths: ReadonlySet<string>): string | undefined {
  for (const prefix of pathAndParents(path)) if (paths.has(prefix)) return prefix;
  return undefined;
}

async function checkoutFoldsCase(root: string): Promise<boolean> {
  if (process.platform === "win32" || process.platform === "darwin") return true;
  try {
    // Worktrees have a .git entry. Compare its aliases without writing a probe or opening the file.
    const alias = await lstat(join(root, ".GIT"), { bigint: true });
    const entry = await lstat(join(root, ".git"), { bigint: true });
    return alias.ino === entry.ino && alias.dev === entry.dev;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function includePathConflicts(candidates: ReadonlySet<string>, foldCase: boolean) {
  const pathKey = foldCase ? (path: string) => path.normalize("NFC").toLowerCase() : (path: string) => path;
  const candidateKeys = new Set([...candidates].map(pathKey));
  const candidatesAndParents = new Set<string>();
  for (const key of candidateKeys) {
    for (const path of pathAndParents(key)) candidatesAndParents.add(path);
  }
  const protectedPaths = new Set<string>();
  return {
    selectTracked(tracked: string): boolean {
      const key = pathKey(tracked);
      const conflict = candidatesAndParents.has(key) ? key : firstPathInSet(key, candidateKeys);
      if (conflict === undefined || protectedPaths.has(conflict)) return false;
      protectedPaths.add(conflict);
      return true;
    },
    hasConflict(path: string): boolean { return firstPathInSet(pathKey(path), protectedPaths) !== undefined; }
  };
}

export async function ordinaryParents(root: string, path: string, create: boolean): Promise<void> {
  let current = root;
  for (const segment of relative(root, dirname(path)).split(sep).filter(Boolean)) {
    current = join(current, segment);
    if (create) await mkdir(current).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink() || !inside(root, await realpath(current))) {
      throw new WorktreeServiceError("PATH_UNSAFE", "A worktree include parent changed unsafely.");
    }
  }
}

/** Copy only new paths, never index entries, destination HEAD files or symlink parents. */
export async function copyWorktreeIncludeFiles(source: string, destination: string, control: WorktreeOperationControl): Promise<void> {
  control.check();
  const matches = await readWorktreeIncludeMatcher(source);
  control.check();
  if (!matches) return;
  const candidates = new Set<string>();
  const listingOptions = {
    selectOutputPath: matches,
    timeoutCapMs: MAXIMUM_WORKTREE_OPERATION_TIMEOUT_MS,
    environment: { GIT_LITERAL_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0" }
  };
  // Lists share the operation deadline and have independent retained-output limits.
  for (const flags of [[], ["--ignored"]]) {
    const listing = await runGit(["ls-files", "--others", ...flags, "--exclude-standard", "-z", "--", ":(top,exclude)node_modules"],
      source, control, listingOptions);
    for (const key of listing.stdout.split("\0")) if (key) candidates.add(key);
  }
  if (!candidates.size) return;
  const [sourceRoot, destinationRoot] = await Promise.all([realpath(source), realpath(destination)]);
  const [sourceFoldsCase, destinationFoldsCase] = await Promise.all([checkoutFoldsCase(sourceRoot), checkoutFoldsCase(destinationRoot)]);
  const sourcePaths = includePathConflicts(candidates, sourceFoldsCase);
  const destinationPaths = sourceFoldsCase === destinationFoldsCase ? sourcePaths : includePathConflicts(candidates, destinationFoldsCase);
  await runGit(["ls-files", "-z"], source, control, { ...listingOptions, selectOutputPath: sourcePaths.selectTracked });
  await runGit(["ls-tree", "-r", "-z", "--name-only", "HEAD"], destination, control, { ...listingOptions, selectOutputPath: destinationPaths.selectTracked });
  for (const key of candidates) {
    control.check();
    if (sourcePaths.hasConflict(key) || destinationPaths !== sourcePaths && destinationPaths.hasConflict(key)) continue;
    const from = resolve(sourceRoot, key), to = resolve(destinationRoot, key);
    if (!inside(sourceRoot, from) || !inside(destinationRoot, to)) throw new WorktreeServiceError("PATH_UNSAFE", "A worktree include path escaped its root.");
    await ordinaryParents(sourceRoot, from, false);
    await ordinaryParents(destinationRoot, to, true);
    try { await lstat(to); continue; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const sourceInfo = await lstat(from);
    if (sourceInfo.isSymbolicLink()) {
      const target = await readlink(from);
      if (isAbsolute(target) || !inside(destinationRoot, resolve(dirname(to), target))) continue;
      const actual = await realpath(from).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (actual === undefined || !inside(sourceRoot, actual)) continue;
      await symlink(target, to);
    } else if (sourceInfo.isFile()) {
      const input = await open(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await input.stat();
        if (!info.isFile() || info.ino !== sourceInfo.ino || info.dev !== sourceInfo.dev) throw new WorktreeServiceError("PATH_UNSAFE", "A worktree include source changed.");
        const output = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), info.mode & 0o777);
        try {
          for await (const chunk of input.readableWebStream({ autoClose: false })) {
            control.check();
            let offset = 0;
            const bytes = new Uint8Array(chunk);
            while (offset < bytes.length) offset += (await output.write(bytes, offset, bytes.length - offset)).bytesWritten;
          }
          await ordinaryParents(destinationRoot, to, false);
        } finally { await output.close(); }
      } finally { await input.close(); }
    }
  }
}

function checkoutBytesChanged(): WorktreeServiceError {
  return new WorktreeServiceError("SESSION_CONFLICT", "File bytes changed after archive capture.");
}

/** Reuse must not leak ignored files from the previous task. Only exact
 * regular copies of the currently declared include set are transferable. */
export async function assertPooledIncludes(source: string, destination: string, control: WorktreeOperationControl): Promise<void> {
  const matches = await readWorktreeIncludeMatcher(source);
  const actual = new Set((await runGit(["ls-files", "--others", "-z"], destination, control)).stdout.split("\0").filter(Boolean));
  if (!matches) {
    if (actual.size) throw checkoutBytesChanged();
    return;
  }
  for (const flags of [[], ["--ignored"]]) {
    const paths = await runGit(["ls-files", "--others", ...flags, "--exclude-standard", "-z", "--", ":(top,exclude)node_modules"],
      source, control, { selectOutputPath: matches, environment: { GIT_LITERAL_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0" } });
    for (const key of paths.stdout.split("\0").filter(Boolean)) {
      const from = resolve(source, key), to = resolve(destination, key);
      if (!actual.delete(key) || !inside(source, from) || !inside(destination, to)) throw checkoutBytesChanged();
      await ordinaryParents(source, from, false);
      await ordinaryParents(destination, to, false);
      if (!(await lstat(from)).isFile() || !(await lstat(to)).isFile()
        || await checkoutFileDigest(from, control) !== await checkoutFileDigest(to, control)) throw checkoutBytesChanged();
    }
  }
  if (actual.size) throw checkoutBytesChanged();
}

async function checkoutFileDigest(path: string, control: WorktreeOperationControl): Promise<string> {
  const info = await lstat(path, { bigint: true });
  if (info.isSymbolicLink()) return `link:${(await readlink(path, { encoding: "buffer" })).toString("hex")}`;
  if (!info.isFile()) throw checkoutBytesChanged();
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw checkoutBytesChanged();
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      control.check();
      hash.update(chunk);
    }
    return hash.digest("hex");
  } finally { await handle.close(); }
}

// A clean filter can map different bytes to one blob. Compare with the bytes
// Git actually checks out, including line endings and symlink representation.
async function assertIndexCheckoutBytes(root: string, indexFile: string, paths: readonly string[], control: WorktreeOperationControl,
  requireMode = false): Promise<void> {
  const expected = join(dirname(indexFile), "checkout");
  await mkdir(expected);
  const prefix = expected.split(sep).join("/") + "/";
  for (let offset = 0; offset < paths.length; offset += 100) {
    const batch = paths.slice(offset, offset + 100);
    if (!batch.every(safeRelativePath)) throw checkoutBytesChanged();
    await runGit(["checkout-index", `--prefix=${prefix}`, "-z", "--stdin"], root, control,
      { indexFile, input: batch.join("\0") + "\0" });
    for (const key of batch) {
      control.check();
      const path = join(root, key), reference = join(expected, key);
      await ordinaryParents(root, path, false);
      const [actual, archived] = await Promise.all([checkoutFileDigest(path, control), checkoutFileDigest(reference, control)]);
      if (actual !== archived) throw checkoutBytesChanged();
      if (requireMode) {
        const [file, restored] = await Promise.all([lstat(path), lstat(reference)]);
        if (file.nlink !== 1 || process.platform !== "win32" && file.mode !== restored.mode) throw checkoutBytesChanged();
      }
      await unlink(reference);
    }
  }
}

export async function assertTrackedCheckoutBytes(
  root: string, tree: string, control: WorktreeOperationControl, sparseProfile?: WorktreeSparseProfileSelection, requireMode = false,
  verifiedLfs?: ReadonlySet<string>
): Promise<void> {
  const cones = sparseProfile && await assertSparseCheckout(root, sparseProfile, control);
  const temp = await mkdtemp(join(tmpdir(), "joko-worktree-tracked-"));
  try {
    const indexFile = join(temp, "index");
    await runGit(["read-tree", tree], root, control, { indexFile });
    const listing = await runGit(["ls-files", "--stage", "-z"], root, control, { indexFile });
    const paths: string[] = [];
    for (const entry of listing.stdout.split("\0")) {
      if (!entry.startsWith("100") && !entry.startsWith("120000 ")) continue;
      const key = entry.slice(entry.indexOf("\t") + 1);
      if (verifiedLfs?.has(key)) continue;
      if (cones && await absentOutsideSparseCheckout(root, key, cones, control)) continue;
      paths.push(key);
    }
    await assertIndexCheckoutBytes(root, indexFile, paths, control, requireMode);
  } finally { await rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
}

/** A restart can leave any subset of the archived untracked files on disk. */
export async function cleanCapturedUntrackedFiles(root: string, snapshot: string, control: WorktreeOperationControl, resuming: boolean): Promise<void> {
  const paths = (await runGit(["ls-files", "--others", "-z"], root, control)).stdout.split("\0").filter(Boolean);
  const changed = () => new WorktreeServiceError("SESSION_CONFLICT", "Untracked work changed after archive capture.");
  const parents = (await runGit(["rev-list", "-n", "1", "--parents", snapshot], root, control)).stdout.trim().split(/\s+/u);
  if (parents.length !== 4) {
    if (paths.length !== 0) throw changed();
    return;
  }
  const captured = (await runGit(["rev-parse", `${snapshot}^3^{tree}`], root, control)).stdout.trim();
  const files = new Map<string, BigIntStats>();
  for (const key of paths) {
    if (!safeRelativePath(key)) throw changed();
    const path = resolve(root, key);
    await ordinaryParents(root, path, false);
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() && !info.isSymbolicLink()) throw changed();
    files.set(path, info);
  }

  // Seed a private index with the whole captured tree. Adding only the files
  // still present allows an interrupted removal while detecting new paths,
  // changed bytes, file types and executable modes under Git's own rules.
  const temp = await mkdtemp(join(tmpdir(), "joko-worktree-cleanup-"));
  try {
    const indexFile = join(temp, "index");
    await runGit(["read-tree", captured], root, control, { indexFile });
    for (let offset = 0; offset < paths.length; offset += 100) {
      await runGit(["--literal-pathspecs", "add", "-f", "--", ...paths.slice(offset, offset + 100)], root, control, { indexFile });
    }
    if ((await runGit(["write-tree"], root, control, { indexFile })).stdout.trim() !== captured) throw changed();
    if (resuming) await assertIndexCheckoutBytes(root, indexFile, paths, control);
  } finally { await rm(temp, { recursive: true, force: true, maxRetries: 3 }); }

  for (const [path, original] of files) {
    await ordinaryParents(root, path, false);
    const current = await lstat(path, { bigint: true });
    if (current.dev !== original.dev || current.ino !== original.ino || current.mode !== original.mode ||
      current.size !== original.size || current.mtimeNs !== original.mtimeNs || current.ctimeNs !== original.ctimeNs) throw changed();
    control.check();
    await unlink(path);
  }
  // Resume even if the last file was unlinked just before the process stopped.
  const directories = (await runGit(["ls-tree", "-rdz", "--name-only", captured], root, control)).stdout.split("\0").filter(Boolean);
  for (const key of directories.sort((a, b) => b.length - a.length)) {
    if (!safeRelativePath(key)) throw changed();
    const path = resolve(root, key);
    control.check();
    try {
      await ordinaryParents(root, path, false);
      await rmdir(path);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}
