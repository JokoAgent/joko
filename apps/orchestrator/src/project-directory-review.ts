import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Code, ConnectError } from "@connectrpc/connect";
import { capabilityNames, ExtraDirectoryAccess, extraDirectoryAccessMode, supportedExtraDirectoryAccessModes,
  type ProjectDirectoryReplacement } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import { operationBodyHash, type ConnectionRecord, type OperationalStore, type StoredTarget } from "@joko/store";

import type { ConnectServiceDependencies } from "./connect-services.js";
import type { ProjectDirectoryInput } from "./extra-directory-manager.js";
import { localProjectKey, visibleProject } from "./session-helper-projects.js";
import { canonicalSshDirectory, sshDirectoriesOverlap } from "./ssh-project-directories.js";

export const projectDirectoryRefresh = "project.directory_refresh";
type Dependencies = Pick<ConnectServiceDependencies, "store" | "sessionHost" | "connections" | "credentials" | "privateRoot">;
const changed = () => new ConnectError("Review the current project directories and try again.", Code.Aborted);
const invalid = () => new ConnectError("Use distinct canonical project directories. Keep existing access unchanged.", Code.InvalidArgument);

function within(path: string, root: string): boolean {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

export function projectDirectoriesOverlap(root: string, entries: readonly ProjectDirectoryInput[]) {
  const paths = [root, ...entries.map(row => row.path)];
  return paths.some((path, index) => paths.slice(0, index).some(other => within(path, other) || within(other, path)));
}

export function projectRootConflicts(store: OperationalStore, privateRoot: string | undefined, paths: readonly string[]) {
  if (!paths.length) return false;
  const protectedRoots = [
    ...(privateRoot ? [privateRoot] : []),
    ...store.listTargets().filter(row => !row.descriptor.remoteWorkspace && !visibleProject(row, true))
      .map(row => row.descriptor.workspaceRoot),
    ...store.listSessions({ includeArchived: true }).flatMap(({ descriptor }) =>
      descriptor.worktree && !descriptor.worktree.remote ? [descriptor.worktree.path] : [])
  ];
  return paths.some(path => protectedRoots.some(root => isAbsolute(root) && (within(path, root) || within(root, path))));
}

export function canonicalProjectDirectory(path: string, redact: (text: string) => string) {
  return path.trim() === path && canonicalProjectRoot(path, redact);
}

export function canonicalProjectRoot(path: string, redact: (text: string) => string) {
  return path.length <= 4096 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(path)
    && !containsRecognizedCredential(path) && redact(path) === path
    && isAbsolute(path) && resolve(path) === path && dirname(path) !== path
    && (process.platform !== "win32" || /^[a-z]:\\/iu.test(path) && !path.slice(2).includes(":")
      && path.split("\\").every(part => part === part.trimEnd()));
}

export function projectDirectoryRules(ssh: boolean) {
  return ssh ? { key: (path: string) => path, canonical: canonicalSshDirectory, overlap: sshDirectoriesOverlap }
    : { key: localProjectKey, canonical: canonicalProjectDirectory, overlap: projectDirectoriesOverlap };
}

export function projectDirectoryReview(deps: Dependencies, connection: ConnectionRecord, target: StoredTarget) {
  const { store, sessionHost } = deps;
  const { id, backendId, trusted } = target.descriptor;
  if (!visibleProject(target, true, !!sessionHost.extraDirectories.ssh)) throw new ConnectError("Choose a registered project.", Code.PermissionDenied);
  const { stamp, records, canAdd: available } = sessionHost.extraDirectories.projectSnapshot(id);
  const backend = store.getBackend(backendId);
  const canAdd = trusted && available && supportedExtraDirectoryAccessModes(
    backend.descriptor.capabilities.get(capabilityNames.workspaceExtraDirs)).includes("read_write");
  const runtimeRefreshPending = !!store.findSetting("target", id, projectDirectoryRefresh);
  const reviewKey = operationBodyHash({ targetId: id, stamp, connection: connection.id, backendId, canAdd });
  const directories = records.map(record => ({
    serverPath: record.path,
    access: record.access === "read_only" ? ExtraDirectoryAccess.READ_ONLY : ExtraDirectoryAccess.READ_WRITE
  }));
  const binding = target.descriptor.remoteWorkspace;
  return { reviewKey, canAdd, directories, runtimeRefreshPending, ...(binding?.kind === "ssh" && {
    sshLocation: { hostTargetId: binding.hostTargetId, hostId: binding.hostId, workspaceRootDisplay: binding.workspaceRoot }
  }) };
}

export async function listReviewedSshDirectories(deps: Dependencies, connection: ConnectionRecord,
  request: import("@joko/contracts").ListReviewedSshProjectDirectoriesRequest, signal: AbortSignal) {
  const ssh = deps.sessionHost.extraDirectories.ssh;
  const target = deps.store.findTarget(request.targetId);
  const binding = target?.descriptor.remoteWorkspace;
  if (!ssh || !target || binding?.kind !== "ssh" || request.$unknown?.length || !request.reviewKey
    || !request.expectedRevision || request.expectedRevision.$unknown?.length) throw changed();
  const check = () => {
    signal.throwIfAborted();
    deps.connections.fence(connection);
    const current = deps.store.findTarget(request.targetId);
    if (!current || current.revision !== request.expectedRevision?.value) throw changed();
    const review = projectDirectoryReview(deps, connection, current);
    if (!review.canAdd || review.reviewKey !== request.reviewKey) throw changed();
  };
  check();
  const safe = (path: string) => path === "/" || canonicalSshDirectory(path, text => deps.credentials?.redactText(text) ?? text);
  if (request.path && !safe(request.path)) throw invalid();
  const listing = await ssh.browse(binding, request.path, signal, check);
  check();
  if (!safe(listing.path) || !safe(listing.parentPath)) throw invalid();
  const directories = listing.directories.filter(row => safe(row.path)
    && row.path === (listing.path === "/" ? "/" : listing.path + "/") + row.name);
  return { ...listing, directories, truncated: listing.truncated || directories.length < listing.directories.length, sshReviewKey: request.reviewKey };
}

export async function prepareReviewedDirectories(deps: Dependencies, connection: ConnectionRecord, target: StoredTarget,
  request: ProjectDirectoryReplacement, signal?: AbortSignal) {
  const { store, sessionHost, credentials } = deps;
  const id = target.descriptor.id;
  const { stamp, records } = sessionHost.extraDirectories.projectSnapshot(id);
  if (!request.reviewKey || request.$unknown?.length || request.directories.length > 10) throw invalid();
  const added: string[] = [];
  const ssh = target.descriptor.remoteWorkspace?.kind === "ssh";
  const root = target.descriptor.remoteWorkspace?.workspaceRoot ?? target.descriptor.workspaceRoot;
  const rules = projectDirectoryRules(ssh);
  const seen = new Set([rules.key(root)]);
  const check = () => {
    deps.connections.fence(connection);
    const current = store.getTarget(id);
    if (current.revision !== target.revision) throw changed();
    const review = projectDirectoryReview(deps, connection, current);
    if (request.reviewKey !== review.reviewKey) throw changed();
    if (added.length && (!review.canAdd || !ssh && projectRootConflicts(store, deps.privateRoot, added))) {
      throw new ConnectError("This project cannot add the selected directories.", Code.PermissionDenied);
    }
  };
  check();
  const next = request.directories.map<ProjectDirectoryInput>(row => {
    const path = row.serverPath, access = extraDirectoryAccessMode(row.access);
    if (row.$unknown?.length || !access || !rules.canonical(path, text => credentials?.redactText(text) ?? text)) throw invalid();
    const key = rules.key(path);
    if (seen.has(key)) throw invalid();
    seen.add(key);
    const previous = records.find(record => rules.key(record.path) === key);
    if (previous ? previous.access !== access || previous.path !== path : access !== "read_write") throw invalid();
    if (!previous) added.push(path);
    return { path, access };
  });
  check();
  if (rules.overlap(root, next)) throw invalid();
  const replace = await sessionHost.extraDirectories.prepareProjectReplacement(id, stamp, next, check, signal)
    .catch(() => { check(); throw invalid(); });
  check();
  return (operationId: string) => {
    check();
    const modified = replace();
    if (modified || store.findSetting("target", id, projectDirectoryRefresh)) {
      store.setSetting("target", id, projectDirectoryRefresh, operationId);
    }
  };
}

// A saved grant is authoritative even when a live Backend cannot refresh.
// Retrying the same receipt may retry that refresh, never repeat a grant.
export async function refreshReviewedDirectories(deps: Pick<Dependencies, "sessionHost" | "store">, id: string, operationId: string) {
  const pending = () => deps.store.findSetting("target", id, projectDirectoryRefresh)?.value === operationId;
  if (!pending()) return;
  try {
    await deps.sessionHost.refreshTargetExtraDirectories(id);
    if (pending()) deps.store.deleteSetting("target", id, projectDirectoryRefresh);
  } catch { /* The same marker is returned by GetProjectDirectoryReview. */ }
}
