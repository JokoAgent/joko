import { create } from "@bufbuild/protobuf";
import {
  EntityKind, OperationMutationSchema, OperationState, TargetState, WorkspaceKind,
  parseProjectIcon, type ListProjectDirectoriesResponse, type ListReviewedSshProjectDirectoriesResponse,
  type Operation, type ProjectArtworkPreview, type Snapshot, type Target, type WorkspaceDescriptor
} from "@joko/contracts";
import type { PendingOperation } from "./connection-storage";
import { reviewedProjectDirectories, validProjectBrowsePath, type ReviewedProjectDirectory as MobileProjectDirectory,
  type ProjectCreationClient, type ProjectCreationReceipt, type ProjectDirectoryReview as MobileProjectReview } from "@joko/connection-transport";
export { readProjectDirectoryReview as readMobileProjectReview, projectPathKey } from "@joko/connection-transport";
export type { MobileProjectDirectory, MobileProjectReview };

export interface MobileProjectCreationApi extends Pick<ProjectCreationClient, "review" | "list" | "cancel" | "dismiss" | "read"> {
  readonly ownerKey: string;
  readonly pendingIds: readonly string[];
  readonly browse?: MobileProjectApi["browse"];
  submit(draft: Parameters<ProjectCreationClient["submit"]>[1], review: Parameters<ProjectCreationClient["submit"]>[2],
    signal: AbortSignal): Promise<{ operationId: string; receipt: ProjectCreationReceipt }>;
}

export interface MobileProjectPatch {
  readonly displayName?: string;
  readonly projectIcon?: string;
  readonly projectNotificationsMuted?: boolean;
  readonly directoryChange?: { readonly review: MobileProjectReview; readonly next: readonly MobileProjectDirectory[] };
}

export interface MobileProjectApi {
  readonly ownerKey: string;
  readonly target: Target;
  readonly workspace: WorkspaceDescriptor;
  readonly pending: boolean;
  readonly artwork?: (online: boolean, signal: AbortSignal) => Promise<ProjectArtworkPreview>;
  readonly review?: (signal: AbortSignal) => Promise<MobileProjectReview>;
  readonly browse?: (path: string, signal: AbortSignal, review?: MobileProjectReview) => Promise<ListProjectDirectoriesResponse | ListReviewedSshProjectDirectoriesResponse>;
  save(patch: MobileProjectPatch, signal: AbortSignal): Promise<"saved" | "pending" | "refresh" | "changed">;
}

/** Omit Session and Worker directories from project lists and project search. */
export function registeredProjectWorkspaces(owner: Snapshot | undefined): WorkspaceDescriptor[] {
  if (!owner) return [];
  const roots = new Map(owner.targets.map(target => [target.targetId, target.workspaceId]));
  return owner.workspaces.filter(row => row.workspaceId && row.workspaceId === roots.get(row.targetId));
}

export function editableProject(owner: Snapshot | undefined, targetId: string) {
  const targets = owner?.targets.filter(row => row.targetId === targetId);
  const target = targets?.length === 1 ? targets[0] : undefined;
  const revision = target?.version?.revision?.value;
  if (!target || !targetId || !revision || revision < 1n || !target.workspaceId || target.projectNotificationsMuted === undefined
    || target.state !== TargetState.ACTIVE) return;
  const workspaces = owner?.workspaces.filter(row => row.kind === WorkspaceKind.USER_PROJECT
    && row.targetId === targetId && row.workspaceId === target.workspaceId);
  const workspace = workspaces?.length === 1 ? workspaces[0] : undefined;
  if (workspace) return { target, workspace, revision };
}

export function readMobileDirectoryPage(listing: ListProjectDirectoriesResponse): ListProjectDirectoriesResponse {
  const { path, parentPath } = listing;
  if (listing.sshReviewKey !== undefined || listing.$unknown?.length || !validProjectBrowsePath(path) || !validProjectBrowsePath(parentPath) || listing.directories.length > 200) {
    throw new Error("Invalid project directory page.");
  }
  const separator = path.startsWith("/") ? "/" : "\\";
  const prefix = path.endsWith(separator) ? path : path + separator;
  const valid = listing.directories.filter(row => !row.$unknown?.length && row.name && !row.name.includes(separator)
    && row.path === prefix + row.name && validProjectBrowsePath(row.path));
  return { ...listing, directories: valid, truncated: listing.truncated || valid.length !== listing.directories.length };
}

export function projectDirectoryLocation(target: Target) {
  const location = target.location?.kind;
  if (location?.case === "serviceNode" && target.projectDirectoryReviewAvailable && !target.sshProjectDirectoryReviewAvailable) return location;
  if (location?.case === "sshHost" && target.sshProjectDirectoryReviewAvailable && !target.projectDirectoryReviewAvailable) return location;
  return undefined;
}

export function requireProjectDirectoryLocation(target: Target, review: MobileProjectReview) {
  const location = projectDirectoryLocation(target);
  if (!location || (location.case === "sshHost" ? !review.ssh || location.value.hostId !== review.ssh.hostId
    || location.value.hostTargetId !== review.ssh.hostTargetId || location.value.workspaceRootDisplay !== review.ssh.workspaceRoot : !!review.ssh)) {
    throw new Error("The project location changed.");
  }
  return review;
}

export function mobileProjectMutation(target: Target, patch: MobileProjectPatch) {
  const { targetId, version } = target;
  const name = patch.displayName?.trim();
  const { projectIcon, projectNotificationsMuted, directoryChange } = patch;
  if (!targetId || !version?.revision?.value || target.projectNotificationsMuted === undefined
    || name !== undefined && (!name || name.length > 80 || /[\p{C}\p{Zl}\p{Zp}]/u.test(name))
    || projectIcon && !parseProjectIcon(projectIcon)
    || [name, projectIcon, projectNotificationsMuted, directoryChange].every(field => field === undefined)) {
    throw new Error("Review the project name and icon.");
  }
  let projectDirectories;
  if (directoryChange) {
    const { review, next } = directoryChange;
    requireProjectDirectoryLocation(target, review);
    projectDirectories = reviewedProjectDirectories(review, next);
  }
  return create(OperationMutationSchema, {
    preconditions: [{ entity: { kind: EntityKind.TARGET, id: targetId }, expectedRevision: version.revision }],
    payload: { case: "updateTarget", value: { targetId, displayName: name, projectIcon, projectNotificationsMuted, projectDirectories } }
  });
}

export function matchesProjectReceipt(operation: Operation, pending: PendingOperation) {
  const mutation = operation.mutation, request = mutation?.payload;
  const guard = mutation?.preconditions[0];
  const result = operation.result?.payload;
  return !!pending.targetId && !!pending.projectRevision && !pending.taskJoinId
    && operation.operationId === pending.operationId && operation.connectionId === pending.connectionId
    && request?.case === "updateTarget" && request.value.targetId === pending.targetId && !request.value.location
    && request.value.pinned === undefined && mutation?.preconditions.length === 1
    && guard?.entity?.kind === EntityKind.TARGET && guard.entity.id === pending.targetId
    && guard.expectedRevision?.value.toString() === pending.projectRevision
    && (operation.state !== OperationState.SUCCEEDED || result?.case === "target" && result.value.targetId === pending.targetId);
}
