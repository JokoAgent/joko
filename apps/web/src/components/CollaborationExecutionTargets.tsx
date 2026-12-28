import { useEffect, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import type { CollaborationExecutionView, CollaborationGoalView, DevicePeerView, OperationApi, PairedWorkerActionView, PairedWorkerView, PermissionMode } from "../model.js";
import { partnerSourceKey } from "../partner-sources.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";
import { ModelSpeedControl } from "./ModelSpeedControl.js";
import { PartnerAvatarProvider } from "./PartnerAvatar.js";
import { WorkerIdentityPicker } from "./WorkerIdentityPicker.js";

export type WorkerDestination = Pick<Extract<PairedWorkerActionView, { kind: "open" }>, "device" | "serverId" | "project" | "providerId" | "modelId" | "effort" | "fastMode" | "permissionMode" | "workingDirectory" | "partner">;
export function pairedWorkerPermission(project: WorkerDestination["project"], preference: PermissionMode | undefined) {
  return (preference === "auto" || preference === "bypassPermissions") && project.permissionModes?.includes(preference)
    ? preference : "ask";
}

export function CollaborationExecutionTargets({ goal, load, t, choose, defaultPermissionMode, savedPermissionMode, controller }: {
  goal: CollaborationGoalView | import("../model.js").CollaborationDraftLeadView; load: NonNullable<OperationApi["listCollaborationExecutionTargets"]>; t: Translator;
  choose?: (value: WorkerDestination | null | undefined) => void;
  defaultPermissionMode?: PermissionMode;
  savedPermissionMode?: PermissionMode;
  controller?: AppController;
}) {
  const [devices, setDevices] = useState<readonly DevicePeerView[]>();
  const [selected, setSelected] = useState("");
  const [projectId, setProjectId] = useState(""), [destination, setDestination] = useState<WorkerDestination>();
  const modelKey = destination ? JSON.stringify([destination.providerId, destination.modelId]) : "";
  const model = destination?.project.models.find(item => item.providerId === destination.providerId && item.modelId === destination.modelId);
  const preferred = destination && pairedWorkerPermission(destination.project, defaultPermissionMode);
  const [catalog, setCatalog] = useState<CollaborationExecutionView["catalog"]>();
  const [error, setError] = useState(false), [busy, setBusy] = useState(false);
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => flight.current?.abort(), []);

  function select(value: WorkerDestination | null | undefined) {
    setDestination(value ?? undefined);
    choose?.(value);
  }

  async function read(device?: DevicePeerView) {
    flight.current?.abort();
    const request = new AbortController(); flight.current = request;
    select(null); setProjectId("");
    setError(false); setBusy(true); setCatalog(undefined); setSelected(device?.route.targetDeviceId ?? "");
    if (!device) setDevices(undefined);
    try {
      const response = await load(goal, device?.route, request.signal);
      if (request.signal.aborted) return;
      if (device) setCatalog(response.catalog);
      else setDevices(response.devices);
    } catch { if (!request.signal.aborted) setError(true); }
    finally { if (!request.signal.aborted) setBusy(false); }
  }
  const savedSources = controller?.state.profiles?.filter(profile => profile.serverId === catalog?.serverId
    && controller.state.partnerSources?.some(source => source.key === partnerSourceKey(profile) && source.status === "online"));
  const avatarKey = savedSources?.length === 1 ? partnerSourceKey(savedSources[0]!) : undefined;
  const workerIdentity = destination && catalog?.partners && <WorkerIdentityPicker partners={catalog.partners} selected={destination.partner}
    deviceName={devices?.find(device => device.route.targetDeviceId === selected)?.name} t={t}
    onChange={partner => select({ ...destination, partner })} />;
  return <section aria-label={t("collaboration.executionComputers")}>
    <Button type="button" onClick={() => void read()}>{t("collaboration.readExecutionComputers")}</Button>
    {(devices || busy || error) && <Button type="button" onClick={() => {
      flight.current?.abort(); setDevices(undefined); setCatalog(undefined); setSelected(""); setBusy(false); setError(false); select(undefined);
    }}>{t("collaboration.useLocalComputer")}</Button>}
    {devices && (devices.length ? <label>{t("collaboration.executionComputers")}
      <select value={selected} onChange={event => {
        const device = devices.find(item => item.route.targetDeviceId === event.currentTarget.value);
        if (device) void read(device);
      }}><option disabled value="">{t("collaboration.chooseExecutionComputer")}</option>
        {devices.map(device => <option key={device.route.targetDeviceId} value={device.route.targetDeviceId}>{device.name}</option>)}
      </select></label> : <p>{t("collaboration.noExecutionComputers")}</p>)}
    {busy && <span role="status">{t("common.loading")}</span>}
    {error && <span role="alert">{t("collaboration.executionUnavailable")}</span>}
    {catalog?.supportsWorkerCommands && choose && <>
      <label>{t("subagents.target")}<select value={projectId} onChange={event => {
        setProjectId(event.currentTarget.value); select(null);
      }}><option disabled value="">—</option>{catalog.targets.map(project => <option key={project.targetId} value={project.targetId}>{project.displayName} · {project.backendId}</option>)}</select></label>
      <label>{t("controls.model")}<select value={modelKey} disabled={!projectId} onChange={event => {
        const key = event.currentTarget.value, project = catalog.targets.find(item => item.targetId === projectId);
        const model = project?.models.find(item => JSON.stringify([item.providerId, item.modelId]) === key);
        const device = devices?.find(item => item.route.targetDeviceId === selected);
        select(project && model && device ? { device: device.route, serverId: catalog.serverId, project,
          providerId: model.providerId, modelId: model.modelId,
          permissionMode: savedPermissionMode && pairedWorkerPermission(project, savedPermissionMode) } : null);
      }}><option disabled value="">—</option>{catalog.targets.find(project => project.targetId === projectId)?.models.map(model => {
        const key = JSON.stringify([model.providerId, model.modelId]);
        return <option key={key} value={key}>{model.displayName} · {model.providerId}</option>;
      })}</select></label>
      {destination && model && <>
        {controller && avatarKey ? <PartnerAvatarProvider controller={controller} ownerKey={avatarKey} sourceKey={avatarKey}>
          {workerIdentity}
        </PartnerAvatarProvider> : workerIdentity}
        {catalog.supportsWorkerDirectory && <label>{t("collaboration.workerDirectory")}<input value={destination.workingDirectory ?? ""} maxLength={4096}
          onChange={event => select({ ...destination, workingDirectory: event.currentTarget.value || undefined })} /></label>}
        {!!model.efforts?.length && <label>{t("controls.effort")}<select value={destination.effort ?? ""} onChange={event => select({ ...destination, effort: event.currentTarget.value || undefined })}>
          <option value="">{t("settings.backendNativeDefault")}</option>{model.efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
        </select></label>}
        {(model.supportsFast || model.supportsUltrafast) && <ModelSpeedControl value={destination.fastMode ?? false}
          supportsFast={model.supportsFast === true} supportsUltrafast={model.supportsUltrafast} t={t} onChange={fastMode => select({ ...destination, fastMode })} />}
        {!!destination.project.permissionModes?.length && <label>{t("controls.permission")}<select value={destination.permissionMode ?? "default"}
          onChange={event => {
            const mode = event.currentTarget.value;
            if (mode === "default") select({ ...destination, permissionMode: undefined });
            else if (mode === "ask" || (mode === "auto" || mode === "bypassPermissions") && destination.project.permissionModes?.includes(mode)) {
              select({ ...destination, permissionMode: mode });
            }
          }}>
          <option value="default">{t("extensions.tasks.followDefault")} · {t(preferred === "auto" ? "permission.auto"
            : preferred === "bypassPermissions" ? "permission.full" : "permission.ask")}</option>
          <option value="ask">{t("permission.ask")}</option>
          {destination.project.permissionModes.includes("auto") && <option value="auto">{t("permission.auto")}</option>}
          {destination.project.permissionModes.includes("bypassPermissions") && <option value="bypassPermissions">{t("permission.full")}</option>}
        </select></label>}
      </>}
    </>}
    {catalog && (catalog.targets.length ? <ul>{catalog.targets.map(project => <li key={project.targetId}>{project.displayName} · {project.backendId}
      <ul>{project.models.map(model => <li key={JSON.stringify([model.providerId, model.modelId])}>{model.displayName || model.modelId} · {model.providerId}</li>)}</ul>
    </li>)}</ul> : <p>{t("collaboration.noExecutionProjects")}</p>)}
  </section>;
}

export function PairedWorkerRow({ worker, run, disabled, t }: { worker: PairedWorkerView; disabled: boolean; t: Translator;
  run: (action: PairedWorkerActionView) => Promise<boolean> }) {
  const [message, setMessage] = useState("");
  const terminal = worker.state === "released" || worker.state === "archived";
  return <section aria-label={worker.label}><h4>{worker.label} · {worker.deviceName}{worker.executionDeviceReachable !== undefined
    && <> · {t(worker.executionDeviceReachable ? "machine.online" : "machine.offline")}</>}</h4>
    <p>{[worker.role, worker.partner?.displayName, t(worker.openingRejected ? "collaboration.pairedOpenRejected" : `collaboration.pairedState.${worker.state}`)].filter(Boolean).join(" · ")}
      {worker.executionDeviceReachable && worker.executionTurnRunning !== undefined && <> · {t(worker.executionTurnRunning ? "session.running" : "session.idle")}</>}</p>
    {worker.workingDirectory && <p>{t("settings.workingDirectory")} <code>{worker.workingDirectory}</code></p>}
    {(worker.effort || worker.fastMode || worker.permissionMode) && <p>{[
      worker.effort, worker.fastMode && t(worker.fastMode === "ultrafast" ? "controls.ultrafast" : "controls.fast"),
      worker.permissionMode && t(worker.permissionMode === "bypassPermissions" ? "permission.full" : worker.permissionMode === "auto" ? "permission.auto" : "permission.ask")
    ].filter(Boolean).join(" · ")}</p>}
    {worker.lastQueueItemId && <p>{t("collaboration.pairedQueueReceipt")} <code>{worker.lastQueueItemId}</code></p>}
    {worker.lastInterrupt && worker.lastInterrupt.queueItemId === "" &&
      <p>{t(`collaboration.stopOutcome.${worker.lastInterrupt.stopOutcome}`)}</p>}
    {worker.lastInterrupt && worker.lastInterrupt.queueItemId !== "" && worker.lastInterrupt.queueItemId === worker.lastQueueItemId &&
      <p>{t(worker.lastInterrupt.stopOutcome === "notRunning" ? "collaboration.pairedInterruptIdle" : `collaboration.interruptOutcome.${worker.lastInterrupt.stopOutcome}`)}</p>}
    {worker.state === "ready" && <form onSubmit={event => {
      event.preventDefault(); if (message.trim()) void run({ kind: "send", worker, message: message.trim() })
        .then(ok => { if (ok) setMessage(current => current === message ? "" : current); });
    }}><label>{t("collaboration.workerInitialAssignment")}<textarea value={message} maxLength={32_000} required onChange={event => setMessage(event.target.value)} /></label>
      <Button type="submit" disabled={disabled || !message.trim()}>{t("collaboration.send")}</Button>
      {worker.executionDeviceReachable && worker.executionTurnRunning !== undefined && <Button type="button" disabled={disabled || !message.trim()}
        onClick={() => void run({ kind: "interrupt", worker, message: message.trim() })
          .then(ok => { if (ok) setMessage(current => current === message ? "" : current); })}>{t("collaboration.interrupt")}</Button>}
      {worker.executionDeviceReachable && worker.executionTurnRunning === true && <Button type="button" disabled={disabled}
        onClick={() => void run({ kind: "stop", worker })}>{t("collaboration.stopTurn")}</Button>}
    </form>}
    {worker.state === "released" && <p className="muted">{t("collaboration.pairedReleaseNotice")}</p>}
    {!terminal && <div>
      {worker.state !== "ready" && <Button disabled={disabled} onClick={() => void run({ kind: "retry", worker })}>{t("common.retry")}</Button>}
      <Button disabled={disabled || worker.state === "archiving" || worker.state === "releasing"} title={t("collaboration.pairedReleaseNotice")} onClick={() => void run({ kind: "release", worker })}>{t("collaboration.releaseBinding")}</Button>
      <Button disabled={disabled || worker.state === "archiving" || worker.state === "releasing"} onClick={() => void run({ kind: "archive", worker })}>{t("collaboration.archiveWorker")}</Button>
    </div>}
  </section>;
}
