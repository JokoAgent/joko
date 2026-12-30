import { create } from "@bufbuild/protobuf";
import { useEffect, useRef, useState } from "react";
import { ExtraDirectoryAccess as Access, ProjectDirectorySpecSchema, type ProjectDirectorySpec } from "@joko/contracts";
import { projectPathKey, reviewedProjectDirectories, type ProjectDirectoryReview, type ProjectDirectoryChange } from "@joko/connection-transport";
import type { AppController } from "../controller.js";
import type { TargetView } from "../model.js";
import { ProjectDirectoryFields, type BrowseProjectFolder } from "./ProjectCreationForm.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl } from "./ui.js";

interface Selection {
  key: string;
  review: ProjectDirectoryReview;
  originals: ReadonlySet<ProjectDirectorySpec>;
  rows: ProjectDirectorySpec[];
  approved: boolean;
}

export function useProjectDirectoryEditor({ target, controller, t, owner, cycle, browse, disabled, localPicker }: {
  target?: TargetView; controller: AppController; t: Translator; owner?: string; cycle: number;
  browse: BrowseProjectFolder; disabled: boolean; localPicker: boolean;
}) {
  const [selection, setSelection] = useState<Selection>();
  const [failed, setFailed] = useState<string>(), [retry, setRetry] = useState(0);
  const api = useRef(controller);
  api.current = controller;
  const active = target?.projectDirectoryReviewAvailable && owner && controller.getProjectDirectoryReview
    && controller.state.connectionState === "connected";
  const key = active ? JSON.stringify([owner, controller.state.connectionGeneration, target.id, String(target.revision), cycle, retry]) : undefined;
  useEffect(() => {
    setFailed(undefined); setSelection(undefined);
    if (!key || !target || !api.current.getProjectDirectoryReview) return;
    const reader = new AbortController();
    void api.current.getProjectDirectoryReview(target.id, target.revision, reader.signal).then(review => {
      if (reader.signal.aborted) return;
      const location = target.remoteWorkspace;
      if (location ? location.kind !== "ssh" || !api.current.listReviewedSshProjectDirectories || !review.ssh
        || location.hostId !== review.ssh.hostId || location.hostTargetId !== review.ssh.hostTargetId
        || location.workspaceRoot !== review.ssh.workspaceRoot : !!review.ssh) throw new Error("The project location changed.");
      const rows = review.directories.map(item => create(ProjectDirectorySpecSchema, item));
      setSelection({ key, review, originals: new Set(rows), rows, approved: false });
    }).catch(() => { if (!reader.signal.aborted) setFailed(key); });
    return () => reader.abort();
  }, [key]);
  const change = (patch: Partial<Selection>) => setSelection(previous => previous?.key === key && previous
    ? { ...previous, ...patch } : previous);
  if (!key) return { valid: true };
  if (selection?.key !== key) return { valid: true, fields: failed === key
    ? <div className="settings-form__wide"><p role="alert">{t("projectCreation.directoryUnavailable")}</p>
        <Button disabled={disabled} onClick={() => setRetry(value => value + 1)}>{t("common.retry")}</Button></div>
    : <p className="settings-form__wide" role="status">{t("projectCreation.reviewing")}</p> };
  const { rows, originals, review, approved } = selection;
  const dirty = rows.length !== review.directories.length || rows.some(({ serverPath, access }, index) =>
    serverPath !== review.directories[index]?.serverPath || access !== review.directories[index]?.access);
  const removed = [...originals].filter(row => !rows.some(item => projectPathKey(item.serverPath) === projectPathKey(row.serverPath)));
  let directoryChange: ProjectDirectoryChange | undefined;
  if (dirty || review.runtimeRefreshPending) {
    try {
      const next = rows.map(({ serverPath, access }) => {
        if (access !== Access.READ_ONLY && access !== Access.READ_WRITE) throw new Error();
        return { serverPath, access } as const;
      });
      reviewedProjectDirectories(review, next);
      directoryChange = { review, next };
    } catch { /* Show the selection error below. No partial profile update. */ }
  }
  const invalid = dirty && !directoryChange;
  const fields = <>
    {review.ssh && <p className="settings-form__wide"><bdi dir="ltr">SSH · {review.ssh.hostId} · {review.ssh.workspaceRoot}</bdi></p>}
    <ProjectDirectoryFields directories={rows} modes={review.canAdd ? [Access.READ_WRITE] : []} originals={originals}
      disabled={disabled} browse={browse} localPicker={localPicker} ssh={!!review.ssh} t={t} onChange={next => change({ rows: next, approved: false })} />
    {removed.length > 0 && <div className="settings-form__wide project-creation__directories">
      <strong>{t("projectCreation.removed")}</strong>
      {removed.map(item => <div key={item.serverPath} className="project-creation__directory">
        <bdi dir="ltr">{item.serverPath}</bdi>
        <Button disabled={disabled || rows.length >= 10} onClick={() => change({ rows: [...rows, item], approved: false })}>
          {t("projects.restoreDirectory")}</Button>
      </div>)}
      <small>{t("projects.removeDirectoryBody")}</small>
    </div>}
    {review.runtimeRefreshPending && <p role="status" className="settings-form__wide">{t("projectCreation.refreshPending")}</p>}
    {invalid && <p role="alert" className="settings-form__wide">{t("projectCreation.directoryInvalid")}</p>}
    {directoryChange && <label className="check-row settings-form__wide">
      <CheckboxControl disabled={disabled} checked={approved} onChange={event => change({ approved: event.target.checked })} />
      <span>{dirty ? rows.length ? t("projectCreation.replace") : t("projectCreation.clearAll")
        : t("projectCreation.retryRefresh")}</span></label>}
  </>;
  return { fields, review, valid: !dirty || !!directoryChange && approved, directoryChange: approved ? directoryChange : undefined };
}
