import { useEffect, useRef, useState, type JSX } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { PortableSessionImportStatus, type PortableTaskCopyReceipt } from "@joko/contracts";
import type { SessionView } from "../model.js";
import { TaskCopyOutcomeUnknownError, type TaskCopyApi, type TaskCopyDestination, type TaskCopyProgressView, type OutgoingTaskCopyView } from "../task-copy-ui.js";
import { randomUuid } from "../web-crypto.js";
import type { Translator } from "./types.js";
import { Button, Modal, SelectControl } from "./ui.js";
import "./PortableSessionDialogs.css";

type Status = "ready" | "preparing" | "transferring" | "cancelling" | "unknown" | "checking" | "retry" | "complete";

export function TaskCopyDialog({ api, session, t, onClose, openTask }: {
  readonly api: TaskCopyApi;
  readonly session: SessionView;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly openTask: (profileId: string, sessionId: string) => Promise<void>;
}): JSX.Element {
  const [profileId, setProfileId] = useState(api.machines[0]?.id ?? "");
  const [destination, setDestination] = useState<TaskCopyDestination>();
  const [backendId, setBackendId] = useState("");
  const [parentId, setParentId] = useState("");
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<Status>("ready");
  const [progress, setProgress] = useState<TaskCopyProgressView>();
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const [receipt, setReceipt] = useState<PortableTaskCopyReceipt>();
  const [opening, setOpening] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const attempt = useRef<OutgoingTaskCopyView | undefined>(undefined);
  const mayHaveDispatched = useRef(false);
  const apiRef = useRef(api);
  apiRef.current = api;
  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (!profileId) return;
    const pending = new AbortController();
    setError(undefined);
    setDestination(undefined);
    setParentId("");
    setCancelledNotice(false);
    void apiRef.current.loadDestination(profileId, session, pending.signal).then((loaded) => {
      if (pending.signal.aborted) return;
      setDestination(loaded);
      if (loaded.pending && !attempt.current) {
        attempt.current = loaded.pending;
        setBackendId(loaded.pending.selection.backendId);
        setParentId(loaded.pending.selection.parent?.id ?? "");
        void run(true, loaded);
        return;
      }
      setBackendId(loaded.backends.find(backend => backend.id === session.backendId)?.id ?? loaded.backends[0]?.id ?? "");
    }).catch((cause: unknown) => {
      if (!pending.signal.aborted) setError(copyError(cause, t));
    });
    return () => pending.abort();
  }, [profileId, session, t]);

  const busy = status === "preparing" || status === "transferring" || status === "cancelling" || status === "checking";
  const uncertain = status === "unknown" || status === "retry";
  const close = () => { if (!busy && !opening) onClose(); };
  const finishCancellation = (loaded: TaskCopyDestination | undefined) => {
    attempt.current = undefined;
    setParentId("");
    setBackendId(loaded?.backends.find(backend => backend.id === session.backendId)?.id ?? loaded?.backends[0]?.id ?? "");
    setCancelledNotice(true);
    setStatus("ready");
  };
  const run = async (checkOnly: boolean, loaded = destination) => {
    if (request.current !== undefined) return;
    let original = attempt.current;
    if (original === undefined) {
      if (checkOnly || destination === undefined || !backendId) return;
      const parent = destination.parentProjects.find(project => project.id === parentId);
      original = { operationId: randomUuid(), generation: session.generation, selection: { profile: destination.profile, backendId, parent } };
      attempt.current = original;
    }
    const resuming = checkOnly || status === "retry";
    mayHaveDispatched.current = resuming;
    const pending = new AbortController();
    request.current = pending;
    const current = () => request.current === pending && !pending.signal.aborted;
    const { operationId, selection } = original;
    setError(undefined);
    setCancelledNotice(false);
    setProgress(undefined);
    setStatus(checkOnly ? "checking" : "preparing");
    try {
      const result = checkOnly ? await api.receipt(selection, operationId, pending.signal)
        : await api.copy(
          selection,
          session,
          operationId,
          pending.signal,
          phase => {
            if (!current()) return;
            if (phase === "transferring") mayHaveDispatched.current = true;
            setStatus(phase);
          },
          update => { if (current()) setProgress(update); }
        );
      if (!current()) return;
      setProgress(undefined);
      if (result === "active") { setStatus("unknown"); return; }
      if (result === undefined) { setStatus("retry"); return; }
      // The destination may already have a receipt before any transfer progress.
      mayHaveDispatched.current = true;
      await apiRef.current.acknowledge(selection, session.id, operationId, pending.signal);
      if (!current()) return;
      if (result === "cancelled") {
        finishCancellation(loaded);
        return;
      }
      setReceipt(result);
      setStatus("complete");
    } catch (cause) {
      if (!current()) return;
      setProgress(undefined);
      if (mayHaveDispatched.current || cause instanceof TaskCopyOutcomeUnknownError) {
        setStatus("unknown");
      } else {
        attempt.current = undefined;
        setStatus("ready");
      }
      if (!(cause instanceof TaskCopyOutcomeUnknownError)) setError(copyError(cause, t));
    } finally {
      if (request.current === pending) request.current = undefined;
    }
  };
  const stop = () => {
    if (status === "cancelling") return;
    const activeStatus = status;
    const original = attempt.current;
    request.current?.abort();
    request.current = undefined;
    if (activeStatus === "preparing" && !mayHaveDispatched.current) {
      attempt.current = undefined;
      setProgress(undefined);
      setStatus("ready");
      return;
    }
    if (activeStatus === "checking" || original === undefined || apiRef.current.cancel === undefined) {
      setProgress(undefined);
      setStatus("unknown");
      return;
    }
    const cancelling = new AbortController();
    request.current = cancelling;
    const current = () => request.current === cancelling && !cancelling.signal.aborted;
    setError(undefined);
    setStatus("cancelling");
    void apiRef.current.cancel(original.selection, original.operationId, cancelling.signal).then(async outcome => {
      if (!current()) return;
      if (outcome.state === "cancelled" || (outcome.state === "completed" && outcome.receipt?.task)) {
        await apiRef.current.acknowledge(original.selection, session.id, original.operationId, cancelling.signal);
        if (!current()) return;
      }
      request.current = undefined;
      setProgress(undefined);
      if (outcome.state === "completed" && outcome.receipt?.task) {
        setReceipt(outcome.receipt);
        setStatus("complete");
      } else if (outcome.state === "cancelled") {
        finishCancellation(destination);
      } else {
        setStatus("unknown");
      }
    }).catch((cause: unknown) => {
      if (!current()) return;
      request.current = undefined;
      setProgress(undefined);
      setStatus("unknown");
      if (!(cause instanceof ConnectError && cause.code === Code.Unimplemented)) setError(copyError(cause, t));
    });
  };
  const open = async () => {
    const task = receipt?.task;
    const profile = attempt.current?.selection.profile;
    if (opening || task === undefined || profile === undefined) return;
    setOpening(true);
    setError(undefined);
    try { await openTask(profile.id, task.sessionId); onClose(); }
    catch (cause) { setError(copyError(cause, t)); }
    finally { setOpening(false); }
  };

  const saved = attempt.current;
  const routeChanged = status === "retry" && saved !== undefined && (saved.generation !== session.generation
    || !destination?.backends.some(backend => backend.id === saved.selection.backendId)
    || (saved.selection.parent !== undefined && !destination.parentProjects.some(project =>
      project.id === saved.selection.parent?.id && project.revision === saved.selection.parent.revision)));
  const progressHint = routeChanged ? t("taskCopy.routeChanged") : status === "transferring"
    ? progress?.state === "restoring"
      ? t("taskCopy.restoring")
      : progress?.state === "importing"
        ? t("taskCopy.importing")
        : t("taskCopy.transferring")
    : status !== "ready"
      ? t(`taskCopy.${status}`)
      : undefined;
  const showProgressBar = (status === "transferring" || status === "cancelling")
    && progress !== undefined && progress.totalBytes > 0;
  const progressPercent = showProgressBar
    ? Math.max(0, Math.min(100, Math.round((progress.bytesTransferred / progress.totalBytes) * 100)))
    : 0;

  return <Modal open title={t("taskCopy.title")} description={t("taskCopy.description")} closeLabel={t("common.close")}
    size="small" className="portable-session-dialog portable-session-dialog--import" dismissOnBackdrop={!busy} onClose={close}>
    <div className="portable-session-form">
      <div className="portable-session-preview"><strong>{session.name}</strong></div>
      {status !== "complete" && <>
        <label className="portable-session-select">
          {t("taskCopy.machine")}
          <SelectControl aria-label={t("taskCopy.machine")} value={profileId} disabled={busy || uncertain}
            onChange={(event) => { attempt.current = undefined; setCancelledNotice(false); setProfileId(event.target.value); }}>
            {api.machines.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </SelectControl>
        </label>
        {destination && destination.backends.length > 0 && <>
          <label className="portable-session-select">
            {t("taskCopy.backend")}
            <SelectControl aria-label={t("taskCopy.backend")} value={backendId} disabled={busy || uncertain}
              onChange={(event) => { attempt.current = undefined; setCancelledNotice(false); setBackendId(event.target.value); }}>
              {uncertain && !destination.backends.some(backend => backend.id === backendId) && <option value={backendId}>{backendId}</option>}
              {destination.backends.map(backend => <option key={backend.id} value={backend.id}>{backend.name}</option>)}
            </SelectControl>
          </label>
          <label className="portable-session-select">
            {t("taskCopy.project")}
            <SelectControl aria-label={t("taskCopy.project")} value={parentId} disabled={busy || uncertain}
              onChange={(event) => { attempt.current = undefined; setCancelledNotice(false); setParentId(event.target.value); }}>
              <option value="">{t("taskCopy.newDirectory")}</option>
              {uncertain && parentId && !destination.parentProjects.some(project => project.id === parentId) && <option value={parentId}>{parentId}</option>}
              {destination.parentProjects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
            </SelectControl>
          </label>
        </>}
        {destination?.backends.length === 0 && <p role="status" className="portable-session-form__hint">{t("taskCopy.noBackend")}</p>}
        {!error && !destination && <p role="status" className="portable-session-form__hint">{t("taskCopy.readMachine")}</p>}
        {progressHint !== undefined && <p role="status" className="portable-session-form__hint">{progressHint}</p>}
        {status === "ready" && cancelledNotice && <p role="status" className="portable-session-form__hint">{t("taskCopy.cancelled")}</p>}
        {showProgressBar && <div className="task-copy-progress">
          <div className="task-copy-progress__track" role="progressbar" aria-label={t("taskCopy.progressLabel")}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}>
            <div className="task-copy-progress__fill" style={{ width: `${progressPercent}%` }} />
          </div>
          <span className="task-copy-progress__bytes">
            {t("taskCopy.bytesProgress", {
              transferred: formatTransferBytes(progress.bytesTransferred),
              total: formatTransferBytes(progress.totalBytes)
            })}
          </span>
        </div>}
      </>}
      {status === "complete" && receipt?.task && <>
        <div role="status" className="portable-session-done">
          <strong>{t("taskCopy.complete")}</strong>
          {receipt.task.status === PortableSessionImportStatus.IMPORTED_ACTIVATION_FAILED && <p>{t("portable.activationFailedBody", {
            reason: receipt.task.activationError?.message ?? t("portable.activationFailedTitle")
          })}</p>}
        </div>
        {receipt.skippedFileCount > 0n && <details className="portable-session-form__hint">
          <summary>{t("taskCopy.skipped", { count: receipt.skippedFileCount.toString() })}</summary>
          <ul>{receipt.skippedFiles.map(file => <li key={file.relativePath} className="task-copy-skipped-path">{file.relativePath} · {file.reason}</li>)}</ul>
        </details>}
      </>}
      {error && <p className="portable-session-form__error" role="alert">{error}</p>}
      <div className="modal__actions">
        {busy ? <Button disabled={status === "cancelling"} onClick={stop}>{t(status === "cancelling" ? "taskCopy.cancellingAction" : "taskCopy.stop")}</Button>
          : <Button disabled={opening} onClick={close}>{t(status === "ready" ? "common.cancel" : "common.close")}</Button>}
        {uncertain && api.cancel && <Button onClick={stop}>{t("taskCopy.stop")}</Button>}
        {uncertain && <Button tone={status === "unknown" ? "primary" : undefined} onClick={() => void run(true)}>{t("taskCopy.checkReceipt")}</Button>}
        {(status === "ready" || status === "retry") && <Button tone="primary" disabled={!destination || !backendId || routeChanged}
          onClick={() => void run(false)}>{t(status === "retry" ? "taskCopy.retryCopy" : "taskCopy.start")}</Button>}
        {status === "complete" && <Button tone="primary" disabled={opening} onClick={() => void open()}>{t("portable.openTask")}</Button>}
      </div>
    </div>
  </Modal>;
}

function formatTransferBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function copyError(cause: unknown, t: Translator): string {
  if (cause instanceof ConnectError) {
    if (cause.code === Code.Unimplemented) return t("taskCopy.unsupported");
    return cause.rawMessage;
  }
  return cause instanceof Error ? cause.message : t("error.unexpected");
}
