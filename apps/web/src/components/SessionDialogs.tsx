import { useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { Archive, ArchiveRestore, LoaderCircle, Sparkles, Trash2 } from "lucide-react";
import type { TaskBatchReview } from "../task-batch.js";
import type { SessionTitleSuggestionView, SessionView } from "../model.js";
import type { WorktreeRemovalPreflightSummary } from "../worktree-removal-preflight.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Modal, CheckboxControl } from "./ui.js";

export function RenameSessionDialog({ session, t, onClose, onRename, onSuggest }: {
  readonly session?: SessionView;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onRename: (name: string) => void;
  readonly onSuggest?: (signal: AbortSignal) => Promise<SessionTitleSuggestionView>;
}): JSX.Element {
  const [name, setName] = useState("");
  const [generating, setGenerating] = useState(false);
  const [notice, setNotice] = useState<string>();
  const inputRef = useRef<HTMLInputElement>(null);
  const selectGeneratedRef = useRef(false);
  const requestRef = useRef(0);
  const abortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    requestRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = undefined;
    setName(session?.name ?? "");
    setGenerating(false);
    setNotice(undefined);
    return () => { abortRef.current?.abort(); };
  }, [session?.id, session?.name]);

  useEffect(() => {
    if (!selectGeneratedRef.current) return;
    selectGeneratedRef.current = false;
    inputRef.current?.select();
  }, [name]);

  const cancel = (): void => {
    requestRef.current += 1;
    abortRef.current?.abort();
    onClose();
  };
  const commit = (): void => {
    const normalized = name.trim();
    if (normalized === "" || normalized === session?.name) return;
    requestRef.current += 1;
    abortRef.current?.abort();
    onRename(normalized);
  };
  const suggest = async (): Promise<void> => {
    if (onSuggest === undefined || generating) return;
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    const request = ++requestRef.current;
    setGenerating(true);
    setNotice(undefined);
    try {
      const result = await onSuggest(abort.signal);
      if (abort.signal.aborted || requestRef.current !== request) return;
      if (result.status === "ok" && result.title.trim() !== "") {
        selectGeneratedRef.current = true;
        setName(result.title);
      } else {
        setNotice(t(result.status === "no_material"
          ? "session.generateTitleNoMaterial"
          : result.status === "provider_unavailable"
            ? "session.generateTitleUnavailable"
            : "session.generateTitleFailed"));
      }
    } catch (error) {
      if (!abort.signal.aborted && requestRef.current === request) {
        setNotice(t("session.generateTitleFailed"));
      }
    } finally {
      if (requestRef.current === request) setGenerating(false);
    }
  };

  return <Modal open={session !== undefined} title={t("session.rename")} closeLabel={t("common.close")} size="small" onClose={cancel}>
    <form className="rename-session" onSubmit={(event) => { event.preventDefault(); commit(); }}>
      <label className="field">
        <span>{t("session.taskName")}</span>
        <span className="rename-session__input-shell">
          <input
            ref={inputRef}
            autoFocus
            value={name}
            onChange={(event) => {
              requestRef.current += 1;
              abortRef.current?.abort();
              setGenerating(false);
              setNotice(undefined);
              setName(event.target.value);
            }}
            maxLength={120}
          />
          {onSuggest !== undefined && <IconButton
            className="rename-session__magic"
            label={generating ? t("session.generatingTitle") : t("session.generateTitle")}
            disabled={generating}
            disabledReason={generating ? t("session.generatingTitle") : undefined}
            onClick={() => void suggest()}
          >{generating ? <LoaderCircle className="is-spinning" aria-hidden="true" /> : <Sparkles aria-hidden="true" />}</IconButton>}
        </span>
      </label>
      {notice !== undefined && <p className="rename-session__toast" role="alert">{notice}</p>}
      <div className="modal__actions">
        <Button onClick={cancel}>{t("common.cancel")}</Button>
        <Button type="submit" tone="primary" disabled={name.trim() === "" || name.trim() === session?.name}>{t("common.save")}</Button>
      </div>
    </form>
  </Modal>;
}

export function ArchiveSessionDialog({ sessions, preflight, batch, t, onClose, onArchive, onRetry }: {
  readonly sessions: readonly SessionView[];
  readonly batch?: TaskBatchReview;
  readonly preflight?: WorktreeRemovalPreflightSummary;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onArchive: () => void;
  readonly onRetry?: () => void;
}): JSX.Element {
  const restore = batch?.archived === false;
  const selected = batch?.group.scope.group.case === "selection";
  const Icon = restore ? ArchiveRestore : Archive;
  const title = batch === undefined ? t("session.archive")
    : selected ? t("session.archiveSelection")
    : t(restore ? "projects.unarchiveAllTitle" : "projects.archiveAllTitle", { name: batch.group.name });
  return <Modal open={sessions.length > 0} title={title} description={!batch && sessions.length === 1 ? sessions[0]?.name : undefined} closeLabel={t("common.close")} size="small" onClose={onClose}>
    <div className="delete-dialog">
      <div className="delete-dialog__warning"><Icon aria-hidden="true" /><div>
        {batch && <p>{t(restore ? "projects.unarchiveAllBody" : "projects.archiveAllBody", { count: sessions.length })}</p>}
        {batch && Object.values(batch.skipped).some(count => count > 0) && <p>{t(selected ? "session.selectionSkipped" : "projects.batchSkipped", batch.skipped)}</p>}
        {!restore && <p>{t("session.archiveWarning")}</p>}
        <WorktreeRemovalWarnings disposition="archive" preflight={preflight} t={t} />
        {(preflight?.activeBoundScheduleCount ?? 0) > 0 && <div role="alert">
          <p>{t("session.archiveSchedulesWarning", { count: preflight?.activeBoundScheduleCount ?? 0 })}</p>
          <ul>{preflight?.activeBoundScheduleNames?.map((name, index) => <li key={index}>{name}</li>)}</ul>
        </div>}
        {preflight?.archiveUnavailable === true && <p role="alert">{t("session.archiveSchedulesUnavailable")}</p>}
      </div></div>
      {(batch || sessions.length > 1) && <ul className="delete-dialog__sessions">{sessions.map((session) => <li key={session.id}>{session.name}</li>)}</ul>}
      <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button>{preflight?.archiveUnavailable === true && onRetry !== undefined && <Button onClick={onRetry}>{t("common.retry")}</Button>}<Button tone="primary" disabled={preflight?.archiveUnavailable === true} onClick={onArchive}><Icon aria-hidden="true" />{t(restore ? "session.unarchive" : "session.archive")}</Button></div>
    </div>
  </Modal>;
}

export function DeleteSessionDialog({ session, preflight, t, onClose, onDelete }: { readonly session?: SessionView; readonly preflight?: WorktreeRemovalPreflightSummary; readonly t: Translator; readonly onClose: () => void; readonly onDelete: (deleteNative: boolean) => void }): JSX.Element {
  const [deleteNative, setDeleteNative] = useState(false);
  useEffect(() => { if (session !== undefined) setDeleteNative(false); }, [session?.id]);
  return <Modal danger open={session !== undefined} title={t("session.delete")} description={session?.name} closeLabel={t("common.close")} size="small" onClose={onClose}><div className="delete-dialog"><div className="delete-dialog__warning"><Trash2 aria-hidden="true" /><div><p>{t("session.deleteWarning")}</p><WorktreeRemovalWarnings disposition="delete" preflight={preflight} t={t} /></div></div><label className="check-row"><CheckboxControl checked={deleteNative} onChange={(event) => setDeleteNative(event.target.checked)} /><span><strong>{t("session.deleteNative")}</strong><small>{t("session.deleteNativeBody")}</small></span></label><div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone="danger" onClick={() => onDelete(deleteNative)}><Trash2 aria-hidden="true" />{t("common.delete")}</Button></div></div></Modal>;
}

export function BulkDeleteSessionDialog({ sessions, preflight, t, onClose, onDelete }: {
  readonly sessions: readonly SessionView[];
  readonly preflight?: WorktreeRemovalPreflightSummary;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onDelete: (deleteNative: boolean) => void;
}): JSX.Element {
  const [deleteNative, setDeleteNative] = useState(false);
  const sessionKey = sessions.map((session) => session.id).join("\u0000");
  useEffect(() => { if (sessions.length > 0) setDeleteNative(false); }, [sessionKey]);
  return <Modal danger open={sessions.length > 0} title={t("session.delete")} closeLabel={t("common.close")} size="small" onClose={onClose}>
    <div className="delete-dialog">
      <div className="delete-dialog__warning"><Trash2 aria-hidden="true" /><div><p>{t("session.deleteWarning")}</p><WorktreeRemovalWarnings disposition="delete" preflight={preflight} t={t} /></div></div>
      <ul className="delete-dialog__sessions">{sessions.map((session) => <li key={session.id}>{session.name}</li>)}</ul>
      <label className="check-row"><CheckboxControl checked={deleteNative} onChange={(event) => setDeleteNative(event.target.checked)} /><span><strong>{t("session.deleteNative")}</strong><small>{t("session.deleteNativeBody")}</small></span></label>
      <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone="danger" onClick={() => onDelete(deleteNative)}><Trash2 aria-hidden="true" />{t("common.delete")}</Button></div>
    </div>
  </Modal>;
}

export function WorktreeRemovalWarnings({ disposition, preflight, t }: {
  readonly disposition: "archive" | "delete";
  readonly preflight?: WorktreeRemovalPreflightSummary;
  readonly t: Translator;
}): JSX.Element | null {
  if (preflight === undefined) return null;
  const leads = disposition === "delete" ? preflight.activeLeadSessionIds?.length ?? 0 : 0;
  if (!leads && !preflight.dirty && !preflight.unknown) return null;
  const operations = preflight.gitOperationCount ?? 0;
  return <>
    {leads > 0 && <p className="delete-dialog__worktree-warning" role="alert">{t(
      "session.deleteActiveLeadWarning", { count: leads }
    )}</p>}
    {operations > 0 && <p className="delete-dialog__worktree-warning" role="alert">{t(
      disposition === "archive" ? "session.archiveGitOperationWarning" : "session.deleteGitOperationWarning", { count: operations }
    )}</p>}
    {preflight.dirty > operations && <p className="delete-dialog__worktree-warning" role="alert">{t(
      disposition === "archive" ? "session.archiveDirtyWorktreeWarning" : "session.deleteDirtyWorktreeWarning",
      { count: preflight.dirty - operations }
    )}</p>}
    {preflight.unknown > 0 && <p className="delete-dialog__worktree-warning" role="alert">{t(
      "session.worktreePreflightUnknown",
      { count: preflight.unknown }
    )}</p>}
  </>;
}
