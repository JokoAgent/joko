import { basename, dirname } from "node:path";
import { Code, ConnectError } from "@connectrpc/connect";
import { capabilityNames, extraDirectoryAccessMode, parseProjectRepository, projectDirectoryLabel, supportedExtraDirectoryAccessModes,
  type ProjectCreationDraft } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import { operationBodyHash, type ConnectionRecord } from "@joko/store";
import { ProjectCloneError } from "@joko/worktree";
import type { ConnectServiceDependencies } from "./connect-services.js";
import type { ProjectDirectoryInput } from "./extra-directory-manager.js";
import { inspectProjectAllocation } from "./project-allocation.js";
import { canonicalProjectDirectory, projectDirectoriesOverlap, projectRootConflicts } from "./project-directory-review.js";
import { prepareProjectIcon } from "./project-profile.js";

export type CreationServices = Pick<ConnectServiceDependencies, "store" | "sessionHost" | "credentials" | "privateRoot" | "connections" | "workspaceService">;

const invalid = () => new ConnectError("Review the project name, source and directories.", Code.InvalidArgument);
export const creationChanged = () => new ConnectError("Review the project and directory choices again.", Code.FailedPrecondition);

/** Bind the review to the actual folder identities and Backend, not just
 * strings from the creation form. Never allocate, register or connect here. */
export async function inspectCreation(services: CreationServices, connection: ConnectionRecord,
  draft: ProjectCreationDraft | undefined, signal: AbortSignal) {
  const { store, privateRoot } = services;
  const redact = (text: string) => services.credentials?.redactText(text) ?? text;
  if (!draft || draft.$unknown?.length || !draft.backendId.trim() || draft.displayName.trim() !== draft.displayName
    || draft.displayName.length > 80 || /[\p{C}\p{Zl}\p{Zp}]/u.test(draft.displayName)
    || containsRecognizedCredential(draft.displayName) || redact(draft.displayName) !== draft.displayName
    || draft.directories.length > 10 || draft.serverPath && draft.parentPath
    || (draft.shallow || draft.replaceImportOperationId) && !draft.repositoryUrl
    || draft.repositoryUrl.length > 4096 || draft.replaceImportOperationId.length > 512) throw invalid();
  const repository = draft.repositoryUrl ? parseProjectRepository(draft.repositoryUrl) : undefined;
  if (draft.repositoryUrl && (!repository || containsRecognizedCredential(draft.repositoryUrl)
    || containsRecognizedCredential(repository.url) || redact(repository.url) !== repository.url)) throw invalid();
  const backend = store.getBackend(draft.backendId);
  const modes = supportedExtraDirectoryAccessModes(backend.descriptor.capabilities.get(capabilityNames.workspaceExtraDirs));
  const directories = draft.directories.map<ProjectDirectoryInput>(item => {
    const access = extraDirectoryAccessMode(item.access);
    if (!access || !modes.includes(access) || item.$unknown?.length || !canonicalProjectDirectory(item.serverPath, redact)) throw invalid();
    return { path: item.serverPath, access };
  });
  const paths = directories.map(row => row.path);
  const check = () => {
    signal.throwIfAborted();
    services.connections.fence(connection);
    if (store.getBackend(draft.backendId).revision !== backend.revision || projectRootConflicts(store, privateRoot, paths)) throw creationChanged();
  };
  check();
  const request = { store, path: draft.serverPath || undefined, parentPath: draft.parentPath || undefined,
    name: draft.displayName || undefined, repository, redact, check };
  const allocation = await inspectProjectAllocation(request, privateRoot).catch(error => {
    check();
    if (error instanceof ProjectCloneError && error.reason === "directory_not_empty") {
      throw new ConnectError("Choose an empty directory for cloning.", Code.FailedPrecondition);
    }
    throw creationChanged();
  });
  if (projectDirectoriesOverlap(allocation.path, directories)) throw invalid();
  const grants = directories.length ? await services.sessionHost.extraDirectories
    .prepareInitialProjectDirectories(allocation.path, directories, check).catch(() => { check(); throw creationChanged(); }) : undefined;
  const projectIcon = await prepareProjectIcon(draft.projectIcon);
  const verify = () => {
    check();
    try { grants?.verify(); } catch { throw creationChanged(); }
  };
  verify();
  const reviewKey = operationBodyHash({ owner: connection.id, backend: backend.revision.toString(), draft, allocation, grants: grants?.stamp });
  const displayName = draft.displayName || projectDirectoryLabel(basename(allocation.path));
  const review = {
    reviewKey, displayName, serverPath: allocation.path, requestedPath: allocation.requestedPath,
    existingDirectory: !!allocation.original, requestedPathIsDirectory: allocation.requestedPathIsDirectory,
    projectsRoot: dirname(allocation.path), repositoryUrl: repository?.url ?? ""
  };
  return { request, draft, allocation, review, verify, grants, patch: { projectIcon, projectNotificationsMuted: draft.projectNotificationsMuted } };
}

export type ReviewedCreation = Awaited<ReturnType<typeof inspectCreation>>;
