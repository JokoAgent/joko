import { timestampMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { ExtensionCardArchiveStatus as Status, type ExtensionCardArchiveGuard,
  type ExtensionCardServiceReviewArchiveRequest } from "@joko/contracts";
import { TaskShareStore, operationBodyHash } from "@joko/store";
import type { ConnectServiceDependencies } from "../connect-services.js";
import { isCollaborationWorkerSession } from "../paired-worker-binding.js";
import { readPersonalDevelopmentPurpose } from "../personal-development-purpose.js";
import { archiveReferences, readSessionCodeHostReferences, type SessionCodeHostContextRuntime } from "../session-code-host-context.js";
import { automaticArchiveReference } from "./pull-requests.js";

type Dependencies = Pick<ConnectServiceDependencies, "store" | "extensionCards" | "taskShares" | "isPartnerCanonicalTask" | "now" | "sessionWorktrees">;
interface Observation {
  readonly digest: string;
  readonly status: Status;
  readonly cardUpdatedAt: number;
  readonly generation: bigint;
  readonly lastUserInputAt?: bigint;
  readonly worktree: boolean;
}

// Reconstruct the *current* approved occurrence. Never trust a DOM merge flag,
// a card from another native branch, or a stale display projection.
function observe(deps: Dependencies, sessionId: string, cardId: string): Observation | undefined {
  const { store } = deps;
  const session = store.getSession(sessionId);
  const task = session.descriptor;
  if (task.archived || task.hidden || task.deletedAt !== undefined || task.remoteWorkspace || task.worktree?.remote
    || task.derivationOrigin?.sideChat || task.pinned || deps.isPartnerCanonicalTask?.(sessionId)
    || store.findMessagingConversationBySessionId(sessionId) || isCollaborationWorkerSession(store, sessionId)
    || readPersonalDevelopmentPurpose(store, sessionId) || store.readComposerDraft(sessionId).digest
    || (deps.taskShares ?? new TaskShareStore(store)).list().some(share => share.sessionId === sessionId
      && share.sessionCreatedAt === task.createdAt && share.status === "active")) return;
  const card = deps.extensionCards?.archiveCard(sessionId, cardId);
  const url = card && automaticArchiveReference(card.html);
  if (!card || !url) return;
  const refs = archiveReferences(store, session);
  if (!refs.some(reference => reference.webUrl === url)) return;

  const input = store.findLatestVisibleUserMessage(sessionId);
  const digest = operationBodyHash([sessionId, task.createdAt, task.binding.generation.toString(), task.targetId,
    task.backendId, session.revision.toString(), input?.id ?? null, cardId, card.updatedAt, card.authorityKey, card.html,
    refs.map(ref => [ref.key, ref.webUrl])]);
  const projection = readSessionCodeHostReferences(store, sessionId);
  const now = deps.now?.() ?? Date.now();
  const states = refs.map(ref => {
    const entry = projection.find(item => item.reference.key === ref.key && item.reference.webUrl === ref.webUrl);
    return entry && (entry.freshUntil ?? 0) > now && !entry.notFoundUntil && !entry.retryAfterUntil ? entry.projection?.state : undefined;
  });
  const busy = store.readSessionArchiveSchedules(sessionId).count > 0
    || store.listRuns({ sessionId, activeOnly: true, limit: 1 }).length > 0
    || store.listQueueItems({ sessionId, states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"], limit: 1 }).length > 0;
  const status = states.includes("closed") ? Status.DISABLED
    : !busy && states.every(state => state === "merged") ? Status.READY : Status.WAITING;
  return { digest, status, cardUpdatedAt: card.updatedAt, generation: BigInt(task.binding.generation),
    ...(input ? { lastUserInputAt: BigInt(input.emittedAt) } : {}), worktree: !!task.worktree };
}

export async function reviewCardArchive(deps: Dependencies, context: Pick<SessionCodeHostContextRuntime, "refreshSession">,
  request: ExtensionCardServiceReviewArchiveRequest, current: () => void) {
  const { sessionId, cardId } = request;
  const disabled = { status: Status.DISABLED, reviewDigest: "" };
  current();
  const original = observe(deps, sessionId, cardId);
  if (!original || !request.cardUpdatedAt || timestampMs(request.cardUpdatedAt) !== original.cardUpdatedAt
    || request.sessionGeneration !== original.generation || request.lastUserInputAtMs !== original.lastUserInputAt) return disabled;
  await context.refreshSession(sessionId);
  current();
  const refreshed = observe(deps, sessionId, cardId);
  if (refreshed?.digest !== original.digest) return disabled;
  if (refreshed.status !== Status.READY) return { status: refreshed.status, reviewDigest: "" };
  if (original.worktree) {
    const preview = await deps.sessionWorktrees?.previewRemoval(sessionId);
    current();
    if (!preview?.hasWorktree) return disabled;
    if (preview.dirty) return { status: Status.DIRTY, reviewDigest: "" };
    const latest = observe(deps, sessionId, cardId);
    if (latest?.digest !== original.digest || latest.status !== Status.READY) return disabled;
  }
  return { status: Status.READY, reviewDigest: original.digest };
}

export function assertCardArchive(deps: Dependencies, sessionId: string, guard: ExtensionCardArchiveGuard): void {
  const latest = observe(deps, sessionId, guard.cardId);
  if (latest?.status !== Status.READY || latest.digest !== guard.reviewDigest) {
    throw new ConnectError("The task or its pull requests changed. Review the task again.", Code.FailedPrecondition);
  }
}
