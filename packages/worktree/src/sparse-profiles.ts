import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import { GitCommandError, runGit, type GitRunOptions } from "./git.js";
import type { WorktreeOperationControl } from "./operation.js";
import type { WorktreeSparseProfileSelection, WorktreeSparseProfileOption, WorktreeSparseProfiles } from "./types.js";

// Cannot collide with a named profile or be requested by a configuration file.
const inheritedId = "@inherited";
const configPath = ".joko/worktree-profiles.json";
const maximumBytes = 512 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const controls = /[\x00-\x1f\x7f]/u;

interface Profile {
  readonly option: WorktreeSparseProfileOption;
  readonly paths: readonly string[];
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validSparseSelection(value: unknown, allowInherited = false): value is WorktreeSparseProfileSelection {
  return record(value) && Object.keys(value).length === 2
    && typeof value["id"] === "string" && (idPattern.test(value["id"]) || allowInherited && value["id"] === inheritedId)
    && typeof value["revision"] === "string" && /^[a-f0-9]{64}$/u.test(value["revision"]);
}

export function sameSparseProfile(a?: WorktreeSparseProfileSelection, b?: WorktreeSparseProfileSelection): boolean {
  return a?.id === b?.id && a?.revision === b?.revision;
}

function unsafeConfig(): never {
  throw new WorktreeServiceError("REPOSITORY_UNSAFE", "The repository worktree profiles could not be read safely.");
}

function normalizedPath(value: unknown, cone: boolean): string | undefined {
  if (typeof value !== "string" || controls.test(value)) return;
  const raw = value.trim().replaceAll("\\", "/");
  const path = cone ? raw.replace(/^\/+|\/+$/gu, "") : raw;
  if (!path || path.length > 512 || path.startsWith("-") || /^[a-z]:/iu.test(path)) return;
  if (path.split("/").some(part => !part || part === "." || part === ".." ||
    /^(?:\.git|\.joko-worktrees)[. ]*$/iu.test(part) || (process.platform === "win32" && part.includes(":")))) return;
  return path;
}

function patterns(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 128) return;
  const result = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string" || controls.test(raw) || raw.includes(",") || !raw.trim() || raw.trim().length > 256) return;
    result.add(raw.trim());
  }
  return [...result];
}

function description(value: unknown, length: number): string | undefined {
  return typeof value === "string" && !controls.test(value) ? value.trim().slice(0, length) || undefined : undefined;
}

function profileRevision(id: string, paths: readonly string[], include: string, exclude: string): string {
  // Git reports only the outermost cones when two choices overlap.
  const dirs = [...new Set(paths)].sort();
  const effective = dirs.filter(path => !dirs.some(other => path.startsWith(other + "/")));
  return createHash("sha256").update(JSON.stringify([id, effective, include, exclude])).digest("hex");
}

function parseProfile(id: string, value: unknown): Profile | undefined {
  if (!idPattern.test(id) || !record(value) || value["sparse_mode"] !== undefined && value["sparse_mode"] !== "cone") return;
  const raw = value["sparse_paths"];
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 512) return;
  const unique = new Set<string>();
  for (const item of raw) {
    const path = normalizedPath(item, true);
    if (!path) return;
    unique.add(path);
  }
  const paths = [...unique].sort();
  const include = patterns(value["lfs_include"]), exclude = patterns(value["lfs_exclude"]);
  if (!include || !exclude) return;
  const label = description(value["label"], 80), summary = description(value["summary"], 300);
  const revision = profileRevision(id, paths, include.join(","), exclude.join(","));
  return { paths, include, exclude, option: {
    id, revision, pathCount: paths.length, ...(label && { label }), ...(summary && { summary })
  } };
}

async function trackedConfig(root: string, path: string, control: WorktreeOperationControl): Promise<string | undefined> {
  const sparse = await runGit(["config", "--bool", "--get", "core.sparseCheckout"], root, control, { expectedExitCodes: [1] });
  if (sparse.stdout.trim() !== "true") return;
  const tree = await runGit(["ls-tree", "-z", "HEAD", "--", ":(top,literal)" + path], root, control);
  if (!tree.stdout) return;
  const object = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/u.exec(tree.stdout);
  if (!object || object[2] !== path) unsafeConfig();
  const size = Number((await runGit(["cat-file", "-s", object[1]!], root, control)).stdout);
  if (!Number.isSafeInteger(size) || size < 0 || size > maximumBytes) unsafeConfig();
  return (await runGit(["cat-file", "blob", object[1]!], root, control)).stdout;
}

async function readConfig(root: string, path: string, control: WorktreeOperationControl): Promise<Record<string, unknown> | undefined> {
  control.check();
  let text: string | undefined;
  let observed = false;
  try {
    let target = root;
    for (const segment of path.split("/")) {
      target = join(target, segment);
      if ((await lstat(target)).isSymbolicLink()) unsafeConfig();
    }
    const before = await lstat(target, { bigint: true });
    observed = true;
    if (!before.isFile() || before.nlink !== 1n || before.size > maximumBytes || await realpath(target) !== target) unsafeConfig();
    const file = await open(target, "r");
    try {
      const current = await file.stat({ bigint: true });
      if (current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs
        || current.size !== before.size || current.nlink !== 1n) unsafeConfig();
      const bytes = Buffer.alloc(Number(current.size));
      let offset = 0;
      while (offset < bytes.length) {
        control.check();
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) unsafeConfig();
        offset += bytesRead;
      }
      const after = await lstat(target, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs
        || after.size !== before.size || await realpath(target) !== target) unsafeConfig();
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } finally { await file.close(); }
  } catch (error) {
    control.check();
    if (observed || (error as NodeJS.ErrnoException).code !== "ENOENT") unsafeConfig();
    text = await trackedConfig(root, path, control);
  }
  if (text === undefined) return;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { unsafeConfig(); }
  if (!record(parsed) || parsed["schema_version"] !== undefined && parsed["schema_version"] !== 1) unsafeConfig();
  return parsed;
}

async function catalog(root: string, control: WorktreeOperationControl): Promise<{ entries: Map<string, Profile>; defaultProfile?: string }> {
  const config = await readConfig(root, configPath, control);
  const entries = new Map<string, Profile>();
  if (!config) return { entries };
  const definitions = new Map<string, unknown>();
  const merge = (profiles: unknown) => {
    if (profiles === undefined) return;
    if (!record(profiles)) unsafeConfig();
    for (const [id, value] of Object.entries(profiles)) definitions.set(id, value);
  };
  if (config["profiles_file"] !== undefined) {
    const delegated = normalizedPath(config["profiles_file"], false);
    if (!delegated) unsafeConfig();
    merge((await readConfig(root, delegated, control))?.["profiles"]);
  }
  merge(config["profiles"]);
  const excluded = new Set(Array.isArray(config["exclude_profiles"])
    ? config["exclude_profiles"].filter((item): item is string => typeof item === "string").map(item => item.trim()) : []);
  for (const [id, value] of definitions) {
    if (excluded.has(id)) continue;
    const profile = parseProfile(id, value);
    if (profile) entries.set(id, profile);
    if (entries.size === 64) break;
  }
  const preferred = config["default_profile"];
  return { entries, ...(typeof preferred === "string" && entries.has(preferred.trim()) ? { defaultProfile: preferred.trim() } : {}) };
}

export async function listSparseProfiles(root: string, control: WorktreeOperationControl): Promise<WorktreeSparseProfiles> {
  const { entries, defaultProfile } = await catalog(root, control);
  return { profiles: [...entries.values()].map(item => item.option), ...(defaultProfile && { defaultProfile }) };
}

async function readCones(path: string, control: WorktreeOperationControl): Promise<string[]> {
  const output = await runGit(["-c", "core.quotepath=false", "sparse-checkout", "list"], path, control);
  try {
    const paths = output.stdout.split(/\r?\n/u).filter(Boolean).map(line => line.startsWith('"') ? JSON.parse(line) as string : line);
    if (paths.length <= 512 && paths.every(item => normalizedPath(item, true) === item)) return paths;
  } catch { /* Reject unreadable or ambiguous Git paths. */ }
  throw new WorktreeServiceError("SESSION_CONFLICT", "The sparse checkout paths could not be verified.");
}

async function inheritedProfile(root: string, control: WorktreeOperationControl): Promise<Profile | undefined> {
  const setting = async (name: string, bool = false) => (await runGit(
    ["config", ...(bool ? ["--bool"] : []), "--get", name], root, control, { expectedExitCodes: [1] }
  )).stdout.trimEnd();
  if (await setting("core.sparseCheckout", true) !== "true") return;
  if (await setting("core.sparseCheckoutCone", true) !== "true") {
    throw new WorktreeServiceError("REPOSITORY_UNSAFE", "The repository's sparse checkout is not in cone mode.");
  }
  const paths = await readCones(root, control);
  const include = await setting("lfs.fetchinclude"), exclude = await setting("lfs.fetchexclude");
  const revision = profileRevision(inheritedId, paths, include, exclude);
  return { paths, include: include ? include.split(",") : [], exclude: exclude ? exclude.split(",") : [],
    option: { id: inheritedId, revision, pathCount: paths.length } };
}

export async function inheritedSparseSelection(root: string, control: WorktreeOperationControl): Promise<WorktreeSparseProfileSelection | undefined> {
  const profile = await inheritedProfile(root, control);
  if (!profile) return;
  return { id: inheritedId, revision: profile.option.revision };
}

export async function requireSparseProfile(root: string, selected: WorktreeSparseProfileSelection, control: WorktreeOperationControl): Promise<Profile> {
  const profile = selected.id === inheritedId ? await inheritedProfile(root, control) : (await catalog(root, control)).entries.get(selected.id);
  if (!profile || !sameSparseProfile(profile.option, selected)) {
    throw new WorktreeServiceError("SESSION_CONFLICT", "The selected sparse checkout profile is unavailable or changed.");
  }
  return profile;
}

export async function assertSparseCheckout(path: string, selected: WorktreeSparseProfileSelection, control: WorktreeOperationControl): Promise<readonly string[]> {
  const config = await runGit(["config", "--worktree", "--null", "--get-regexp", "^(joko\\.worktreesparse|core\\.sparsecheckout|lfs\\.fetch)"], path, control, { expectedExitCodes: [1] });
  const values = new Map(config.stdout.split("\0").map(pair => {
    const split = pair.indexOf("\n");
    return [pair.slice(0, split).toLowerCase(), pair.slice(split + 1)];
  }));
  const changed = () => new WorktreeServiceError("SESSION_CONFLICT", "The managed sparse checkout no longer matches its lease.");
  if (values.get("joko.worktreesparseprofile") !== selected.id || values.get("joko.worktreesparserevision") !== selected.revision
    || values.get("core.sparsecheckout") !== "true" || values.get("core.sparsecheckoutcone") !== "true") throw changed();
  const paths = await readCones(path, control);
  if (profileRevision(selected.id, paths, values.get("lfs.fetchinclude") ?? "", values.get("lfs.fetchexclude") ?? "") !== selected.revision) throw changed();
  return paths;
}

/** Provision an attached --no-checkout slot before reading any tracked files. */
export async function applySparseProfile(
  path: string, profile: Profile, control: WorktreeOperationControl, onUnconfirmedExit?: GitRunOptions["onUnconfirmedExit"],
  configureOnly = false
): Promise<void> {
  const environment = {
    GIT_TERMINAL_PROMPT: "0",
    ...(profile.include.length === 0 && profile.exclude.includes("*") ? { GIT_LFS_SKIP_SMUDGE: "1" } : {})
  };
  const git = (args: readonly string[], input?: string) => runGit(
    ["-c", "core.longpaths=true", "-c", "maintenance.auto=false", ...args], path, control,
    { environment, ...(onUnconfirmedExit && { onUnconfirmedExit }), ...(input === undefined ? {} : { input }) }
  );
  const set = (key: string, value: string) => git(["config", "--worktree", "--replace-all", key, value]);
  // stdin keeps large profiles below OS command-line limits. Each line is a
  // literal directory name, including spaces, never an option or a shell word.
  const input = profile.paths.map(item => item.startsWith('"') ? JSON.stringify(item) : item).join("\n") + (profile.paths.length ? "\n" : "");
  for (const flags of [["--sparse-index"], ["--no-sparse-index"], []]) {
    try {
      await git(["sparse-checkout", "set", "--cone", ...flags, "--stdin"], input);
    } catch (error) {
      if (flags.length && error instanceof GitCommandError &&
        (error.exitCode === 129 || /unknown option.+sparse-index/iu.test(error.stderr))) continue;
      throw error;
    }
    if (flags[0] === "--sparse-index") await set("advice.sparseIndexExpanded", "false");
    break;
  }
  await set("lfs.fetchinclude", profile.include.join(","));
  await set("lfs.fetchexclude", profile.exclude.join(","));
  await set("joko.worktreeSparseProfile", profile.option.id);
  await set("joko.worktreeSparseRevision", profile.option.revision);
  if (configureOnly) return;
  const head = (await git(["rev-parse", "--verify", "HEAD"])).stdout.trim();
  await git(["read-tree", "-m", "-u", "--no-recurse-submodules", head]);
  await git(["hook", "run", "--ignore-missing", "post-checkout", "--", head, head, "0"]);
  await assertSparseCheckout(path, profile.option, control);
}
