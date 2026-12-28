import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import type { ExtensionTaskImPartner, ExtensionTaskImCandidate } from "@joko/contracts";
import { PermissionMode, encodeModelSpeed, decodeModelSpeed, type ExtensionTaskPreferences, type ExtensionTaskRoute, type ExtensionBackgroundTask } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { ExtensionCatalogEntryView } from "../model.js";
import type { RunAction, Translator } from "./types.js";
import { InteractionDialog } from "./InteractionDialog.js";
import { Button, Modal } from "./ui.js";
import { ModelSpeedControl } from "./ModelSpeedControl.js";
import "./extension-network.css";

const routeKey = (route: ExtensionTaskRoute) => route.selectionKey ?? JSON.stringify([route.backendId, route.providerId, route.modelId]);
export function ExtensionTasksSection({ controller, extension, disabled, t, runAction }: {
  readonly controller: AppController; readonly extension: ExtensionCatalogEntryView; readonly disabled: boolean; readonly t: Translator; readonly runAction: RunAction;
}): JSX.Element | null {
  const [state, setState] = useState<ExtensionTaskPreferences>(), [background, setBackground] = useState<ExtensionBackgroundTask[]>([]);
  const [model, setModel] = useState<ExtensionTaskRoute>(), [targetId, setTargetId] = useState<string>(), [permission, setPermission] = useState(PermissionMode.ASK);
  const [workerPermission, setWorkerPermission] = useState<PermissionMode>();
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);
  const [confirmReview, setConfirmReview] = useState<string>();
  const [pairing, setPairing] = useState<{ partner: ExtensionTaskImPartner; candidate: ExtensionTaskImCandidate }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(false), [refresh, setRefresh] = useState(0);
  const [retry, setRetry] = useState<{ readonly taskId: string; readonly existingIds: ReadonlySet<string> }>();
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const lifetime = useMemo(() => ({ abort: new AbortController(), busy: false }), [extension.id, extension.revision, controller.state.connectionGeneration]);
  const [loadedFor, setLoadedFor] = useState<typeof lifetime>();
  useEffect(() => { setBusy(false); setError(false); setBackground([]); }, [lifetime]);
  useEffect(() => { if (lifetime.abort.signal.aborted) lifetime.abort = new AbortController(); return () => lifetime.abort.abort(); }, [lifetime]);
  useEffect(() => {
    const abort = new AbortController(), signal = AbortSignal.any([abort.signal, lifetime.abort.signal]), api = controllerRef.current.extensionTaskApi?.();
    if (!api) return;
    void api.getPreferences({ extensionId: extension.id }, { signal }).then(result => {
      if (signal.aborted || !result.preferences) return;
      setLoadedFor(lifetime); setState(result.preferences); setModel(result.preferences.model); setTargetId(result.preferences.targetId); setPermission(result.preferences.permissionMode);
      setWorkerPermission(result.preferences.workerPermissionMode === PermissionMode.AUTO || result.preferences.workerPermissionMode === PermissionMode.BYPASS_PERMISSIONS ? result.preferences.workerPermissionMode : undefined);
      setConfirmFullAccess(false);
    }).catch(() => { if (!signal.aborted) setState(undefined); });
    void api.listBackgroundTasks({ extensionId: extension.id }, { signal }).then(result => { if (!signal.aborted) setBackground(result.tasks); })
      .catch(() => { if (!signal.aborted) setError(true); });
    return () => abort.abort();
  }, [extension.id, extension.revision, refresh, lifetime]);
  const selected = loadedFor === lifetime && state?.extensionId === extension.id ? state : undefined;
  const concurrency = selected?.concurrency?.extensionRevision?.value === extension.revision
    && selected.concurrency.revision ? selected.concurrency : undefined;
  const targetsApproved = extension.permissions.some(item => item.id === "runtime-targets" && item.granted);
  useEffect(() => {
    if (!targetsApproved || !selected || busy || disabled) return;
    const api = controllerRef.current.extensionTaskApi?.();
    if (!api) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        if (document.visibilityState === "hidden" || lifetime.busy) return;
        const { preferences } = await api.getPreferences({ extensionId: extension.id }, { signal: abort.signal });
        if (!abort.signal.aborted && !lifetime.busy && preferences?.extensionId === extension.id)
          setState(current => current && current.revision?.value === preferences.revision?.value
            && current.imPermissionReview?.reviewId !== preferences.imPermissionReview?.reviewId
            ? { ...current, imPermissionReview: preferences.imPermissionReview } : current);
      } catch { /* A retired connection can never decide a review. */ }
      finally { if (!abort.signal.aborted) timer = setTimeout(() => { void poll(); }, 5000); }
    };
    timer = setTimeout(() => { void poll(); }, 5000);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [busy, disabled, extension.id, lifetime, selected, targetsApproved]);
  const review = targetsApproved && selected?.imPermissionReview?.extensionRevision?.value === extension.revision
    ? selected?.imPermissionReview : undefined;
  const declared = extension.permissions.some(item => item.id === "runtime-hidden-tasks");
  const interaction = retry === undefined ? undefined : controller.state.snapshot.interactions.find(candidate => candidate.sessionId === retry.taskId
    && candidate.kind === "permission" && candidate.permissionSubject?.kind === "customTool"
    && candidate.permissionSubject.toolId === "plugin_managed_task" && !retry.existingIds.has(candidate.id));
  const im = selected?.im?.extensionRevision?.value === extension.revision ? selected?.im : undefined;
  if (!selected?.showPreferences && !concurrency && !declared && !background.length && !selected?.writeRequests.length && !im?.partners.length && !review) return null;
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
      const result = await api.updatePreferences({ extensionId: extension.id, expectedRevision: selected.revision, supportsModelSources: true, model, targetId, permissionMode: permission,
        ...(effectiveWorkerPermission === undefined ? {} : { workerPermissionMode: effectiveWorkerPermission }) }, { signal: lifetime.abort.signal });
      lifetime.abort.signal.throwIfAborted();
      setConfirmFullAccess(false);
      setState(result.preferences);
    });
  };
  const decide = (allow: boolean) => void run(async () => {
    const api = controller.extensionTaskApi?.();
    if (!api || !review || !selected?.revision) throw new Error("The project permission request changed.");
    const signal = lifetime.abort.signal;
    const result = await api.reviewImPermission({ extensionId: extension.id, reviewId: review.reviewId,
      expectedExtensionRevision: review.extensionRevision, expectedPreferencesRevision: selected.revision, allow }, { signal });
    signal.throwIfAborted();
    if (result.preferences?.extensionId !== extension.id) throw new Error("The plugin changed.");
    setConfirmReview(undefined);
    setState(current => current && { ...current, imPermissionReview: result.preferences?.imPermissionReview });
  });
  const modeLabel = (value: PermissionMode) => t(value === PermissionMode.BYPASS_PERMISSIONS ? "extensions.tasks.fullAccess"
    : value === PermissionMode.AUTO ? "extensions.tasks.auto" : value === PermissionMode.ACCEPT_EDITS ? "extensions.tasks.acceptEdits" : "extensions.tasks.ask");
  const changeBinding = (partner?: ExtensionTaskImPartner, enabled = false, candidate?: ExtensionTaskImCandidate) => void run(async () => {
    const api = controller.extensionTaskApi?.();
    if (!api || !im || partner && !im.partners.includes(partner) || candidate && !im.candidates.includes(candidate))
      throw new Error("The plugin or messaging channel changed.");
    const extensionId = extension.id, signal = lifetime.abort.signal;
    const result = partner ? await api.setImBinding({ extensionId, partnerId: partner.partnerId, expectedExtensionRevision: im.extensionRevision,
      expectedPartnerRevision: partner.partnerRevision, expectedBindingRevision: partner.bindingRevision, enabled, ownerCandidateId: candidate?.candidateId }, { signal })
      : await api.getPreferences({ extensionId }, { signal });
    signal.throwIfAborted();
    if (result.preferences?.extensionId !== extension.id) throw new Error("The plugin changed.");
    setPairing(undefined);
    setState(current => current && { ...current, im: result.preferences?.im });
  });
  const confirmingPair = pairing && im?.partners.includes(pairing.partner) && im.candidates.includes(pairing.candidate) ? pairing : undefined;
  const needsFullAccessConfirmation = selected !== undefined
    && ((permission === PermissionMode.BYPASS_PERMISSIONS && selected.permissionMode !== PermissionMode.BYPASS_PERMISSIONS)
      || (effectiveWorkerPermission === PermissionMode.BYPASS_PERMISSIONS && selected.workerPermissionMode !== PermissionMode.BYPASS_PERMISSIONS));
  return <section className="extension-network" aria-label={t("extensions.tasks.title")}>
    {review && <section>
      <Button disabled={busy || disabled} onClick={() => setConfirmReview(review.reviewId)}>{t("extensions.tasks.imReview")}</Button>
      <Modal danger open={confirmReview === review.reviewId} title={t("extensions.tasks.imReview")} description={t("extensions.tasks.imReviewHelp")}
        dialogRole="alertdialog" size="small" onClose={() => setConfirmReview(undefined)}>
        <div className="risk-confirmation">
          <strong>{extension.name} · {review.projectLabel} · {review.conversationLabel}</strong>
          <p>{modeLabel(review.projectPermission)} → {modeLabel(review.requestedPermission)}</p>
          <p>{t("extensions.tasks.imReviewHelp")}</p>
          {review.group && <p>{t("extensions.tasks.imGroupWarning")}</p>}
          {review.requestedPermission === PermissionMode.BYPASS_PERMISSIONS && <p>{t("permission.fullHelp")}</p>}
          <div className="modal__actions">
            <Button disabled={busy || disabled} onClick={() => decide(false)}>{t("extensions.tasks.imDeny")}</Button>
            <Button tone="danger" disabled={busy || disabled} onClick={() => decide(true)}>{t("extensions.tasks.imAllow")}</Button>
          </div>
        </div>
      </Modal>
    </section>}
    {selected?.showPreferences && <form onSubmit={event => {
      event.preventDefault();
      if (needsFullAccessConfirmation) { setConfirmFullAccess(true); return; }
      savePreferences();
    }}>
      <h3>{t("extensions.tasks.title")}</h3>
      <label><span>{t("extensions.tasks.model")}</span><select value={model ? routeKey(model) : ""} disabled={disabled || busy} onChange={event => {
        const next = selected.models.find(item => item.route && routeKey(item.route) === event.target.value)?.route;
        setModel(next);
        if (next && !next.selectionKey && targetId && !selected.directories.some(item => item.targetId === targetId && item.backendId === next.backendId)) setTargetId(undefined);
      }}><option value="">{t("extensions.tasks.followDefault")}</option>
        {model && !chosen && <option disabled value={routeKey(model)}>{t("common.unavailable")} · {model.modelGroup ?? model.modelId} {model.agentDeviceId}</option>}
        {selected.models.map(item => item.route && <option key={routeKey(item.route)} value={routeKey(item.route)}>
          {item.route.modelGroup ? [t("modelGroups.title"), item.name, item.sourceName].filter(Boolean).join(" · ")
            : [item.name, item.sourceName ?? item.route.backendId, item.route.providerId].join(" · ")}
        </option>)}</select></label>
      {model && !model.modelGroup && chosen && <><label><span>{t("extensions.tasks.effort")}</span><select disabled={disabled || busy || !chosen?.efforts.length} value={model.effort ?? ""} onChange={event => setModel({ ...model, effort: event.target.value || undefined })}>
        <option value="">{t("extensions.tasks.followDefault")}</option>{chosen?.efforts.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
        <ModelSpeedControl value={decodeModelSpeed(model)} supportsFast={chosen?.supportsFastMode === true} supportsUltrafast={chosen?.supportsUltrafastMode}
          disabled={disabled || busy} t={t} onChange={speed => setModel({ ...model, ...encodeModelSpeed(speed) })} /></>}
      {selected.tasksAvailable && <><label><span>{t("extensions.tasks.directory")}</span><select value={targetId ?? ""} disabled={disabled || busy} onChange={event => setTargetId(event.target.value || undefined)}>
        <option value="">{t("extensions.tasks.privateDirectory")}</option>{selected.directories.filter(item => !model || model.selectionKey || item.backendId === model.backendId).map(item => <option key={item.targetId} value={item.targetId}>{item.name}</option>)}</select></label>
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
    {concurrency && <form className="extension-network__slot" aria-label={t("extensions.tasks.inferenceLimit")}
      key={concurrency.revision!.value.toString()} onSubmit={event => {
        event.preventDefault();
        const value = (event.currentTarget.elements.namedItem("inferenceLimit") as HTMLInputElement).value.trim();
        if (value && (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value)))) { setError(true); return; }
        void run(async () => {
          const api = controller.extensionTaskApi?.();
          if (!api) throw new Error("Connection unavailable.");
          const signal = lifetime.abort.signal;
          const result = await api.setInferenceConcurrency({ extensionId: extension.id, expectedRevision: concurrency.revision,
            expectedExtensionRevision: concurrency.extensionRevision, limit: value ? BigInt(value) : undefined }, { signal });
          signal.throwIfAborted();
          if (result.concurrency?.extensionRevision?.value !== extension.revision || !result.concurrency.revision) {
            throw new Error("Plugin concurrency settings changed.");
          }
          setState(current => current && { ...current, concurrency: result.concurrency });
        });
      }}>
      <div className="extension-network__form">
        <label><span>{t("extensions.tasks.inferenceLimit")}</span>
          <input name="inferenceLimit" disabled={busy || disabled} inputMode="numeric" pattern="[1-9][0-9]*" maxLength={16}
            defaultValue={concurrency.limit?.toString() ?? ""} />
        </label>
        <div className="extension-network__actions"><Button type="submit" disabled={busy || disabled}>{t("extensions.tasks.saveLimit")}</Button></div>
      </div>
      <p>{t("extensions.tasks.inferenceLimitHelp")}</p>
    </form>}
    {!!im?.partners.length && <section aria-label={t("extensions.tasks.im")}>
      <h3>{t("extensions.tasks.im")}</h3><p>{t("extensions.tasks.imHelp")}</p>
      <Button disabled={busy || disabled} onClick={() => changeBinding()}>{t("common.refresh")}</Button>
      {im.partners.map(partner => <div key={partner.partnerId} className="extension-network__row">
        <strong>{partner.displayName}</strong>
        {partner.bound && <span>{[partner.ownerLabel, partner.status, partner.statusDetail].filter(Boolean).join(" · ")}</span>}
        <div className="extension-network__actions">
          <Button disabled={busy || disabled} onClick={() => changeBinding(partner, !partner.bound)}>
            {t(partner.bound ? "extensions.tasks.imUnbind" : "extensions.tasks.imBind")}
          </Button>
          {partner.ownerPaired && <Button disabled={busy || disabled} onClick={() => changeBinding(partner, true)}>{t("extensions.tasks.imUnpair")}</Button>}
          {im.candidates.map(candidate => <Button key={candidate.candidateId} disabled={busy || disabled} onClick={() => setPairing({ partner, candidate })}>
            {t("extensions.tasks.imPair")} · {candidate.label}
          </Button>)}
        </div>
      </div>)}
      <Modal danger open={!!confirmingPair} title={t("extensions.tasks.imPair")} description={t("extensions.tasks.imWarning")} dialogRole="alertdialog"
        size="small" onClose={() => setPairing(undefined)}>
        {confirmingPair && <div className="risk-confirmation">
          <strong>{extension.name} · {confirmingPair.partner.displayName} · {confirmingPair.candidate.label}</strong>
          <p>{t("extensions.tasks.imWarning")}</p>
          <div className="modal__actions">
            <Button onClick={() => setPairing(undefined)}>{t("common.cancel")}</Button>
            <Button tone="danger" disabled={busy || disabled} onClick={() => changeBinding(confirmingPair.partner, true, confirmingPair.candidate)}>{t("extensions.tasks.imPair")}</Button>
          </div>
        </div>}
      </Modal>
    </section>}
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
