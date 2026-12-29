import { ExtraDirectoryAccess, type GetProjectDirectoryReviewResponse, type ListReviewedSshProjectDirectoriesResponse } from "@joko/contracts";

export interface ReviewedProjectDirectory {
  readonly serverPath: string;
  readonly access: ExtraDirectoryAccess.READ_ONLY | ExtraDirectoryAccess.READ_WRITE;
}

export interface ProjectDirectoryReview {
  readonly ssh?: { readonly hostTargetId: string; readonly hostId: string; readonly workspaceRoot: string };
  readonly reviewKey: string;
  readonly directories: readonly ReviewedProjectDirectory[];
  readonly canAdd: boolean;
  readonly runtimeRefreshPending: boolean;
}

export interface ProjectDirectoryChange {
  readonly review: ProjectDirectoryReview;
  readonly next: readonly ReviewedProjectDirectory[];
}

export function validProjectBrowsePath(value: string) {
  if (!value || value.length > 4096 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return false;
  const windows = /^[a-z]:\\/iu.test(value);
  if (windows ? value.includes("/") || value.slice(2).includes(":") : !value.startsWith("/")) return false;
  const suffix = value.slice(windows ? 3 : 1);
  return !suffix || !suffix.split(windows ? "\\" : "/").some(part =>
    !part || part === "." || part === ".." || windows && part.trimEnd() !== part);
}

/** Additional directory grants have stricter requirements than project roots. */
export function validProjectPath(value: string) {
  return validProjectBrowsePath(value) && value === value.trim();
}

export function projectPathKey(path: string) {
  return /^[a-z]:[\\/]/iu.test(path) ? path.replaceAll("/", "\\").toLowerCase() : path;
}

function validSshPath(value: string) {
  return validProjectPath(value) && value.startsWith("/") && !value.includes("\\") && !value.includes("//")
    && (value === "/" || !value.endsWith("/"));
}

function assertSshRoots(root: string, rows: readonly { readonly serverPath: string }[]) {
  const paths = [root, ...rows.map(row => row.serverPath)];
  if (paths.some((path, index) => !validSshPath(path) || index && path === "/" || paths.slice(0, index).some(previous =>
    previous === "/" || path === previous || path.startsWith(previous + "/") || previous.startsWith(path + "/")))) {
    throw new Error("Review the SSH project directories.");
  }
}

export function readReviewedSshDirectoryPage(review: ProjectDirectoryReview, page: ListReviewedSshProjectDirectoriesResponse) {
  const { path, parentPath, directories } = page;
  const prefix = path === "/" ? path : path + "/";
  if (!review.ssh || !review.canAdd || page.$unknown?.length || page.sshReviewKey !== review.reviewKey
    || !validSshPath(path) || parentPath !== (path.slice(0, path.lastIndexOf("/")) || "/")
    || directories.length > 200 || new Set(directories.map(row => row.name)).size !== directories.length
    || directories.some(row => row.$unknown?.length || !row.name || row.name.includes("/") || row.path !== prefix + row.name
      || !validSshPath(row.path))) throw new Error("The SSH project directory listing changed.");
  return page;
}

export function readProjectDirectoryReview(targetId: string, revision: bigint, response: GetProjectDirectoryReviewResponse): ProjectDirectoryReview {
  const { reviewKey, canAdd, runtimeRefreshPending } = response;
  if (response.targetId !== targetId || response.targetRevision?.value !== revision || response.$unknown?.length
    || !/^sha256:[a-f0-9]{64}$/u.test(reviewKey) || response.directories.length > 32) throw new Error("Project directory review changed.");
  const seen = new Set<string>();
  const directories = response.directories.map<ReviewedProjectDirectory>(({ serverPath, access, $unknown }) => {
    if ($unknown?.length || !validProjectPath(serverPath) || seen.has(projectPathKey(serverPath))
      || access !== ExtraDirectoryAccess.READ_ONLY && access !== ExtraDirectoryAccess.READ_WRITE) throw new Error("Invalid project directory.");
    seen.add(projectPathKey(serverPath));
    return Object.freeze({ serverPath, access });
  });
  const location = response.sshLocation;
  if (location) {
    if (location.$unknown?.length || !location.hostId || !location.hostTargetId || /[\p{C}]/u.test(location.hostId + location.hostTargetId)
      || directories.length > 10) throw new Error("Invalid SSH project.");
    assertSshRoots(location.workspaceRootDisplay, directories);
  }
  return Object.freeze({ reviewKey, directories: Object.freeze(directories), canAdd, runtimeRefreshPending,
    ...(location && { ssh: Object.freeze({ hostTargetId: location.hostTargetId, hostId: location.hostId,
      workspaceRoot: location.workspaceRootDisplay }) }) });
}

export function reviewedProjectDirectories(review: ProjectDirectoryReview, next: readonly ReviewedProjectDirectory[]) {
  if (!/^sha256:[a-f0-9]{64}$/u.test(review.reviewKey)
    || next.length > 10 || new Set(next.map(row => projectPathKey(row.serverPath))).size !== next.length) throw new Error("Invalid directory selection.");
  if (review.ssh) assertSshRoots(review.ssh.workspaceRoot, next);
  const directories = next.map(({ serverPath, access }) => {
    const current = review.directories.find(row => projectPathKey(row.serverPath) === projectPathKey(serverPath));
    if (!validProjectPath(serverPath) || (current ? access !== current.access || serverPath !== current.serverPath
      : !review.canAdd || access !== ExtraDirectoryAccess.READ_WRITE)) {
      throw new Error("Review directory access.");
    }
    return { serverPath, access };
  });
  return { reviewKey: review.reviewKey, directories };
}
