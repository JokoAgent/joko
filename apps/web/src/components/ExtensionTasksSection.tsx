import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { PermissionMode, encodeModelSpeed, decodeModelSpeed, type ExtensionTaskPreferences, type ExtensionTaskRoute, type ExtensionBackgroundTask } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { ExtensionCatalogEntryView } from "../model.js";
import type { RunAction, Translator } from "./types.js";
import { InteractionDialog } from "./InteractionDialog.js";
import { Button, Modal } from "./ui.js";
import { ModelSpeedControl } from "./ModelSpeedControl.js";
import "./extension-network.css";

const routeKey = (route: Pick<ExtensionTaskRoute, "backendId" | "providerId" | "modelId">) => JSON.stringify([route.backendId, route.providerId, route.modelId]);
export function ExtensionTasksSection({ controller, extension, disabled, t, runAction }: {
  readonly controller: AppController; readonly extension: ExtensionCatalogEntryView; readonly disabled: boolean; readonly t: Translator; readonly runAction: RunAction;
}): JSX.Element | null {
  const [state, setState] = useState<ExtensionTaskPreferences>(), [background, setBackground] = useState<ExtensionBackgroundTask[]>([]);
  const [model, setModel] = useState<ExtensionTaskRoute>(), [targetId, setTargetId] = useState<string>(), [permission, setPermission] = useState(PermissionMode.ASK);
  const [workerPermission, setWorkerPermission] = useState<PermissionMode>();
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(false), [refresh, setRefresh] = useState(0);
  const [retry, setRetry] = useState<{ readonly taskId: string; readonly existingIds: ReadonlySet<string> }>();
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const lifetime = useMemo(() => ({ abort: new AbortController(), busy: false }), [extension.id]);
  useEffect(() => { if (lifetime.abort.signal.aborted) lifetime.abort = new AbortController(); return () => lifetime.abort.abort(); }, [lifetime]);
  useEffect(() => {
    const abort = new AbortController(), signal = AbortSignal.any([abort.signal, lifetime.abort.signal]), api = controllerRef.current.extensionTaskApi?.();
    if (!api) return;
    void api.getPreferences({ extensionId: extension.id }, { signal }).then(result => {
      if (signal.aborted || !result.preferences) return;
      setState(result.preferences); setModel(result.preferences.model); setTargetId(result.preferences.targetId); setPermission(result.preferences.permissionMode);
      setWorkerPermission(result.preferences.workerPermissionMode === PermissionMode.AUTO || result.preferences.workerPermissionMode === PermissionMode.BYPASS_PERMISSIONS ? result.preferences.workerPermissionMode : undefined);
      setConfirmFullAccess(false);
    }).catch(() => { if (!signal.aborted) setState(undefined); });
    void api.listBackgroundTasks({ extensionId: extension.id }, { signal }).then(result => { if (!signal.aborted) setBackground(result.tasks); })
      .catch(() => { if (!signal.aborted) setError(true); });
    return () => abort.abort();
  }, [extension.id, extension.revision, refresh, lifetime]);
  const selected = state?.extensionId === extension.id ? state : undefined;
  const declared = extension.permissions.some(item => item.id === "runtime-hidden-tasks");
  const interaction = retry === undefined ? undefined : controller.state.snapshot.interactions.find(candidate => candidate.sessionId === retry.taskId
    && candidate.kind === "permission" && candidate.permissionSubject?.kind === "customTool"
    && candidate.permissionSubject.toolId === "plugin_managed_task" && !retry.existingIds.has(candidate.id));
  if (!selected?.showPreferences && !declared && !background.length && !selected?.writeRequests.length) return null;
  const chosen = selected?.models.find(item => item.route && model && routeKey(item.route) === routeKey(model));
  const run = async (work: () => Promise<void>) => {
    if (disabled || lifetime.busy) return; lifetime.busy = true; setBusy(true); setError(false);
    try { await work(); lifetime.abort.signal.throwIfAborted(); } catch { if (!lifetime.abort.signal.aborted) setError(true); }
    finally { lifetime.busy = false; if (!lifetime.abort.signal.aborted) setBusy(false); }
  };
  const effectiveWorkerPermission = permission === PermissionMode.BYPASS_PERMISSIONS
    ? (workerPermission === PermissionMode.AUTO || workerPermission === PermissionMode.BYPASS_PERMISSIONS ? workerPermission : undefined)
    : permission === PermissionMode.AUTO
      ? (workerPermission === PermissionMode.AUTO ? PermissionMode.AUTO : undefined)
      : undefined;
  const savePreferences = () => {
    if (!selected) return;
    void run(async () => {
      const api = controller.extensionTaskApi?.(); if (!api) throw new Error("Connection unavailable.");
      const result = await api.updatePreferences({ extensionId: extension.id, expectedRevision: selected.revision, model, targetId, permissionMode: permission,
        ...(effectiveWorkerPermission === undefined ? {} : { workerPermissionMode: effectiveWorkerPermission }) }, { signal: lifetime.abort.signal });
      lifetime.abort.signal.throwIfAborted();
      setConfirmFullAccess(false);
      setState(result.preferences);
    });
  };
  const needsFullAccessConfirmation = selected !== undefined
    && ((permission === PermissionMode.BYPASS_PERMISSIONS && selected.permissionMode !== PermissionMode.BYPASS_PERMISSIONS)
      || (effectiveWorkerPermission === PermissionMode.BYPASS_PERMISSIONS && selected.workerPermissionMode !== PermissionMode.BYPASS_PERMISSIONS));
  return <section className="extension-network" aria-label={t("extensions.tasks.title")}>
    {selected?.showPreferences && <form onSubmit={event => {
      event.preventDefault();
      if (needsFullAccessConfirmation) { setConfirmFullAccess(true); return; }
      savePreferences();
    }}>
      <h3>{t("extensions.tasks.title")}</h3>
      <label><span>{t("extensions.tasks.model")}</span><select value={model ? routeKey(model) : ""} disabled={disabled || busy} onChange={event => {
        setModel(selected.models.find(item => item.route && routeKey(item.route) === event.target.value)?.route);
      }}><option value="">{t("extensions.tasks.followDefault")}</option>{selected.models.map(item => item.route && <option key={routeKey(item.route)} value={routeKey(item.route)}>{item.name} · {item.route.backendId} · {item.route.providerId}</option>)}</select></label>
      {model && <><label><span>{t("extensions.tasks.effort")}</span><select disabled={disabled || busy || !chosen?.efforts.length} value={model.effort ?? ""} onChange={event => setModel({ ...model, effort: event.target.value || undefined })}>
        <option value="">{t("extensions.tasks.followDefault")}</option>{chosen?.efforts.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
        <ModelSpeedControl value={decodeModelSpeed(model)} supportsFast={chosen?.supportsFastMode === true} supportsUltrafast={chosen?.supportsUltrafastMode}
          disabled={disabled || busy} t={t} onChange={speed => setModel({ ...model, ...encodeModelSpeed(speed) })} /></>}
      {selected.tasksAvailable && <><label><span>{t("extensions.tasks.directory")}</span><select value={targetId ?? ""} disabled={disabled || busy} onChange={event => setTargetId(event.target.value || undefined)}>
        <option value="">{t("extensions.tasks.privateDirectory")}</option>{selected.directories.filter(item => !model || item.backendId === model.backendId).map(item => <option key={item.targetId} value={item.targetId}>{item.name}</option>)}</select></label>
        <label><span>{t("extensions.tasks.permission")}</span><select value={permission} disabled={disabled || busy} onChange={event => {
          const next = Number(event.target.value) as PermissionMode;
          setPermission(next);
          if (next !== PermissionMode.AUTO && next !== PermissionMode.BYPASS_PERMISSIONS) setWorkerPermission(undefined);
          else if (next === PermissionMode.AUTO && workerPermission === PermissionMode.BYPASS_PERMISSIONS) setWorkerPermission(PermissionMode.AUTO);
        }}>
          <option value={PermissionMode.ASK}>{t("extensions.tasks.ask")}</option>
          <option value={PermissionMode.ACCEPT_EDITS}>{t("extensions.tasks.acceptEdits")}</option>
          <option value={PermissionMode.AUTO}>{t("extensions.tasks.auto")}</option>
          <option value={PermissionMode.BYPASS_PERMISSIONS}>{t("extensions.tasks.fullAccess")}</option>
        </select></label>
        {(permission === PermissionMode.AUTO || permission === PermissionMode.BYPASS_PERMISSIONS) && <label><span>{t("extensions.tasks.workerPermission")}</span><select value={effectiveWorkerPermission ?? ""} disabled={disabled || busy} onChange={event => {
          setWorkerPermission(event.target.value ? Number(event.target.value) as PermissionMode : undefined);
        }}>
          <option value="">{t("extensions.tasks.followTaskPermission")}</option>
          <option value={PermissionMode.AUTO}>{t("extensions.tasks.auto")}</option>
          {permission === PermissionMode.BYPASS_PERMISSIONS && <option value={PermissionMode.BYPASS_PERMISSIONS}>{t("extensions.tasks.fullAccess")}</option>}
        </select></label>}</>}
      <Button type="submit" disabled={disabled || busy}>{t("common.save")}</Button>
    </form>}
    <Modal danger open={confirmFullAccess} title={t("permission.full")} description={t("permission.fullHelp")} dialogRole="alertdialog" size="small" onClose={() => setConfirmFullAccess(false)}>
      <div className="risk-confirmation">
        <p>{t("permission.fullHelp")}</p>
        <div className="modal__actions">
          <Button onClick={() => setConfirmFullAccess(false)}>{t("common.cancel")}</Button>
          <Button tone="danger" disabled={disabled || busy} onClick={savePreferences}>{t("common.enable")} {t("permission.full")}</Button>
        </div>
      </div>
    </Modal>
    {!!selected?.writeRequests.length && <section aria-label={t("extensions.tasks.retryPermission")}><h3>{t("extensions.tasks.retryPermission")}</h3>
      {selected.writeRequests.map(request => <div className="extension-network__row" key={request.taskId}><strong>{request.title}</strong>
        <Button disabled={disabled || busy} onClick={() => { void run(async () => {
          const api = controller.extensionTaskApi?.(); if (!api) throw new Error("Connection unavailable.");
          setRetry({ taskId: request.taskId, existingIds: new Set(controller.state.snapshot.interactions.map(item => item.id)) });
          try {
            const result = await api.retryWriteAccess({ extensionId: extension.id, taskId: request.taskId }, { signal: lifetime.abort.signal });
            lifetime.abort.signal.throwIfAborted();
            const next = result.preferences;
            setState(next);
            if (result.granted && next !== undefined) {
              setPermission(current => current === selected.permissionMode ? next.permissionMode : current);
            }
            if (!result.granted) setError(true);
          } finally {
            if (!lifetime.abort.signal.aborted) setRetry(undefined);
          }
        }); }}>{t("extensions.tasks.retryPermission")}</Button></div>)}
    </section>}
    {interaction !== undefined && <InteractionDialog controller={controller} interaction={interaction} remaining={0} inline t={t} runAction={runAction} />}
    {(declared || background.length > 0) && <section aria-label={t("extensions.tasks.background")}><h3>{t("extensions.tasks.background")}</h3>
      <p>{t("extensions.tasks.disclosure")}</p><Button disabled={busy} onClick={() => setRefresh(value => value + 1)}>{t("common.refresh")}</Button>
      {!background.length && <p>{t("extensions.tasks.empty")}</p>}
      {background.map(task => <div className="extension-network__row" key={task.taskId}><strong>{task.title}</strong><div className="extension-network__actions">
        <Button disabled={disabled || busy} onClick={() => controller.navigate({ kind: "session", sessionId: task.taskId, backgroundExtensionId: extension.id })}>{t("extensions.tasks.open")}</Button>
        <Button disabled={disabled || busy} onClick={() => { void run(async () => { const api = controller.extensionTaskApi?.(); if (!api) throw new Error("Connection unavailable."); await api.revealTask({ extensionId: extension.id, taskId: task.taskId }, { signal: lifetime.abort.signal }); lifetime.abort.signal.throwIfAborted(); await controller.refresh(); setRefresh(value => value + 1); }); }}>{t("extensions.tasks.reveal")}</Button>
      </div></div>)}
    </section>}
    {error && <p role="alert">{t("extensions.tasks.failed")}</p>}
  </section>;
}
