import { lstatSync, realpathSync } from "node:fs";
import { lstat, stat, realpath } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { nodeProjectHomeDirectorySuffix } from "@joko/contracts";
import type { PartnerWorkbenchLocalProjectIdentity, PartnerWorkbenchProject } from "@joko/core";

export class PartnerWorkbenchProjectError extends Error {
  constructor(readonly code: "PROJECT_PATH_INVALID" | "PROJECT_UNAVAILABLE", message: string) {
    super(message);
    this.name = "PartnerWorkbenchProjectError";
  }
}

export interface PartnerWorkbenchProjectEnvironment {
  readonly homeDirectory: string;
  readonly managedDataDirectory: string;
  readonly caseInsensitive: boolean;
}

/** A project grant admits a specific existing directory. Both its literal and
 * resolved identities must stay outside the host's protected data scopes. */
export async function checkPartnerWorkbenchProject(raw: string, env: PartnerWorkbenchProjectEnvironment): Promise<string> {
  return (await inspectPartnerWorkbenchProject(raw, env)).path;
}

export async function inspectPartnerWorkbenchProject(raw: string, env: PartnerWorkbenchProjectEnvironment): Promise<{
  readonly path: string;
  readonly identity: PartnerWorkbenchLocalProjectIdentity;
}> {
  const expanded = expandProjectPath(raw, env.homeDirectory);
  if (!isAbsolute(expanded)) throw new PartnerWorkbenchProjectError("PROJECT_PATH_INVALID", "An absolute project directory is required.");
  const path = resolve(expanded);
  let identity: PartnerWorkbenchLocalProjectIdentity;
  try {
    const before = await stat(path, { bigint: true });
    const root = await realpath(path);
    const metadata = await lstat(root, { bigint: true });
    if (!before.isDirectory() || !metadata.isDirectory() || metadata.dev !== before.dev || metadata.ino !== before.ino) {
      throw new Error("The project directory changed.");
    }
    identity = { root, device: metadata.dev.toString(), inode: metadata.ino.toString() };
  } catch {
    throw new PartnerWorkbenchProjectError("PROJECT_UNAVAILABLE", "The project directory is unavailable.");
  }
  const home = resolve(env.homeDirectory);
  const data = resolve(env.managedDataDirectory);
  const [actualHome, actualData] = await Promise.all([realpath(home).catch(() => home), realpath(data).catch(() => data)]);
  for (const candidate of [path, identity.root]) {
    if (parse(candidate).root === candidate || same(candidate, home, env.caseInsensitive) || same(candidate, actualHome, env.caseInsensitive)) {
      throw new PartnerWorkbenchProjectError("PROJECT_PATH_INVALID", "Choose a specific project instead of a disk root or home directory.");
    }
    if (inside(candidate, data, env.caseInsensitive) || inside(candidate, actualData, env.caseInsensitive)) {
      throw new PartnerWorkbenchProjectError("PROJECT_PATH_INVALID", "Managed application data cannot be granted as a project.");
    }
  }
  return { path, identity };
}

export function currentPartnerWorkbenchProjectRoot(project: Pick<PartnerWorkbenchProject, "path" | "localIdentity">, caseInsensitive: boolean): string | undefined {
  try {
    const root = realpathSync(project.path);
    const approved = project.localIdentity;
    // A legacy path carries no authority for a different resolved directory.
    if (approved ? !same(root, approved.root, caseInsensitive) : root !== project.path) return undefined;
    const metadata = lstatSync(root, { bigint: true });
    if (!metadata.isDirectory() || (approved && (metadata.dev.toString() !== approved.device
      || metadata.ino.toString() !== approved.inode))) return undefined;
    return root;
  } catch { return undefined; }
}

export async function findPartnerWorkbenchProject(
  raw: string,
  projects: readonly PartnerWorkbenchProject[],
  env: Pick<PartnerWorkbenchProjectEnvironment, "homeDirectory" | "caseInsensitive">
): Promise<string | undefined> {
  const expanded = expandProjectPath(raw, env.homeDirectory);
  if (!isAbsolute(expanded)) return undefined;
  const path = resolve(expanded);
  const literal = projects.find((project) => same(resolve(project.path), path, env.caseInsensitive));
  if (literal !== undefined) return literal.path;
  const actual = await realpath(path).catch(() => undefined);
  if (actual === undefined) return undefined;
  for (const project of projects) {
    const actualProject = currentPartnerWorkbenchProjectRoot(project, env.caseInsensitive);
    if (actualProject !== undefined && same(actualProject, actual, env.caseInsensitive)) return project.path;
  }
  return undefined;
}

/** Select the deepest explicitly granted project, using directory boundaries. */
export function partnerWorkbenchProjectForDirectory(directory: string, projects: readonly string[], caseInsensitive: boolean): string | undefined {
  if (!isAbsolute(directory)) return undefined;
  const normalized = resolve(directory);
  return [...projects].sort((left, right) => right.length - left.length)
    .find((project) => inside(normalized, resolve(project), caseInsensitive));
}

export function validatePartnerWorkbenchReference(ref: string, projects: readonly string[], caseInsensitive: boolean): string | undefined {
  const value = /^https:\/\//iu.test(ref.trim()) ? ref.trim() : ref;
  if (!value || value.length > 2_000 || /[\u0000-\u001f\u007f]/u.test(ref)
    || process.platform === "win32" && value !== value.trim()) return undefined;
  if (/^https:\/\//iu.test(value)) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined;
    } catch { return undefined; }
  }
  return partnerWorkbenchProjectForDirectory(value, projects, caseInsensitive) === undefined ? undefined : resolve(value);
}

function expandProjectPath(raw: string, home: string): string {
  const windows = process.platform === "win32";
  if (!raw.trim() || windows && raw !== raw.trim() || raw.length > 32_768 || /[\u0000-\u001f\u007f]/u.test(raw))
    throw new PartnerWorkbenchProjectError("PROJECT_PATH_INVALID", "A valid project directory is required.");
  const suffix = nodeProjectHomeDirectorySuffix(raw, windows);
  return suffix === undefined ? raw : join(home, suffix);
}
function same(left: string, right: string, insensitive: boolean): boolean { return insensitive ? left.toLowerCase() === right.toLowerCase() : left === right; }
function inside(child: string, parent: string, insensitive: boolean): boolean {
  const part = relative(insensitive ? parent.toLowerCase() : parent, insensitive ? child.toLowerCase() : child);
  return part === "" || part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
}
