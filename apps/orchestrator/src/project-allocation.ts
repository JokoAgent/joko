import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { create } from "@bufbuild/protobuf";
import { projectCreationFolder, TaskControlPeerProjectQuerySchema, type ProjectRepository } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import { assertEmptyCloneDirectory, cloneProjectRepository, ProjectCloneError, type ProjectCloneProgress } from "@joko/worktree";
import { canonicalProjectDirectory, projectRootConflicts } from "./project-directory-review.js";
import { projectPage } from "./session-helper-projects.js";

interface Request {
  store: OperationalStore;
  path?: string;
  parentPath?: string;
  name?: string;
  repository?: ProjectRepository;
  check(): void;
  redact(text: string): string;
}

const changed = () => new ProjectCloneError("changed");

function available(request: Request, path: string, privateRoot: string | undefined) {
  if (!canonicalProjectDirectory(path, request.redact) || process.platform !== "win32" && path.includes("\\")
    || projectRootConflicts(request.store, privateRoot, [path])) throw changed();
  for (const row of request.store.listTargets()) {
    if (!row.descriptor.remoteWorkspace && relative(row.descriptor.workspaceRoot, path) === "") throw changed();
  }
}

function identityOf(entry: import("node:fs").BigIntStats) {
  if (!entry.isDirectory() || !entry.ino || entry.isSymbolicLink()) throw changed();
  return [entry.dev, entry.ino, entry.birthtimeNs].join(":");
}

async function identity(path: string) {
  const entry = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw changed();
    return undefined;
  });
  if (!entry) return undefined;
  if (await realpath(path).catch(() => undefined) !== path) throw changed();
  return identityOf(entry);
}

function requireIdentity(path: string, expected: string | undefined) {
  if (!expected || identityOf(lstatSync(path, { bigint: true })) !== expected || realpathSync.native(path) !== path) throw changed();
}

export interface ProjectAllocation {
  readonly path: string;
  readonly requestedPath: string;
  readonly requestedPathIsDirectory: boolean;
  readonly original?: string;
  readonly parent?: string;
  readonly grandparent?: string;
}

/** Resolve folder collisions before review. No directory is created by a read. */
export async function inspectProjectAllocation(request: Request, privateRoot: string | undefined): Promise<ProjectAllocation> {
  request.check();
  if (request.path !== undefined) {
    available(request, request.path, privateRoot);
    const original = await identity(request.path);
    if (!original || request.parentPath !== undefined) throw changed();
    if (request.repository) await assertEmptyCloneDirectory(request.path);
    request.check();
    return { path: request.path, original, requestedPath: request.path, requestedPathIsDirectory: true };
  }
  const projectsRoot = request.parentPath ?? (await projectPage(request.store,
    create(TaskControlPeerProjectQuerySchema, { limit: 1 }), request.check)).projectsRoot;
  if (!canonicalProjectDirectory(projectsRoot, request.redact)) throw changed();
  const base = projectCreationFolder(request.name || request.repository?.name || "Project");
  const requestedPath = join(projectsRoot, base);
  if (projectRootConflicts(request.store, privateRoot, [requestedPath])) throw changed();
  const parent = await identity(projectsRoot);
  const grandparent = parent === undefined && !request.parentPath ? await identity(dirname(projectsRoot)) : undefined;
  if (!parent && !grandparent) throw changed();
  let requestedPathIsDirectory = false;
  for (let suffix = 1; suffix <= 1000; suffix++) {
    request.check();
    const tail = suffix === 1 ? "" : "-" + suffix;
    const path = join(projectsRoot, projectCreationFolder(base.slice(0, 80 - tail.length)) + tail);
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw changed();
      return undefined;
    });
    if (entry) {
      if (suffix === 1) requestedPathIsDirectory = entry.isDirectory() && !entry.isSymbolicLink();
      continue;
    }
    request.check();
    available(request, path, privateRoot);
    return { path, requestedPath, requestedPathIsDirectory, parent, grandparent };
  }
  throw changed();
}

async function releaseEmptyDirectory(path: string, original: string | undefined) {
  if (original && await identity(path).catch(() => undefined) === original) await rmdir(path).catch(() => {});
}

/** Reserve only the reviewed path. Even on cancellation, never recursively
 * remove checkout contents or any directory supplied by the user. */
export async function withProjectAllocation<T>(
  request: Request & { signal: AbortSignal; shallow?: boolean },
  privateRoot: string | undefined,
  allocation: ProjectAllocation,
  register: (verify: () => void) => Promise<T>,
  progress?: (value: ProjectCloneProgress) => void
) {
  const { path, original, parent, grandparent } = allocation;
  let owned: string | undefined, ownedParent: string | undefined;
  const check = () => {
    request.signal.throwIfAborted();
    request.check();
    available(request, path, privateRoot);
  };
  const verify = () => {
    check();
    requireIdentity(path, original ?? owned);
  };
  try {
    check();
    if (!original) {
      const root = dirname(path);
      if (!parent) {
        requireIdentity(dirname(root), grandparent);
        await mkdir(root);
        ownedParent = await identity(root);
      }
      check();
      requireIdentity(root, parent ?? ownedParent);
      await mkdir(path);
      owned = await identity(path);
    }
    verify();
    if (request.repository) {
      await cloneProjectRepository({ directory: path, url: request.repository.url, signal: request.signal, shallow: request.shallow, assertCurrent: verify, progress });
      verify();
    }
    return await register(verify);
  } catch (error) {
    if (!(error instanceof ProjectCloneError && error.exitUnconfirmed)) {
      await releaseEmptyDirectory(path, owned);
      await releaseEmptyDirectory(dirname(path), ownedParent);
    }
    throw error;
  }
}
