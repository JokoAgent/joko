import { useEffect, useEffectEvent, useRef, useState, type JSX } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { ProjectClonePhase as Phase, ProjectImportFailure as Failure, ProjectImportState as State,
  type ProjectCreationDraft, type ProjectImportJob } from "@joko/contracts";
import type { ProjectCreationClient, ProjectCreationReceipt } from "@joko/connection-transport";
import type { AppController } from "../controller.js";
import { forgetProjectCreation, pendingProjectCreations, projectCreationOwner } from "../project-creation-receipts.js";
import type { Translator } from "./types.js";
import { Button, formatBytes } from "./ui.js";

function status(job: ProjectImportJob, t: Translator) {
  if (job.state === State.CANCELLING) return t("projectCreation.stopping");
  if (job.state === State.COMPLETED) return t("projectCreation.finished");
  if (job.state === State.FAILED) {
    switch (job.failure) {
      case Failure.CANCELLED: return t("projectCreation.stopped");
      case Failure.AUTH_FAILED: return t("projectCreation.auth");
      case Failure.NOT_FOUND: return t("projectCreation.notFound");
      case Failure.DISK_FULL: return t("projectCreation.disk");
      case Failure.NETWORK_ERROR: return t("projectCreation.network");
      case Failure.GIT_UNAVAILABLE: return t("projectCreation.git");
      case Failure.STALLED_TIMEOUT: return t("projectCreation.stalled");
      case Failure.TIMEOUT: return t("projectCreation.timeout");
      case Failure.DIRECTORY_NOT_EMPTY: return t("projectCreation.empty");
      case Failure.CHANGED: return t("projectCreation.changed");
      default: return t("projectCreation.failed");
    }
  }
  switch (job.progress?.phase) {
    case Phase.ENUMERATING: return t("projectCreation.enumerating");
    case Phase.COUNTING: return t("projectCreation.counting");
    case Phase.COMPRESSING: return t("projectCreation.compressing");
    case Phase.RECEIVING: return t("projectCreation.receiving");
    case Phase.RESOLVING: return t("projectCreation.resolving");
    case Phase.CHECKOUT: return t("projectCreation.checkout");
    case Phase.FILTERING: return t("projectCreation.filtering");
    default: return t("projectCreation.connecting");
  }
}

interface Props {
  controller: AppController;
  t: Translator;
  operationId?: string;
  onRetry: (draft: ProjectCreationDraft) => void;
  onCreated?: (id: string) => void;
  onDismiss?: () => void;
}

export function ProjectImports(props: Props): JSX.Element | null {
  const owner = projectCreationOwner(props.controller);
  return owner ? <Imports key={owner.key + (props.operationId ?? "")} {...props} owner={owner} /> : null;
}

type Row = { id: string; receipt?: ProjectCreationReceipt; job?: ProjectImportJob };

function Imports({ owner, controller, t, operationId, onCreated, onRetry, onDismiss }: Props & {
  owner: NonNullable<ReturnType<typeof projectCreationOwner>>;
}): JSX.Element | null {
  const [rows, setRows] = useState<Row[]>([]);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision(before => before + 1);
  const api = useRef<ProjectCreationClient | undefined>(undefined);
  const refreshed = useRef(new Set<string>());
  const refresh = useEffectEvent(async () => { await controller.refresh(); });
  const createApi = useEffectEvent((signal: AbortSignal) => controller.projectCreation?.(signal));
  useEffect(() => {
    const lifetime = new AbortController();
    const port = createApi(lifetime.signal);
    if (!port || port.connectionId !== owner.id) { setFailed(true); return; }
    api.current = port;
    setBusy(false);
    const active = () => !lifetime.signal.aborted && port === api.current;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      const keys = operationId ? [operationId] : pendingProjectCreations(owner.profile);
      try {
        const jobs = (await port.list()).filter(job => !operationId || job.operationId === operationId);
        if (!active()) return;
        const next: Row[] = jobs.map(job => ({ id: job.operationId, job }));
        for (const id of keys) {
          if (jobs.some(job => job.operationId === id)) continue;
          const receipt = await port.read(id);
          if (!active()) return;
          next.push({ id, receipt });
        }
        let pending = false;
        for (const { id, job, receipt } of next) {
          if (job?.state === State.CLONING || job?.state === State.CANCELLING || receipt?.state === "pending") pending = true;
          if (job?.state === State.COMPLETED || receipt?.state === "created") {
            if (!refreshed.current.has(id)) {
              await refresh();
              if (!active()) return;
              refreshed.current.add(id);
            }
            forgetProjectCreation(owner.profile, id);
          }
          if (job?.state === State.FAILED) forgetProjectCreation(owner.profile, id);
        }
        setRows(next);
        setFailed(false);
        if (pending) timer = setTimeout(() => { void load(); }, 1200);
      } catch (error) {
        if (active() && (keys.length || ConnectError.from(error).code !== Code.Unimplemented)) setFailed(true);
      }
    };
    void load();
    window.addEventListener("focus", reload);
    const updateReceipt = (event: StorageEvent) => { if (!event.key || event.key.startsWith("joko.project-creation.v1.")) reload(); };
    window.addEventListener("storage", updateReceipt);
    return () => {
      lifetime.abort();
      api.current = undefined;
      clearTimeout(timer);
      window.removeEventListener("focus", reload);
      window.removeEventListener("storage", updateReceipt);
    };
  }, [owner.id, owner.profile, operationId, revision]);

  const change = async (id: string, action: "cancel" | "dismiss" | "forget") => {
    const port = api.current;
    if (!port || busy || projectCreationOwner(controller)?.key !== owner.key) return;
    setBusy(true);
    try {
      if (action === "cancel") await port.cancel(id);
      if (action === "dismiss") await port.dismiss(id);
      if (api.current !== port) return;
      if (action !== "cancel") {
        forgetProjectCreation(owner.profile, id);
        if (operationId) { onDismiss?.(); return; }
      }
      reload();
    } catch { if (api.current === port) setFailed(true); }
    finally { if (api.current === port) setBusy(false); }
  };

  if (!operationId && !failed && !rows.length) return null;
  return <section className="project-imports" aria-label={t("projectCreation.transfers")}>
    {!operationId && <h2>{t("projectCreation.transfers")}</h2>}
    {failed && <div role="alert">{t("projectCreation.unknown")} <Button onClick={reload}>{t("projectCreation.checkAgain")}</Button></div>}
    {!failed && !rows.length && <p role="status">{t("projectCreation.pending")}</p>}
    {rows.map(({ id, job, receipt }) => {
      const active = job?.state === State.CLONING || job?.state === State.CANCELLING || receipt?.state === "pending";
      const success = job?.state === State.COMPLETED ? job.targetId : receipt?.state === "created" ? receipt.targetId : undefined;
      const progress = job?.progress;
      const unknown = receipt?.state === "uncertain";
      const label = job ? status(job, t) : success ? t("projectCreation.finished") : active ? t("projectCreation.pending")
        : unknown ? t("projectCreation.unknown") : receipt?.state === "cancelled" ? t("projectCreation.stopped")
        : receipt?.state === "failed" && receipt.code === "EFFECT_OUTCOME_UNKNOWN" ? t("projectCreation.interrupted") : t("projectCreation.failed");
      return <article className="project-import" key={id}>
        <strong dir="auto">{job?.draft?.displayName || job?.serverPath || id}</strong>
        {job?.draft?.repositoryUrl && <bdi dir="ltr">{job.draft.repositoryUrl}</bdi>}
        {job?.draft?.displayName && <bdi dir="ltr">{job.serverPath}</bdi>}
        <span role="status">{label}</span>
        {active && <><progress max={100} value={progress?.percent} aria-label={label} />
          <small>{[progress?.percent === undefined ? "" : progress.percent + "%",
            progress?.done === undefined ? "" : String(progress.done) + (progress.total ? " / " + progress.total : ""),
            progress?.bytes === undefined ? "" : formatBytes(Number(progress.bytes)),
            progress?.bytesPerSecond === undefined ? "" : formatBytes(Number(progress.bytesPerSecond)) + "/s"].filter(Boolean).join(" · ")}</small></>}
        {job?.state === State.FAILED && <small>{t(job.exitUnconfirmed ? "projectCreation.process" : "projectCreation.partial")}</small>}
        <div className="modal__actions">
          {job?.state === State.CLONING && <Button disabled={busy} onClick={() => void change(id, "cancel")}>{t("projectCreation.cancel")}</Button>}
          {job?.state === State.FAILED && !job.exitUnconfirmed && job.draft && <Button disabled={busy}
            onClick={() => onRetry({ ...job.draft!, replaceImportOperationId: id })}>{t("projectCreation.retry")}</Button>}
          {unknown && <Button onClick={reload}>{t("projectCreation.checkAgain")}</Button>}
          {!active && <Button disabled={busy} onClick={() => void change(id, job ? "dismiss" : "forget")}>
            {unknown ? t("projectCreation.ignore") : t("common.dismiss")}</Button>}
          {success && onCreated && <Button tone="primary" onClick={() => onCreated(success)}>{t("projectCreation.open")}</Button>}
        </div>
      </article>;
    })}
  </section>;
}
