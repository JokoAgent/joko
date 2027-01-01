import type { RemoteMachineLiveSnapshot } from "./controller.js";
import type { OrchestratorGateway } from "./gateway.js";
import type { AppSnapshot, SessionView } from "./model.js";
import {
  peerWorktreeArchiveBlocker, summarizeSessionArchivePreflights, summarizeWorktreeRemovalPreflights,
  withActiveLeadWarnings, type WorktreeRemovalPreflightSummary
} from "./worktree-removal-preflight.js";

export type RemoteSessionRemovalAction = "archive" | "restore" | "delete";
export interface RemoteSessionRemovalPreview {
  readonly session: SessionView;
  readonly preflight: WorktreeRemovalPreflightSummary;
  apply(deleteNative: boolean): Promise<void>;
}
export type BeginRemoteSessionRemoval = (
  source: RemoteMachineLiveSnapshot, task: SessionView, action: RemoteSessionRemovalAction
) => () => Promise<RemoteSessionRemovalPreview>;

/** Search hits can be outside the live snapshot. Only the original stream can prepare and settle a write. */
export function reviewRemoteSessionRemoval(
  source: RemoteMachineLiveSnapshot,
  original: SessionView,
  action: RemoteSessionRemovalAction,
  gateway: Pick<OrchestratorGateway, "getSession" | "getSessionWorktreeRemovalPreview">,
  current: () => AppSnapshot | undefined,
  write: (deleteNative: boolean, archiveConfirmation: string | undefined, validate: () => void) => Promise<void>
): ReturnType<BeginRemoteSessionRemoval> {
  const { id } = original;
  const owner = JSON.stringify([source.profile.id, source.profile.serverId, source.epoch]);
  const read = (key: string, signal?: AbortSignal) => gateway.getSessionWorktreeRemovalPreview(key, signal);
  let sequence = 0, submitted = false;
  const changed = () => new Error("The original remote task changed. Review it again.");
  const verify = (session: SessionView | undefined): SessionView => {
    if (!session || session.hidden || session.id !== id || session.generation !== original.generation
      || session.targetId !== original.targetId || session.backendId !== original.backendId || session.archived !== original.archived
      || action !== "delete" && (session.archived !== (action === "restore") || peerWorktreeArchiveBlocker(session, action === "archive"))) {
      throw changed();
    }
    return session;
  };
  const lookup = (request: number) => {
    const snapshot = current();
    if (sequence !== request || !snapshot || snapshot.generation !== source.snapshot.generation) throw changed();
    return snapshot.sessions.find(task => task.id === id);
  };
  return async () => {
    if (submitted) throw changed();
    const request = ++sequence;
    const before = lookup(request);
    if (before) verify(before);
    const summary = action === "archive" ? await summarizeSessionArchivePreflights([id], read)
      : action === "delete" ? await summarizeWorktreeRemovalPreflights(owner, [id], read, "fresh")
      : { clean: 0, dirty: 0, unknown: 0 };
    const live = lookup(request);
    const session = verify(live ?? await gateway.getSession?.(id));
    const latest = lookup(request);
    const reviewed = latest ? verify(latest) : session;
    const preflight = action === "delete" ? withActiveLeadWarnings(summary, [reviewed], [reviewed]) : summary;
    return {
      session: reviewed,
      preflight,
      async apply(deleteNative) {
        if (submitted || preflight.archiveUnavailable || action !== "delete" && deleteNative) throw changed();
        const validate = () => {
          const now = lookup(request);
          if (latest && !now || now && verify(now).activeCollaborationLead !== reviewed.activeCollaborationLead) throw changed();
        };
        validate();
        submitted = true;
        await write(deleteNative, preflight.archiveConfirmations?.[id], validate);
      }
    };
  };
}
