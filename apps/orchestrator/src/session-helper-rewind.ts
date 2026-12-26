import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { JokoError } from "@joko/core";
import { operationBodyHash, type ConnectionRecord, type OperationalStore } from "@joko/store";

import { historyForkSourceScope } from "./history-fork.js";
import { historyScopeDigest, PeerHistoryAuthority, type HistoryAuthority } from "./history-operation-authority.js";
import { SessionHelperError } from "./session-helper-error.js";
import { historyAnchor, type RewindInput } from "./session-helper-history-control.js";
import type { SessionHost } from "./session-host.js";
import { matchesHistoryWorkspace } from "./workspace-run-capture.js";
import type { WorkspaceChangeSetService } from "./workspace-change-set.js";
import type { WorkspaceService } from "./workspace-service.js";

type RewindHost = Pick<SessionHost, "messageRewindBoundary" | "navigateTree" | "rewindMessageHistory" | "previewMessageRewindFiles"
  | "abort" | "mutate" | "isOwnerRunInput" | "assertSessionLifecycleIdle">;

export interface RewindConfirmation {
  readonly sessionId: string;
  readonly title: string;
  readonly eventId: string;
  readonly emittedAt: number;
  readonly stop: boolean;
  readonly restoreFiles: boolean;
  readonly fileCount?: number;
}

export interface HelperRewindServices {
  readonly changes: WorkspaceChangeSetService;
  readonly workspaces: Pick<WorkspaceService, "listRegistrations">;
  readonly approve: (input: RewindConfirmation & {
    queueId: string; connectionId: string; generation: number; assertCurrent: () => void;
  }, signal?: AbortSignal) => Promise<boolean>;
}

export interface RewindProof {
  readonly cursor: bigint;
  readonly fence: string;
  readonly restore: Awaited<ReturnType<RewindHost["previewMessageRewindFiles"]>>;
}

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "The task, selected prompt or original turn changed. Read the history again.");
const busy = () => new SessionHelperError("TASK_BUSY", "Wait for the task and its queued work to settle before rewinding.");
const checkpoint = () => new SessionHelperError("CHECKPOINT_UNAVAILABLE",
  "A complete, exclusive workspace checkpoint is unavailable. Inspect the task before requesting a dialogue-only rewind.");

export async function rewindHistoryTask(store: OperationalStore, host: Partial<RewindHost>, services: HelperRewindServices,
  args: RewindInput, connection: ConnectionRecord, check: () => void,
  approve: (input: RewindConfirmation, assertCurrent: () => void) => Promise<boolean>, signal?: AbortSignal) {
  const plan = await prepareHistoryRewind(store, host, services, args, connection, check, signal);
  if (!await approve(plan.confirmation, plan.assertCurrent)) {
    throw new SessionHelperError("PERMISSION_DENIED", "The owner did not approve this rewind.");
  }
  return plan.execute();
}

export async function prepareHistoryRewind(store: OperationalStore, host: Partial<RewindHost>, services: HelperRewindServices,
  args: RewindInput, connection: HistoryAuthority, check: () => void, signal?: AbortSignal,
  approved?: { readonly token: string; readonly proof: RewindProof }) {
  if (!host.messageRewindBoundary || !host.rewindMessageHistory || !host.navigateTree || !host.assertSessionLifecycleIdle
    || !host.previewMessageRewindFiles || !host.mutate || !host.abort || !host.isOwnerRunInput) {
    throw new SessionHelperError("HOST_NOT_READY", "The task history service is unavailable.");
  }
  check();
  const { event, source, session, message } = historyAnchor(store, args.session_id, args.message_client_id);
  if (message.role !== "user") throw new SessionHelperError("INVALID_ARGS", "Choose a user prompt to rewind.");
  const { sessionId } = source;
  const [active, another] = store.listRuns({ sessionId, activeOnly: true, limit: 2 });
  const queued = store.listQueueItems({ sessionId, states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"], limit: 2 });
  const run = active?.descriptor;
  if (another || queued.length > 1 || queued.some(item => item.runId !== run?.id || item.state !== "backend_accepted")
    || run && (!args.stop_if_running || !run.activeAttemptId || run.source !== "user" || !queued[0] || !host.isOwnerRunInput(queued[0])
      || queued[0].attemptId !== run.activeAttemptId || !["running", "waiting", "retrying"].includes(run.state)
      || !store.getBackend(session.backendId).descriptor.capabilities.get("turn.abort")?.supported)) throw busy();
  const originalScope = historyForkSourceScope(session);
  const targetRevision = store.getTarget(session.targetId).revision;
  const backendGeneration = store.getBackend(session.backendId).descriptor.instanceGeneration;
  const cursor = approved?.proof.cursor ?? store.health().globalCursor;
  const peer = connection instanceof PeerHistoryAuthority;
  const peerRewindToken = peer && approved ? historyScopeDigest([connection.id, approved.token]) : undefined;
  const operationId = peerRewindToken ? "peer-rewind-" + peerRewindToken : "helper-rewind-" + randomUUID();
  const owner = peer ? { peerHistoryOwner: connection.id, peerRewindToken } : {};
  const current = () => {
    check();
    if (historyForkSourceScope(store.getSession(sessionId).descriptor) !== originalScope
      || store.getTarget(session.targetId).revision !== targetRevision
      || store.getBackend(session.backendId).descriptor.instanceGeneration !== backendGeneration
      || store.hasSessionUserInputAfter(sessionId, cursor)) throw stale();
  };
  const boundary = (lifecycle?: string) => {
    current();
    try { return host.messageRewindBoundary!(source, lifecycle); } catch { throw stale(); }
  };
  const first = boundary();
  const confirmation = { sessionId, title: session.title ?? "", eventId: source.eventId, emittedAt: event.emittedAt,
    stop: !!run, restoreFiles: args.restore_files };
  const fence = operationBodyHash({ owner: connection.id, source, confirmation, originalScope, targetRevision, backendGeneration,
    stopIfRunning: args.stop_if_running, turn: run ? { runId: run.id, attemptId: run.activeAttemptId, queueId: queued[0]!.id,
      target: first.target } : first.fence });
  if (approved && (!peer || approved.proof.fence !== fence)) throw stale();
  const prepareFiles = async (native: boolean) => {
    if (!args.restore_files) return undefined;
    try {
      return await host.previewMessageRewindFiles!(source, connection, native, services.changes, id => {
        const read = () => services.workspaces.listRegistrations().find(row => row.id === id);
        const original = read();
        return scope => {
          if (!original || !matchesHistoryWorkspace(original, read(), scope)) throw checkpoint();
        };
      });
    } catch { current(); throw checkpoint(); }
  };
  const idle = () => {
    current();
    try { host.assertSessionLifecycleIdle!(sessionId); } catch { throw busy(); }
  };
  if (!run) idle();
  let restore = approved ? approved.proof.restore : run ? undefined : await prepareFiles(!!first.target);
  const sameTurn = () => {
    current();
    if (!run) {
      idle();
      if (boundary().fence !== first.fence) throw stale();
      return;
    }
    const latest = store.getRun(run.id).descriptor;
    const queue = store.findQueueItemByRunId(sessionId, run.id);
    if (latest.endedAt !== undefined || latest.activeAttemptId !== run.activeAttemptId || queue?.id !== queued[0]?.id
      || !queue || queue.state !== "backend_accepted" || !host.isOwnerRunInput!(queue)
      || store.listQueueItems({ sessionId, states: ["accepted", "dispatching", "dispatch_unknown"], limit: 1 }).length) throw stale();
  };
  sameTurn();
  const execute = async () => {
    if (peer && !peerRewindToken) throw stale();
    sameTurn();
    let stopped = false;
    try {
      if (run) {
        await host.mutate!({
          connection, operationId: operationId + "-stop", kind: "abortRun", body: { ...owner, source, runId: run.id, attemptId: run.activeAttemptId },
          precondition: sameTurn, preconditionScope: "claim",
          effect: () => host.abort!(sessionId, run.id, sameTurn, { ownerStop: true }),
          commit: () => ({ accepted: true, resultCase: "acknowledgement" })
        });
        stopped = true;
        const deadline = Date.now() + 15_000;
        for (;;) {
          current();
          const latest = store.getRun(run.id).descriptor;
          if (latest.endedAt !== undefined) {
            if (latest.state !== "aborted" && latest.state !== "completed") throw stale();
            try { idle(); break; } catch (error) {
              if (!(error instanceof SessionHelperError) || error.code !== "TASK_BUSY") throw error;
            }
          } else if (latest.activeAttemptId !== run.activeAttemptId) throw stale();
          if (Date.now() >= deadline) throw busy();
          await delay(50, undefined, { signal });
        }
      }
      const selected = run ? boundary() : first;
      if (run) restore = await prepareFiles(!!selected.target);
      idle();
      const beforeNavigate = () => {
        if (boundary(operationId).fence !== selected.fence) throw stale();
      };
      beforeNavigate();
      const originalFiles = restore?.files;
      const files = originalFiles && { ...originalFiles, assertWorkspace: (scope: Parameters<typeof originalFiles.assertWorkspace>[0]) => {
        current();
        originalFiles.assertWorkspace(scope);
      } };
      const body = { ...owner, payload: { case: "navigateSessionBranch", value: { sessionId,
        sourceMessageId: source.messageId, sourceEventId: source.eventId, generation: source.generation,
        ...(selected.target ? { target: selected.target } : { rebuildFromHistory: true }),
        ...(files && { historyFileRestore: { workspaceId: files.workspaceId, changeSetId: files.changeSetId, previewId: files.previewId } }) } } };
      if (selected.target) {
        await host.navigateTree!(sessionId, selected.target, false, undefined, source.generation, {
          operationId, connection, sourceMessage: source, files, beforeNavigate, protocol: { kind: "connect", body, precondition: current }
        });
      } else {
        await host.rewindMessageHistory!({ operationId, connection, source, body, files, precondition: beforeNavigate });
      }
      check();
      return { session_id: sessionId, files_restored: restore?.count ?? 0, stopped };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SessionHelperError && !stopped) throw error;
      if (error instanceof JokoError && error.publicError.stateMayHaveChanged || store.findOperation(operationId)?.status === "started"
        || run && !stopped && store.findOperation(operationId + "-stop")) {
        throw new SessionHelperError("RESULT_UNKNOWN", "Check the original task and workspace before deciding how to continue.", { operation_id: operationId });
      }
      if (stopped) throw new SessionHelperError("REWIND_INCOMPLETE", "A stop was requested. Check the original task before another rewind.",
        { session_id: sessionId, stop_requested: true });
      throw error;
    }
  };
  return {
    proof: { cursor, fence, restore } satisfies RewindProof,
    confirmation: { ...confirmation, ...(!run && args.restore_files ? { fileCount: restore?.count ?? 0 } : {}) },
    assertCurrent: sameTurn, execute
  };
}
