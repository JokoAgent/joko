import { ExtraDirectoryAccess, type GetProjectDirectoryReviewResponse } from "@joko/contracts";

export interface ReviewedProjectDirectory {
  readonly serverPath: string;
  readonly access: ExtraDirectoryAccess.READ_ONLY | ExtraDirectoryAccess.READ_WRITE;
}

export interface ProjectDirectoryReview {
  readonly reviewKey: string;
  readonly directories: readonly ReviewedProjectDirectory[];
  readonly canAdd: boolean;
  readonly runtimeRefreshPending: boolean;
}

export interface ProjectDirectoryChange {
  readonly review: ProjectDirectoryReview;
  readonly next: readonly ReviewedProjectDirectory[];
}

export function validProjectPath(value: string) {
  return !!value && value.length <= 4096 && value.trim() === value && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
    && /^(?:\/|[a-z]:\\)/iu.test(value) && !value.split(/[\\/]/u).some(part => part === "." || part === "..");
}

export function projectPathKey(path: string) {
  return /^[a-z]:[\\/]/iu.test(path) ? path.replaceAll("/", "\\").toLowerCase() : path;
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
  return Object.freeze({ reviewKey, directories: Object.freeze(directories), canAdd, runtimeRefreshPending });
}

export function reviewedProjectDirectories(review: ProjectDirectoryReview, next: readonly ReviewedProjectDirectory[]) {
  if (!/^sha256:[a-f0-9]{64}$/u.test(review.reviewKey)
    || next.length > 10 || new Set(next.map(row => projectPathKey(row.serverPath))).size !== next.length) throw new Error("Invalid directory selection.");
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
