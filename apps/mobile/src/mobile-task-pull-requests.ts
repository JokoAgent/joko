import {
  CodeHostPullRequestState,
  isValidCodeHostPullRequestReference,
  type CodeHostPullRequestProjection
} from "@joko/contracts";

const MAX_VISIBLE_PULL_REQUESTS = 10;

export interface MobileProjectedTaskPullRequest {
  readonly referenceKey: string;
  readonly webUrl: string;
  readonly shortCode: string;
  readonly title: string;
  readonly state: CodeHostPullRequestState;
  readonly draft: boolean;
  readonly observed: boolean;
  readonly checks?: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly pending: number;
    readonly skipped: number;
  };
}

export function projectMobileTaskPullRequests(
  projections: readonly CodeHostPullRequestProjection[] | undefined
): readonly MobileProjectedTaskPullRequest[] {
  if (!projections || projections.length === 0) return [];
  const openFirst: MobileProjectedTaskPullRequest[] = [];
  const terminal: MobileProjectedTaskPullRequest[] = [];
  const seen = new Set<string>();
  for (const projection of projections) {
    const ref = projection.reference;
    if (!ref || !isValidCodeHostPullRequestReference(ref) || seen.has(ref.referenceKey)) continue;
    seen.add(ref.referenceKey);
    const prefix = ref.webUrl.includes("/-/merge_requests/") ? "!" : "#";
    const shortCode = `${prefix}${ref.number.toString(10)}`;
    const title = projection.observed && projection.title.trim() !== ""
      ? projection.title.trim()
      : `${ref.repositoryOwner}/${ref.repositoryName}`;
    const checks = projection.checks && projection.checks.total > 0
      ? {
          total: projection.checks.total,
          passed: projection.checks.passed,
          failed: projection.checks.failed,
          pending: projection.checks.pending,
          skipped: projection.checks.skipped
        }
      : undefined;
    const entry: MobileProjectedTaskPullRequest = {
      referenceKey: ref.referenceKey,
      webUrl: ref.webUrl,
      shortCode,
      title,
      state: projection.state,
      draft: projection.draft,
      observed: projection.observed,
      ...(checks === undefined ? {} : { checks })
    };
    if (projection.state === CodeHostPullRequestState.MERGED || projection.state === CodeHostPullRequestState.CLOSED) {
      terminal.push(entry);
    } else {
      openFirst.push(entry);
    }
  }
  return [...openFirst, ...terminal].slice(0, MAX_VISIBLE_PULL_REQUESTS);
}
