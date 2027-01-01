import { useEffect, useRef, useState } from "react";
import type { RemoteMachineLiveSnapshot } from "../controller.js";
import type { SessionView } from "../model.js";
import type { BeginRemoteSessionRemoval, RemoteSessionRemovalAction, RemoteSessionRemovalPreview } from "../remote-session-removal.js";
import { sameWorktreeRemovalSummary } from "../worktree-removal-preflight.js";
import { ArchiveSessionDialog, DeleteSessionDialog } from "./SessionDialogs.js";
import type { Translator } from "./types.js";

interface Request {
  readonly profileId: string;
  readonly action: RemoteSessionRemovalAction;
  readonly prepare: ReturnType<BeginRemoteSessionRemoval>;
  readonly preview?: RemoteSessionRemovalPreview;
}

function unchanged(previous: RemoteSessionRemovalPreview, next: RemoteSessionRemovalPreview): boolean {
  const id = previous.session.id;
  return id === next.session.id && previous.session.name === next.session.name
    && sameWorktreeRemovalSummary(previous.preflight, next.preflight)
    && previous.preflight.archiveConfirmations?.[id] === next.preflight.archiveConfirmations?.[id];
}

export function useRemoteSessionRemoval(
  begin: BeginRemoteSessionRemoval | undefined,
  t: Translator,
  notify: (message: string) => void,
  settled: (profileId: string, sessionId: string, action: RemoteSessionRemovalAction) => void
) {
  const [dialog, setDialog] = useState<Request>();
  const sequence = useRef(0);
  const pending = useRef<Request | undefined>(undefined);
  useEffect(() => () => { sequence.current++; }, []);
  const close = () => {
    sequence.current++;
    pending.current = undefined;
    setDialog(undefined);
  };
  const failed = (error: unknown) => notify(error instanceof Error && error.message || t("session.remoteActionsUnavailable"));
  const run = async (request: Request, confirm = false, deleteNative = false) => {
    if (pending.current) return;
    pending.current = request;
    const generation = ++sequence.current;
    try {
      const preview = await request.prepare();
      if (sequence.current !== generation) return;
      const { preflight } = preview;
      const needsConfirmation = request.action === "delete" || preflight.dirty > 0 || preflight.unknown > 0
        || (preflight.activeBoundScheduleCount ?? 0) > 0;
      if (preflight.archiveUnavailable || (confirm && request.preview
        ? !unchanged(request.preview, preview) : needsConfirmation)) {
        setDialog({ ...request, preview });
        return;
      }
      setDialog(undefined);
      await preview.apply(deleteNative);
      if (sequence.current === generation) settled(request.profileId, preview.session.id, request.action);
    } catch (error) {
      if (sequence.current === generation) { setDialog(undefined); failed(error); }
    } finally {
      if (sequence.current === generation) pending.current = undefined;
    }
  };
  const request = (source: RemoteMachineLiveSnapshot | undefined, session: SessionView, action: RemoteSessionRemovalAction) => {
    if (!source || !begin) { notify(t("session.remoteActionsUnavailable")); return; }
    if (pending.current || dialog) return;
    try { void run({ profileId: source.profile.id, action, prepare: begin(source, session, action) }); }
    catch (error) { failed(error); }
  };
  return {
    request,
    dialog: !dialog?.preview ? null : dialog.action === "delete"
      ? <DeleteSessionDialog session={dialog.preview.session} preflight={dialog.preview.preflight} t={t}
          onClose={close} onDelete={native => void run(dialog, true, native)} />
      : <ArchiveSessionDialog sessions={[dialog.preview.session]} preflight={dialog.preview.preflight} t={t}
          onClose={close} onArchive={() => void run(dialog, true)} onRetry={() => void run(dialog)} />
  };
}
