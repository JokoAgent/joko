import { create } from "@bufbuild/protobuf";
import {
  EntityKind, ExtraDirectoryAccess, OperationMutationSchema, OperationState, TargetState, WorkspaceKind,
  parseProjectIcon, type GetProjectDirectoryReviewResponse, type ListProjectDirectoriesResponse,
  type Operation, type ProjectArtworkPreview, type Snapshot, type Target, type WorkspaceDescriptor
} from "@joko/contracts";
import type { PendingOperation } from "./connection-storage";
import type { ProjectCreationClient, ProjectCreationReceipt } from "@joko/connection-transport";

export interface MobileProjectCreationApi extends Pick<ProjectCreationClient, "review" | "list" | "cancel" | "dismiss" | "read"> {
  readonly ownerKey: string;
  readonly pendingIds: readonly string[];
  readonly browse?: MobileProjectApi["browse"];
  submit(draft: Parameters<ProjectCreationClient["submit"]>[1], review: Parameters<ProjectCreationClient["submit"]>[2],
    signal: AbortSignal): Promise<{ operationId: string; receipt: ProjectCreationReceipt }>;
}

export interface MobileProjectDirectory {
  readonly serverPath: string;
  readonly access: ExtraDirectoryAccess.READ_ONLY | ExtraDirectoryAccess.READ_WRITE;
}

export interface MobileProjectReview {
  readonly reviewKey: string;
  readonly directories: readonly MobileProjectDirectory[];
  readonly canAdd: boolean;
  readonly runtimeRefreshPending: boolean;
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
  readonly browse?: (path: string, signal: AbortSignal) => Promise<ListProjectDirectoriesResponse>;
  save(patch: MobileProjectPatch, signal: AbortSignal): Promise<"saved" | "pending" | "refresh" | "changed">;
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

function validPath(value: string) {
  return !!value && value.length <= 4096 && value.trim() === value && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
    && /^(?:\/|[a-z]:\\)/iu.test(value) && !value.split(/[\\/]/u).some(part => part === "." || part === "..");
}

export function projectPathKey(path: string) {
  return /^[a-z]:[\\/]/iu.test(path) ? path.replaceAll("/", "\\").toLowerCase() : path;
}

export function readMobileDirectoryPage(listing: ListProjectDirectoriesResponse): ListProjectDirectoriesResponse {
  const { path, parentPath } = listing;
  if (listing.$unknown?.length || !validPath(path) || !validPath(parentPath) || listing.directories.length > 200) {
    throw new Error("Invalid project directory page.");
  }
  const separator = path.startsWith("/") ? "/" : "\\";
  const prefix = path.endsWith(separator) ? path : path + separator;
  const valid = listing.directories.filter(row => !row.$unknown?.length && row.name && !row.name.includes(separator)
    && row.path === prefix + row.name && validPath(row.path));
  return { ...listing, directories: valid, truncated: listing.truncated || valid.length !== listing.directories.length };
}

export function readMobileProjectReview(targetId: string, revision: bigint, response: GetProjectDirectoryReviewResponse): MobileProjectReview {
  const { reviewKey, canAdd, runtimeRefreshPending } = response;
  if (response.targetId !== targetId || response.targetRevision?.value !== revision || response.$unknown?.length
    || !/^sha256:[a-f0-9]{64}$/u.test(reviewKey) || response.directories.length > 32) throw new Error("Project directory review changed.");
  const seen = new Set<string>();
  const directories = response.directories.map<MobileProjectDirectory>(({ serverPath, access, $unknown }) => {
    if ($unknown?.length || !validPath(serverPath) || seen.has(projectPathKey(serverPath))
      || access !== ExtraDirectoryAccess.READ_ONLY && access !== ExtraDirectoryAccess.READ_WRITE) throw new Error("Invalid project directory.");
    seen.add(projectPathKey(serverPath));
    return { serverPath, access };
  });
  return { reviewKey, directories, canAdd, runtimeRefreshPending };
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
    if (!target.projectDirectoryReviewAvailable || !/^sha256:[a-f0-9]{64}$/u.test(review.reviewKey)
      || next.length > 10 || new Set(next.map(row => projectPathKey(row.serverPath))).size !== next.length) throw new Error("Invalid directory selection.");
    const directories = next.map(({ serverPath, access }) => {
      const current = review.directories.find(row => projectPathKey(row.serverPath) === projectPathKey(serverPath));
      if (!validPath(serverPath) || (current ? access !== current.access || serverPath !== current.serverPath
        : !review.canAdd || access !== ExtraDirectoryAccess.READ_WRITE)) {
        throw new Error("Review directory access.");
      }
      return { serverPath, access };
    });
    projectDirectories = { reviewKey: review.reviewKey, directories };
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
