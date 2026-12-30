import { HardDrive } from "lucide-react";
import { useRef, useState } from "react";
import type { AppController } from "../controller.js";
import type { SessionView, TargetView, WorkspaceView } from "../model.js";
import { useProjectWorktreeCleanup } from "./ProjectWorktreeCleanup.js";
import type { Translator } from "./types.js";
import { Button, cx, formatBytes, Modal } from "./ui.js";

interface StorageProps {
  readonly controller: AppController;
  readonly session: SessionView;
  readonly target?: TargetView;
  readonly workspace?: WorkspaceView;
  readonly archiveBlocked: boolean;
  readonly onArchive: () => void;
  readonly t: Translator;
}

export function SessionWorktreeStorage(props: StorageProps) {
  const { controller, session, target, workspace } = props;
  const { state } = controller;
  if (!state.ready || state.connectionState !== "connected" || state.sessionAccess?.role === "guest"
    || session.hidden || session.archived || session.state === "closed" || session.pairedWorkerOrigin
    || session.collaborationWorker || session.derivationOrigin?.sideChat || session.remoteWorkspace
    || !target?.trusted || target.id !== session.targetId || target.archived || target.remoteWorkspace
    || session.worktree?.checkoutPending || (session.worktree && session.worktree.state !== "active")
    || typeof controller.listWorktreeCleanupOverview !== "function") return null;

  // The snapshot projects the registered project. The isolated checkout belongs
  // to the session lease and need not be a separately registered project.
  const project = state.snapshot.workspaces.find(row => row.id === target.workspaceId);
  const workspaceId = session.localWorkspace?.workspaceId ?? session.worktree?.workspaceId ?? target.workspaceId;
  if (!project?.trusted || project.kind !== "userProject" || project.remoteWorkspace || project.targetId !== target.id
    || !workspaceId || (!workspace && !session.worktree)
    || (workspace && (!workspace.trusted || workspace.remoteWorkspace || workspace.kind !== "userProject"
      || workspace.targetId !== target.id || workspace.id !== workspaceId))) return null;
  // Hydrating the workspace for the same lease must not dismiss an open panel.
  const key = JSON.stringify([state.activeProfile?.serverId, state.activeProfile?.id, state.activeProfile?.deviceId,
    state.connectionGeneration, session.id, String(session.generation),
    target.id, String(target.revision), workspaceId, session.worktree?.leaseId]);
  return <StoragePanel key={key} {...props} />;
}

function StoragePanel({ controller, session, archiveBlocked, onArchive, t }: StorageProps) {
  const [open, setOpen] = useState(false);
  const opened = useRef(false);
  const { panel, overview, size, busy, refresh } = useProjectWorktreeCleanup({
    controller, targetId: session.targetId, t, visible: open, disabled: false,
    renderOwners: (item, locked) => item.activeSessions.map(ref => {
      if (ref.sessionId === session.id) {
        return <div key={ref.sessionId} className="worktree-storage__owner">
          <strong>{t("worktreeStorage.current")}</strong>
          {session.worktree && <Button disabled={locked || archiveBlocked || ref.running}
            onClick={() => { setOpen(false); onArchive(); }}>{t("session.archive")}</Button>}
        </div>;
      }
      const task = controller.state.snapshot.sessions.find(candidate => candidate.id === ref.sessionId
        && !candidate.hidden && !candidate.archived && candidate.state !== "closed"
        && !candidate.remoteWorkspace && !candidate.pairedWorkerOrigin && !candidate.collaborationWorker);
      return task && <Button key={ref.sessionId} disabled={locked} onClick={() => {
        setOpen(false);
        controller.navigate({ kind: "session", sessionId: task.id });
      }}>{t("worktreeStorage.open", { name: task.name })}</Button>;
    })
  });
  const repo = overview?.repos[0];
  if (!open && !session.worktree && !repo) return null;
  const volume = repo?.volume;
  const low = !!volume && volume.totalBytes > 0n && volume.freeBytes * 10n < volume.totalBytes;
  const free = volume ? formatBytes(Number(volume.freeBytes)) : undefined;
  const active = repo?.candidates.filter(item => item.activeSessions.length > 0) ?? [];
  const current = active.find(item => item.activeSessions.some(ref => ref.sessionId === session.id));
  const safe = repo?.candidates.filter(item => item.category === "safe" && !item.activeSessions.length) ?? [];
  const primary = session.worktree ? (current ? [current] : []) : active;
  const summary = low && free ? t("worktreeStorage.low", { free })
    : primary.length ? t("worktreeStorage.inUse", { size: size(primary) })
    : safe.length ? t("worktreeStorage.reclaimable", { size: size(safe) }) : undefined;
  const title = t("worktreeStorage.title");
  return <>
    <button type="button" className={cx("worktree-storage", low && "worktree-storage--low")}
      aria-label={title} aria-haspopup="dialog" aria-expanded={open} title={summary ?? title}
      onClick={() => {
        if (opened.current) refresh();
        opened.current = true;
        setOpen(true);
      }}>
      <HardDrive aria-hidden="true" />{summary && <span>{summary}</span>}
    </button>
    <Modal open={open} title={title} showClose closeLabel={t("common.close")} onClose={() => setOpen(false)}>
      {repo && <div className="worktree-storage__summary">
        <strong>{repo.repoDisplayName}</strong>
        {free && <span className={cx(low && "worktree-storage--low")} role={low ? "status" : undefined}>
          {t(low ? "worktreeStorage.low" : "worktreeStorage.free", { free })}
        </span>}
        <span>{t("worktreeStorage.inUse", { size: size(active) })}</span>
        <span>{t("worktreeStorage.reclaimable", { size: size(safe) })}</span>
      </div>}
      {panel}
      {busy && <span role="status">{t("common.loading")}</span>}
    </Modal>
  </>;
}
