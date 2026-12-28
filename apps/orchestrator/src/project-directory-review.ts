import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Code, ConnectError } from "@connectrpc/connect";
import { capabilityNames, ExtraDirectoryAccess, extraDirectoryAccessMode, supportedExtraDirectoryAccessModes,
  type ProjectDirectoryReplacement } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import { operationBodyHash, type ConnectionRecord, type OperationalStore, type StoredTarget } from "@joko/store";

import type { ConnectServiceDependencies } from "./connect-services.js";
import type { ProjectDirectoryInput } from "./extra-directory-manager.js";
import { localProjectKey, visibleProject } from "./session-helper-projects.js";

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
  return path.length <= 4096 && path.trim() === path && !/[\p{C}\p{Zl}\p{Zp}]/u.test(path)
    && !containsRecognizedCredential(path) && redact(path) === path
    && isAbsolute(path) && resolve(path) === path && dirname(path) !== path
    && (process.platform !== "win32" || /^[a-z]:\\/iu.test(path) && !path.slice(2).includes(":"));
}

export function projectDirectoryReview(deps: Dependencies, connection: ConnectionRecord, target: StoredTarget) {
  const { store, sessionHost } = deps;
  const { id, backendId, trusted } = target.descriptor;
  if (!visibleProject(target, true)) throw new ConnectError("Choose a local project.", Code.PermissionDenied);
  const { stamp, records } = sessionHost.extraDirectories.projectSnapshot(id);
  const backend = store.getBackend(backendId);
  const canAdd = trusted && supportedExtraDirectoryAccessModes(
    backend.descriptor.capabilities.get(capabilityNames.workspaceExtraDirs)).includes("read_write");
  const runtimeRefreshPending = !!store.findSetting("target", id, projectDirectoryRefresh);
  const reviewKey = operationBodyHash({ targetId: id, stamp, connection: connection.id, backendId, canAdd });
  const directories = records.map(record => ({
    serverPath: record.path,
    access: record.access === "read_only" ? ExtraDirectoryAccess.READ_ONLY : ExtraDirectoryAccess.READ_WRITE
  }));
  return { reviewKey, canAdd, directories, runtimeRefreshPending };
}

export async function prepareReviewedDirectories(deps: Dependencies, connection: ConnectionRecord, target: StoredTarget,
  request: ProjectDirectoryReplacement) {
  const { store, sessionHost, credentials } = deps;
  const id = target.descriptor.id;
  const { stamp, records } = sessionHost.extraDirectories.projectSnapshot(id);
  if (!request.reviewKey || request.$unknown?.length || request.directories.length > 10) throw invalid();
  const added: string[] = [];
  const seen = new Set([localProjectKey(target.descriptor.workspaceRoot)]);
  const check = () => {
    deps.connections.fence(connection);
    const current = store.getTarget(id);
    if (current.revision !== target.revision) throw changed();
    const review = projectDirectoryReview(deps, connection, current);
    if (request.reviewKey !== review.reviewKey) throw changed();
    if (added.length && (!review.canAdd || projectRootConflicts(store, deps.privateRoot, added))) {
      throw new ConnectError("This project cannot add the selected directories.", Code.PermissionDenied);
    }
  };
  check();
  const next = request.directories.map<ProjectDirectoryInput>(row => {
    const path = row.serverPath, access = extraDirectoryAccessMode(row.access);
    if (row.$unknown?.length || !access || !canonicalProjectDirectory(path, text => credentials?.redactText(text) ?? text)) throw invalid();
    const key = localProjectKey(path);
    if (seen.has(key)) throw invalid();
    seen.add(key);
    const previous = records.find(record => localProjectKey(record.path) === key);
    if (previous ? previous.access !== access || previous.path !== path : access !== "read_write") throw invalid();
    if (!previous) added.push(path);
    return { path, access };
  });
  check();
  if (projectDirectoriesOverlap(target.descriptor.workspaceRoot, next)) throw invalid();
  const replace = await sessionHost.extraDirectories.prepareProjectReplacement(id, stamp, next, check)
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
