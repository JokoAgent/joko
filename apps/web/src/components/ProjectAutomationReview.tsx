import { useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import type { ProjectAutomationDecision, ProjectAutomationPreview } from "@joko/contracts";
import type { TargetView, WorkspaceView } from "../model.js";
import type { Translator } from "./types.js";
import { Button, Modal, SelectControl } from "./ui.js";

interface ReviewDevice {
  readonly profileId: string;
  readonly serverId: string;
  readonly name: string;
  readonly targets: readonly TargetView[];
  readonly workspaces: readonly WorkspaceView[];
  pending(signal: AbortSignal): Promise<readonly string[]>;
  read(targetId: string, signal: AbortSignal): Promise<ProjectAutomationPreview>;
  decide(targetId: string, decision: ProjectAutomationDecision): Promise<void>;
  refresh(): Promise<void>;
}

export interface ProjectReviewRequest {
  readonly profileId: string;
  readonly targetIds: readonly string[];
}

function choices(devices: readonly ReviewDevice[]) {
  return devices.flatMap(device => {
    const projects = new Set(device.workspaces.filter(workspace => workspace.kind === "userProject").map(workspace => workspace.id));
    return device.targets.filter(target => projects.has(target.workspaceId) && target.trusted && !target.archived && !target.remoteWorkspace)
      .map(target => ({
        device, target, key: JSON.stringify([device.serverId, device.profileId, target.id, String(target.revision)]),
        label: [device.name, target.workspaceName, target.name, target.backendId]
          .filter((name, index, names) => name && names.indexOf(name) === index).join(" · ")
      }));
  });
}

export function ProjectAutomationReview({ devices, request, t, onSuccess }: {
  readonly devices: readonly ReviewDevice[];
  readonly request: ProjectReviewRequest | undefined;
  readonly t: Translator;
  readonly onSuccess: (message: string) => void;
}): JSX.Element | null {
  const sources = choices(devices);
  const scope = JSON.stringify(sources.map(source => source.key));
  const live = useRef({ sources, devices });
  useLayoutEffect(() => { live.current = { sources, devices }; });
  const [pending, setPending] = useState<readonly string[]>([]);
  const [selection, select] = useState<string>();
  const [refresh, reload] = useState(0);
  const [preview, setPreview] = useState<ProjectAutomationPreview>();
  const [failed, setFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const selected = sources.find(source => source.key === selection);
  const current = preview && selected?.target.id === preview.targetId &&
    selected.device.profileId === preview.connectionId && selected.device.serverId === preview.serverId ? preview : undefined;
  useEffect(() => {
    const abort = new AbortController();
    const { sources, devices } = live.current;
    void Promise.all(devices.map(async device => {
      if (!sources.some(source => source.device === device)) return [];
      try {
        const ids = await device.pending(abort.signal);
        return sources.filter(source => source.device === device && ids.includes(source.target.id)).map(source => source.key);
      } catch { return []; }
    })).then(ids => { if (!abort.signal.aborted) setPending(ids.flat()); });
    return () => abort.abort();
  }, [scope, refresh]);
  useEffect(() => {
    if (!request) return;
    const source = live.current.sources.find(item => item.device.profileId === request.profileId && request.targetIds.includes(item.target.id));
    if (source) select(source.key);
  }, [request]);
  useEffect(() => {
    const abort = new AbortController();
    setPreview(undefined);
    setFailed(false);
    setConfirmRevoke(false);
    const source = live.current.sources.find(item => item.key === selection);
    if (!source) {
      select(undefined);
      return;
    }
    void source.device.read(source.target.id, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      if (result.targetId !== source.target.id || result.connectionId !== source.device.profileId ||
        result.serverId !== source.device.serverId) setFailed(true);
      else setPreview(result);
    }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [selection, refresh, scope]);
  if (!sources.length) return null;
  const decide = async (revoke: boolean) => {
    if (!selected || !current || submitting) return;
    setSubmitting(true);
    try {
      await selected.device.decide(selected.target.id, { preview: current, revoke });
      select(undefined);
      reload(value => value + 1);
      onSuccess(t(revoke ? "scheduler.reviewRevoked" : "scheduler.projectReconciled", { name: selected.label }));
      await selected.device.refresh().catch(() => undefined);
    } catch {
      setPreview(undefined);
      setFailed(true);
      setConfirmRevoke(false);
    } finally { setSubmitting(false); }
  };
  return <>
    <Button onClick={() => select(sources.find(source => pending.includes(source.key))?.key ?? sources[0]!.key)}>
      {t("scheduler.reviewFiles")}{pending.length > 0 && ` (${pending.length})`}
    </Button>
    <Modal open={!!selected} title={t("scheduler.reviewFiles")} description=".joko/automations/schedules.json"
      onClose={() => { if (!submitting) select(undefined); }}>
      <div className="schedule-project-review">
        <SelectControl aria-label={t("scheduler.reviewProject")} disabled={submitting} value={selection ?? ""}
          onChange={event => select(event.target.value)}>
          {sources.map(source => <option value={source.key} key={source.key}>
            {source.label}{pending.includes(source.key) ? ` · ${t("scheduler.reviewPending")}` : ""}
          </option>)}
        </SelectControl>
        {failed ? <p role="alert">{t("scheduler.reviewFailed")}</p> : !current ? <p>{t("common.loading")}</p> : confirmRevoke ?
          <><p>{t("scheduler.reviewRevokeBody")}</p><p>{current.activeNames.join(" · ")}</p></> : <>
          <p>{t(current.state === "pending" ? "scheduler.reviewSummary" : current.state === "current" ?
            "scheduler.reviewCurrent" : current.state === "missing" ? "scheduler.reviewMissing" : "scheduler.reviewInvalid")}</p>
          {current.configHash && <small>SHA-256 · {current.configHash}</small>}
          {current.removedNames.length > 0 && <p>{t("scheduler.reviewRemove")} · {current.removedNames.join(" · ")}</p>}
          {current.entries.map(entry => <details key={entry.id}>
            <summary>{t(entry.change === "added" ? "scheduler.reviewAdd" : entry.change === "updated" ?
              "scheduler.reviewUpdate" : "scheduler.reviewKeep")} · {entry.name} ({entry.id})</summary>
            <pre dir="ltr">{entry.details}</pre>
          </details>)}
        </>}
      </div>
      <div className="modal__actions schedule-project-remove-actions">
        <Button disabled={submitting} onClick={() => confirmRevoke ? setConfirmRevoke(false) : select(undefined)}>{t("common.cancel")}</Button>
        {failed && <Button onClick={() => reload(value => value + 1)}>{t("common.retry")}</Button>}
        {current && (current.hasApproval || current.activeNames.length > 0) &&
          <Button tone="danger" disabled={submitting} onClick={() => confirmRevoke ? void decide(true) : setConfirmRevoke(true)}>
            {t(confirmRevoke ? "scheduler.reviewRevokeConfirm" : "scheduler.reviewRevoke")}
          </Button>}
        {current?.state === "pending" && !confirmRevoke &&
          <Button tone="primary" disabled={submitting} onClick={() => void decide(false)}>{t("scheduler.reviewApprove")}</Button>}
      </div>
    </Modal>
  </>;
}
