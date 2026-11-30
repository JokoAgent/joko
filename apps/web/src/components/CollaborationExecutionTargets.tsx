import { useEffect, useRef, useState } from "react";
import type { CollaborationExecutionView, CollaborationGoalView, DevicePeerView, OperationApi, PairedWorkerActionView, PairedWorkerView } from "../model.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export type WorkerDestination = Pick<Extract<PairedWorkerActionView, { kind: "open" }>, "device" | "serverId" | "project" | "providerId" | "modelId">;
export function CollaborationExecutionTargets({ goal, load, t, choose }: {
  goal: CollaborationGoalView; load: NonNullable<OperationApi["listCollaborationExecutionTargets"]>; t: Translator;
  choose?: (value: WorkerDestination | null | undefined) => void;
}) {
  const [devices, setDevices] = useState<readonly DevicePeerView[]>();
  const [selected, setSelected] = useState("");
  const [projectId, setProjectId] = useState(""), [modelKey, setModelKey] = useState("");
  const [catalog, setCatalog] = useState<CollaborationExecutionView["catalog"]>();
  const [error, setError] = useState(false), [busy, setBusy] = useState(false);
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => flight.current?.abort(), []);

  async function read(device?: DevicePeerView) {
    flight.current?.abort();
    const request = new AbortController(); flight.current = request;
    choose?.(null); setProjectId(""); setModelKey("");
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
  return <section aria-label={t("collaboration.executionComputers")}>
    <Button type="button" onClick={() => void read()}>{t("collaboration.readExecutionComputers")}</Button>
    {(devices || busy || error) && <Button type="button" onClick={() => {
      flight.current?.abort(); setDevices(undefined); setCatalog(undefined); setSelected(""); setBusy(false); setError(false); choose?.(undefined);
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
        setProjectId(event.currentTarget.value); setModelKey(""); choose(null);
      }}><option disabled value="">—</option>{catalog.targets.map(project => <option key={project.targetId} value={project.targetId}>{project.displayName} · {project.backendId}</option>)}</select></label>
      <label>{t("controls.model")}<select value={modelKey} disabled={!projectId} onChange={event => {
        const key = event.currentTarget.value, project = catalog.targets.find(item => item.targetId === projectId);
        const model = project?.models.find(item => JSON.stringify([item.providerId, item.modelId]) === key);
        const device = devices?.find(item => item.route.targetDeviceId === selected);
        setModelKey(key); choose(project && model && device ? { device: device.route, serverId: catalog.serverId, project,
          providerId: model.providerId, modelId: model.modelId } : null);
      }}><option disabled value="">—</option>{catalog.targets.find(project => project.targetId === projectId)?.models.map(model => {
        const key = JSON.stringify([model.providerId, model.modelId]);
        return <option key={key} value={key}>{model.displayName} · {model.providerId}</option>;
      })}</select></label>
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
  return <section aria-label={worker.label}><h4>{worker.label} · {worker.deviceName}</h4>
    <p>{worker.role} · {t(`collaboration.pairedState.${worker.state}`)}</p>
    {worker.lastQueueItemId && <p>{t("collaboration.pairedQueueReceipt")} <code>{worker.lastQueueItemId}</code></p>}
    {worker.state === "ready" && <form onSubmit={event => {
      event.preventDefault(); if (message.trim()) void run({ kind: "send", worker, message: message.trim() }).then(ok => { if (ok) setMessage(""); });
    }}><label>{t("collaboration.workerInitialAssignment")}<textarea value={message} maxLength={32_000} required onChange={event => setMessage(event.target.value)} /></label>
      <Button type="submit" disabled={disabled || !message.trim()}>{t("collaboration.send")}</Button>
    </form>}
    {!terminal && <div>
      {worker.state !== "ready" && <Button disabled={disabled} onClick={() => void run({ kind: "retry", worker })}>{t("common.retry")}</Button>}
      <Button disabled={disabled || worker.state === "archiving" || worker.state === "releasing"} onClick={() => void run({ kind: "release", worker })}>{t("collaboration.releaseBinding")}</Button>
      <Button disabled={disabled || worker.state === "archiving" || worker.state === "releasing"} onClick={() => void run({ kind: "archive", worker })}>{t("collaboration.archiveWorker")}</Button>
    </div>}
  </section>;
}
