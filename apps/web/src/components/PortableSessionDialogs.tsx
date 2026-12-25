import { Eye, EyeOff, LoaderCircle, ShieldAlert } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { JSX } from "react";

import type {
  ArtifactDownloadContext,
  PortableSessionExecutionSelection,
  PortableSessionActivationResultView,
  PortableSessionExportOutcomeView,
  PortableSessionFidelityView,
  PortableSessionImportDraftView,
  PortableSessionImportPreviewView,
  PortableSessionImportResultView,
  PortableSessionTargetOption
} from "../model.js";
import type { TargetWorktreeProbeView, WorktreeSparseCatalog, WorktreeSparseProfileSelection } from "../model.js";
import { resolveSparseProfile, sparseProfileUnavailable } from "../worktree-sparse-profile.js";
import { WorktreeProfileField } from "./WorktreeProfileField.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Modal, cx, CheckboxControl, SelectControl } from "./ui.js";
import "./PortableSessionDialogs.css";

export type {
  ArtifactDownloadContext,
  PortableSessionExecutionSelection,
  PortableSessionImportDraftView,
  PortableSessionImportPreviewView,
  PortableSessionImportResultView,
  PortableSessionTargetOption
} from "../model.js";
export type PortableSessionFidelity = PortableSessionFidelityView;

export interface PortableSessionDialogLabels {
  readonly exportTitle: string;
  readonly sensitiveWarning: string;
  readonly encrypt: string;
  readonly password: string;
  readonly confirmPassword: string;
  readonly showPassword: string;
  readonly hidePassword: string;
  readonly passwordMismatch: string;
  readonly passwordTooShort: string;
  readonly cancel: string;
  readonly export: string;
  readonly exportWithoutMedia: string;
  readonly oversizeHint: (mediaMegabytes: number) => string;
  readonly oversizeFailure: string;
  readonly exportFailed: string;
  readonly importTitle: string;
  readonly chooseFile: string;
  readonly chooseAnotherFile: string;
  readonly passwordPrompt: string;
  readonly unlock: string;
  readonly wrongPassword: string;
  readonly previewMeta: (preview: PortableSessionImportPreviewView) => string;
  readonly workerSummary: (count: number) => string;
  readonly fidelity: (value: PortableSessionFidelity) => string;
  readonly riskWarning: string;
  readonly destination: string;
  readonly noDestination: string;
  readonly createWorktree: string;
  readonly createWorktreeHint: string;
  readonly import: string;
  readonly importFailed: string;
  readonly conflictTitle: string;
  readonly conflictBody: string;
  readonly overwrite: string;
  readonly importComplete: string;
  readonly activationFailedTitle: string;
  readonly activationFailedBody: (reason: string) => string;
  readonly retryActivation: string;
  readonly activationRetryFailed: string;
  readonly fidelityResult: (value: PortableSessionFidelity) => string;
  readonly importedWorkers: (count: number) => string;
  readonly close: string;
  readonly openTask: string;
}

export type PortableSessionExportOutcome = PortableSessionExportOutcomeView;

export function PortableSessionExportDialog({
  open,
  labels,
  onClose,
  onExport,
  copyToNode,
  connectionOwner,
  onExported
}: {
  readonly open: boolean;
  readonly labels: PortableSessionDialogLabels;
  readonly onClose: () => void;
  readonly onExport: (input: { readonly password?: string; readonly excludeMedia: boolean }, context: ArtifactDownloadContext) => Promise<PortableSessionExportOutcome>;
  readonly copyToNode?: { readonly label: string; readonly open: () => void };
  readonly connectionOwner: unknown;
  readonly onExported: (fidelity: PortableSessionFidelity, status: "exported" | "dispatched") => void;
}): JSX.Element {
  const [encrypt, setEncrypt] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [excludeMedia, setExcludeMedia] = useState(false);
  const [oversizeMediaMb, setOversizeMediaMb] = useState<number>();
  const [error, setError] = useState<string>();
  const passwordRef = useRef<HTMLInputElement>(null);
  const scopeRef = useRef<object | undefined>(undefined);
  const requestRef = useRef<AbortController | undefined>(undefined);

  useLayoutEffect(() => {
    const scope = {};
    scopeRef.current = open ? scope : undefined;
    setEncrypt(false);
    setPassword("");
    setConfirmation("");
    setShowPassword(false);
    setBusy(false);
    setExcludeMedia(false);
    setOversizeMediaMb(undefined);
    setError(undefined);
    return () => {
      if (scopeRef.current === scope) scopeRef.current = undefined;
      requestRef.current?.abort();
      requestRef.current = undefined;
    };
  }, [open, connectionOwner]);

  useEffect(() => {
    if (encrypt) passwordRef.current?.focus();
  }, [encrypt]);

  const mismatch = encrypt && password.length > 0 && confirmation.length > 0 && password !== confirmation;
  const tooShort = encrypt && password.length > 0 && password.length < 4;
  const canSubmit = !busy && (!encrypt || (password.length >= 4 && password === confirmation));
  const close = (): void => { if (!busy) onClose(); };
  const submit = async (ownerDocument: Document): Promise<void> => {
    const scope = scopeRef.current;
    if (!canSubmit || scope === undefined || requestRef.current !== undefined) return;
    const request = new AbortController();
    requestRef.current = request;
    const current = (): boolean => scopeRef.current === scope && requestRef.current === request && !request.signal.aborted;
    const ownerWindow = ownerDocument.defaultView;
    const retire = (): void => { request.abort(); if (requestRef.current === request) { requestRef.current = undefined; setBusy(false); } };
    ownerWindow?.addEventListener("pagehide", retire, { once: true });
    setBusy(true);
    setError(undefined);
    try {
      const result = await onExport({
        ...(encrypt ? { password } : {}),
        excludeMedia
      }, { ownerDocument, signal: request.signal });
      if (!current()) return;
      if (result.status === "cancelled") return;
      if (result.status === "oversize") {
        if (result.mediaBytes > 0 && !excludeMedia) {
          setExcludeMedia(true);
          setOversizeMediaMb(Math.round(result.mediaBytes / (1024 * 1024)));
        } else {
          setOversizeMediaMb(undefined);
          setError(labels.oversizeFailure);
        }
        return;
      }
      onExported(result.fidelity, result.status);
      onClose();
    } catch {
      if (current()) setError(labels.exportFailed);
    } finally {
      ownerWindow?.removeEventListener("pagehide", retire);
      if (current()) { requestRef.current = undefined; setBusy(false); }
    }
  };

  return <Modal
    open={open}
    title={labels.exportTitle}
    description={labels.sensitiveWarning}
    closeLabel={labels.close}
    size="small"
    className="portable-session-dialog portable-session-dialog--export"
    dialogRole="alertdialog"
    dismissOnBackdrop={!busy}
    onClose={close}
  >
    <div className="portable-session-form">
      {oversizeMediaMb !== undefined && <p className="portable-session-form__hint">{labels.oversizeHint(oversizeMediaMb)}</p>}
      <label className="portable-session-check">
        <CheckboxControl checked={encrypt} disabled={busy} onChange={(event) => setEncrypt(event.target.checked)} />
        <span>{labels.encrypt}</span>
      </label>
      {encrypt && <div className="portable-session-passwords">
        <label>
          <span className="sr-only">{labels.password}</span>
          <input
            ref={passwordRef}
            type={showPassword ? "text" : "password"}
            value={password}
            placeholder={labels.password}
            disabled={busy}
            aria-invalid={tooShort || mismatch}
            onChange={(event) => setPassword(event.target.value)}
          />
          <IconButton disabled={busy} disabledReason={busy ? labels.showPassword : undefined} label={showPassword ? labels.hidePassword : labels.showPassword} onClick={() => setShowPassword((value) => !value)}>
            {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </IconButton>
        </label>
        <input
          type={showPassword ? "text" : "password"}
          value={confirmation}
          placeholder={labels.confirmPassword}
          disabled={busy}
          aria-invalid={mismatch}
          onChange={(event) => setConfirmation(event.target.value)}
        />
        {(mismatch || tooShort) && <p className="portable-session-form__error" role="alert">{mismatch ? labels.passwordMismatch : labels.passwordTooShort}</p>}
      </div>}
      {error !== undefined && <p className="portable-session-form__error" role="alert">{error}</p>}
      <div className="modal__actions">
        <Button disabled={busy} onClick={close}>{labels.cancel}</Button>
        {copyToNode && <Button disabled={busy} onClick={copyToNode.open}>{copyToNode.label}</Button>}
        <Button tone="primary" disabled={!canSubmit} onClick={(event) => void submit(event.currentTarget.ownerDocument)}>
          {busy && <LoaderCircle className="is-spinning" aria-hidden="true" />}
          {excludeMedia ? labels.exportWithoutMedia : labels.export}
        </Button>
      </div>
    </div>
  </Modal>;
}

type ImportStep = "picking" | "password" | "preview" | "conflict" | "committing" | "done";

export function PortableSessionImportDialog({
  open,
  initialFile,
  labels,
  targets,
  defaultTargetId,
  probeTargetWorktree,
  t,
  executionForTarget,
  onClose,
  onInspect,
  onUnlock,
  onCancelDraft,
  onCommit,
  onRetryActivation,
  onOpenTask
}: {
  readonly open: boolean;
  readonly initialFile?: File;
  readonly labels: PortableSessionDialogLabels;
  readonly targets: readonly PortableSessionTargetOption[];
  readonly defaultTargetId?: string;
  readonly probeTargetWorktree?: (targetId: string, signal?: AbortSignal) => Promise<TargetWorktreeProbeView>;
  readonly t?: Translator;
  readonly executionForTarget: (targetId: string) => PortableSessionExecutionSelection | undefined;
  readonly onClose: () => void;
  readonly onInspect: (file: File) => Promise<PortableSessionImportDraftView>;
  readonly onUnlock: (draftId: string, password: string) => Promise<PortableSessionImportDraftView>;
  readonly onCancelDraft: (draftId: string) => Promise<void>;
  readonly onCommit: (input: {
    readonly draftId: string;
    readonly targetId: string;
    readonly execution: PortableSessionExecutionSelection;
    readonly overwrite: boolean;
    readonly useWorktree: boolean;
    readonly worktreeSparseProfile?: WorktreeSparseProfileSelection;
  }) => Promise<PortableSessionImportResultView>;
  readonly onRetryActivation: (sessionId: string) => Promise<PortableSessionActivationResultView>;
  readonly onOpenTask: (sessionId: string) => void;
}): JSX.Element {
  const [step, setStep] = useState<ImportStep>("picking");
  const [draft, setDraft] = useState<PortableSessionImportDraftView>();
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [passwordError, setPasswordError] = useState(false);
  const [targetId, setTargetId] = useState("");
  const [conflictTargetId, setConflictTargetId] = useState<string>();
  const [useWorktree, setUseWorktree] = useState(false);
  const [probeRevision, retryProbe] = useState(0);
  const [scope, setScope] = useState<{
    readonly targetId: string;
    readonly catalog?: WorktreeSparseCatalog;
    readonly value?: WorktreeSparseProfileSelection | null;
    readonly failed?: boolean;
    readonly pending?: boolean;
  }>();
  const [result, setResult] = useState<PortableSessionImportResultView>();
  const [error, setError] = useState<string>();
  const [inspecting, setInspecting] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [retryingActivation, setRetryingActivation] = useState(false);
  const liveDraftRef = useRef<{ readonly id: string; readonly cancel: typeof onCancelDraft } | undefined>(undefined);
  const lifecycleRef = useRef(0);
  const targetOptionsRef = useRef(targets);
  const defaultTargetIdRef = useRef(defaultTargetId);
  const openRef = useRef(open);
  const passwordRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const preview = draft?.preview;
  const availableTargets = preview?.nativeHistory === true
    ? targets.filter(target => target.nativeFormat === preview.backendCapability)
    : targets;
  targetOptionsRef.current = availableTargets;
  defaultTargetIdRef.current = defaultTargetId;
  openRef.current = open;
  const busy = inspecting || unlocking || retryingActivation || step === "committing";
  const selectedTarget = availableTargets.find(target => target.id === targetId);
  const selectedExecution = selectedTarget === undefined ? undefined : executionForTarget(selectedTarget.id);
  const isolated = preview?.workspaceKind === "project" && selectedTarget?.worktreeSupported === true && useWorktree;
  const needsProbe = open && isolated && !!probeTargetWorktree;
  const currentScope = needsProbe && scope?.targetId === targetId ? scope : undefined;
  const scopeReady = !needsProbe || !!currentScope && !currentScope.pending && !currentScope.failed
    && !sparseProfileUnavailable(currentScope.catalog, currentScope.value);
  useEffect(() => {
    if (!needsProbe || !probeTargetWorktree) { setScope(undefined); return; }
    const abort = new AbortController();
    setScope(previous => previous?.targetId === targetId ? { ...previous, pending: true } : undefined);
    void probeTargetWorktree(targetId, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      if (result.targetId !== targetId || result.eligibility !== "eligible") {
        setScope(previous => ({ targetId, failed: true, value: previous?.targetId === targetId ? previous.value : undefined }));
        return;
      }
      setScope(previous => ({ targetId, catalog: result.sparseProfiles,
        value: resolveSparseProfile(result.sparseProfiles, previous?.targetId === targetId ? previous.value : undefined) }));
    }).catch(() => {
      if (!abort.signal.aborted) setScope(previous => ({ targetId, failed: true,
        value: previous?.targetId === targetId ? previous.value : undefined }));
    });
    return () => abort.abort();
  }, [needsProbe, targetId, probeTargetWorktree, probeRevision]);

  useLayoutEffect(() => {
    lifecycleRef.current += 1;
    const activeDraft = liveDraftRef.current;
    liveDraftRef.current = undefined;
    if (activeDraft !== undefined) void activeDraft.cancel(activeDraft.id).catch(() => undefined);
    if (!open) return;
    const availableTargets = targetOptionsRef.current;
    const preferredTargetId = defaultTargetIdRef.current;
    setStep("picking");
    setDraft(undefined);
    setPassword("");
    setShowPassword(false);
    setPasswordError(false);
    setConflictTargetId(undefined);
    setTargetId(preferredTargetId !== undefined && availableTargets.some((target) => target.id === preferredTargetId)
      ? preferredTargetId
      : availableTargets[0]?.id ?? "");
    setUseWorktree(false);
    setResult(undefined);
    setError(undefined);
    setInspecting(false);
    setUnlocking(false);
    setRetryingActivation(false);
  }, [open]);

  const targetIdentity = availableTargets.map(target => target.id).join("\u0000");
  useEffect(() => {
    if (!open) return;
    const availableTargets = targetOptionsRef.current;
    const preferredTargetId = defaultTargetIdRef.current;
    setTargetId((current) => {
      if (availableTargets.some((target) => target.id === current)) return current;
      if (preferredTargetId !== undefined && availableTargets.some((target) => target.id === preferredTargetId)) return preferredTargetId;
      return availableTargets[0]?.id ?? "";
    });
  }, [open, defaultTargetId, targetIdentity]);

  useEffect(() => {
    if (step === "password") passwordRef.current?.focus();
  }, [step]);

  useLayoutEffect(() => () => {
    lifecycleRef.current += 1;
    const activeDraft = liveDraftRef.current;
    liveDraftRef.current = undefined;
    if (activeDraft !== undefined) void activeDraft.cancel(activeDraft.id).catch(() => undefined);
  }, []);

  const inspect = async (file: File): Promise<void> => {
    const lifecycle = ++lifecycleRef.current;
    const cancel = onCancelDraft;
    const previousDraft = liveDraftRef.current;
    liveDraftRef.current = undefined;
    setDraft(undefined);
    if (previousDraft !== undefined) await previousDraft.cancel(previousDraft.id).catch(() => undefined);
    if (lifecycle !== lifecycleRef.current || !openRef.current) return;
    setError(undefined);
    setInspecting(true);
    try {
      const next = await onInspect(file);
      if (lifecycle !== lifecycleRef.current || !openRef.current) {
        await cancel(next.draftId).catch(() => undefined);
        return;
      }
      liveDraftRef.current = { id: next.draftId, cancel };
      setDraft(next);
      setStep(next.passwordRequired ? "password" : "preview");
    } catch {
      if (lifecycle !== lifecycleRef.current || !openRef.current) return;
      setDraft(undefined);
      setError(labels.importFailed);
      setStep("picking");
    } finally {
      if (lifecycle === lifecycleRef.current && openRef.current) setInspecting(false);
    }
  };

  useEffect(() => {
    if (!open || initialFile === undefined) return;
    void inspect(initialFile);
    // A newly supplied File object is the intentional restart boundary.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFile]);

  const cancelDraft = async (): Promise<void> => {
    lifecycleRef.current += 1;
    const activeDraft = liveDraftRef.current;
    liveDraftRef.current = undefined;
    setDraft(undefined);
    if (activeDraft !== undefined) await activeDraft.cancel(activeDraft.id).catch(() => undefined);
  };
  const close = (): void => {
    if (busy) return;
    void cancelDraft();
    onClose();
  };
  const unlock = async (): Promise<void> => {
    if (draft === undefined || password === "") return;
    const lifecycle = lifecycleRef.current;
    const cancel = liveDraftRef.current?.cancel ?? onCancelDraft;
    setUnlocking(true);
    setPasswordError(false);
    setError(undefined);
    try {
      const next = await onUnlock(draft.draftId, password);
      if (lifecycle !== lifecycleRef.current || !openRef.current) {
        await cancel(next.draftId).catch(() => undefined);
        return;
      }
      liveDraftRef.current = { id: next.draftId, cancel };
      setDraft(next);
      setPassword("");
      setStep("preview");
    } catch (candidate) {
      if (lifecycle !== lifecycleRef.current || !openRef.current) return;
      if (portableSessionErrorCode(candidate) === "DECRYPTION_FAILED") setPasswordError(true);
      else setError(labels.importFailed);
    } finally {
      if (lifecycle === lifecycleRef.current && openRef.current) setUnlocking(false);
    }
  };
  const commit = async (overwrite: boolean): Promise<void> => {
    if (!scopeReady || draft === undefined || targetId === "" || selectedExecution === undefined || (overwrite && conflictTargetId !== targetId)) return;
    const lifecycle = lifecycleRef.current;
    setStep("committing");
    setError(undefined);
    try {
      const imported = await onCommit({
        draftId: draft.draftId,
        targetId,
        execution: selectedExecution,
        overwrite,
        useWorktree: isolated,
        ...(currentScope?.value && { worktreeSparseProfile: currentScope.value })
      });
      if (lifecycle !== lifecycleRef.current || !openRef.current) return;
      liveDraftRef.current = undefined;
      setDraft(undefined);
      setResult(imported);
      setStep("done");
    } catch (candidate) {
      if (lifecycle !== lifecycleRef.current || !openRef.current) return;
      if (!overwrite && portableSessionErrorCode(candidate) === "PORTABLE_SESSION_IMPORT_CONFLICT") {
        setConflictTargetId(targetId);
        setStep("conflict");
      } else {
        setError(labels.importFailed);
        setStep("preview");
      }
    }
  };

  const retryActivation = async (): Promise<void> => {
    if (result === undefined || result.status !== "imported_activation_failed") return;
    const lifecycle = lifecycleRef.current;
    setRetryingActivation(true);
    setError(undefined);
    try {
      const activation = await onRetryActivation(result.sessionId);
      if (lifecycle !== lifecycleRef.current || !openRef.current) return;
      setResult((current) => {
        if (current === undefined) return current;
        const { activationError: _previousActivationError, ...base } = current;
        return {
          ...base,
          status: activation.status,
          ...(activation.activationError === undefined ? {} : { activationError: activation.activationError })
        };
      });
      if (activation.status !== "ready") setError(labels.activationRetryFailed);
    } catch {
      if (lifecycle === lifecycleRef.current && openRef.current) setError(labels.activationRetryFailed);
    } finally {
      if (lifecycle === lifecycleRef.current && openRef.current) setRetryingActivation(false);
    }
  };

  const canCommit = scopeReady && preview !== undefined && targetId !== "" && selectedExecution !== undefined;
  const waitingForInitialInspection = step === "picking" && initialFile !== undefined && error === undefined;
  return <Modal
    open={open && !waitingForInitialInspection}
    title={labels.importTitle}
    closeLabel={labels.close}
    size="small"
    className="portable-session-dialog portable-session-dialog--import"
    dialogRole="alertdialog"
    dismissOnBackdrop={!busy}
    onClose={close}
  >
    <div className="portable-session-form">
      {step === "picking" && <div className="portable-session-picker">
        <input
          ref={fileRef}
          type="file"
          tabIndex={-1}
          aria-hidden="true"
          accept=".jshare,application/vnd.joko.session"
          disabled={inspecting}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file !== undefined) void inspect(file);
            event.target.value = "";
          }}
        />
        <Button tone="primary" disabled={inspecting} onClick={() => fileRef.current?.click()}>
          {inspecting && <LoaderCircle className="is-spinning" aria-hidden="true" />}
          {labels.chooseFile}
        </Button>
      </div>}

      {step === "password" && <div className="portable-session-passwords">
        <p className="portable-session-form__hint">{labels.passwordPrompt}</p>
        <label>
          <span className="sr-only">{labels.password}</span>
          <input
            ref={passwordRef}
            type={showPassword ? "text" : "password"}
            value={password}
            placeholder={labels.password}
            disabled={unlocking}
            aria-invalid={passwordError}
            onChange={(event) => { setPassword(event.target.value); setPasswordError(false); }}
            onKeyDown={(event) => { if (event.key === "Enter" && password !== "") void unlock(); }}
          />
          <IconButton disabled={unlocking} disabledReason={unlocking ? labels.showPassword : undefined} label={showPassword ? labels.hidePassword : labels.showPassword} onClick={() => setShowPassword((value) => !value)}>
            {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </IconButton>
        </label>
        {passwordError && <p className="portable-session-form__error" role="alert">{labels.wrongPassword}</p>}
      </div>}

      {(step === "preview" || step === "committing") && preview !== undefined && <>
        <div className="portable-session-preview">
          <strong title={preview.title}>{preview.title}</strong>
          <span>{labels.previewMeta(preview)}</span>
          {preview.workerCount > 0 && <span>{labels.workerSummary(preview.workerCount)}</span>}
          <span>{labels.fidelity(preview.fidelity)}</span>
        </div>
        <div className="portable-session-risk" role="note"><ShieldAlert aria-hidden="true" /><p>{labels.riskWarning}</p></div>
        {availableTargets.length === 0 ? <p role="status">{labels.noDestination}</p> : <label className="portable-session-select">
          <span>{labels.destination}</span>
          <SelectControl value={targetId} disabled={step === "committing"} onChange={(event) => { setTargetId(event.target.value); setUseWorktree(false); }}>
            {availableTargets.map(target => <option key={target.id} value={target.id}>{target.label}</option>)}
          </SelectControl>
        </label>}
        {preview.workspaceKind === "project" && selectedTarget?.worktreeSupported === true && <label className="portable-session-check portable-session-check--detail">
          <CheckboxControl checked={useWorktree} disabled={step === "committing"} onChange={(event) => setUseWorktree(event.target.checked)} />
          <span><strong>{labels.createWorktree}</strong><small>{labels.createWorktreeHint}</small></span>
        </label>}
        {needsProbe && t && (!currentScope || currentScope.pending ? <p role="status">{t("worktree.checking")}</p>
          : currentScope.failed ? <div className="new-task-worktree__recovery" role="alert">
            <p className="inline-error">{t("worktree.ineligible.unavailable")}</p>
            <button type="button" disabled={busy} onClick={() => retryProbe(n => n + 1)}>{t("worktree.retry")}</button>
          </div> : <WorktreeProfileField t={t} catalog={currentScope.catalog} value={currentScope.value}
            disabled={busy} onRetry={() => retryProbe(n => n + 1)}
            onChange={value => setScope({ ...currentScope, value })} />)}
      </>}

      {step === "conflict" && <div className="portable-session-conflict"><strong>{labels.conflictTitle}</strong><p>{labels.conflictBody}</p></div>}
      {step === "done" && result !== undefined && <div
        className={cx("portable-session-done", result.status === "imported_activation_failed" && "portable-session-done--warning")}
        role={result.status === "ready" ? "status" : "alert"}
      >
        <strong>{result.status === "ready" ? labels.importComplete : labels.activationFailedTitle}</strong>
        {result.status === "imported_activation_failed" && <p>{labels.activationFailedBody(result.activationError?.message ?? labels.activationRetryFailed)}</p>}
        <p>{labels.fidelityResult(result.fidelity)}</p>
        {result.workerCount > 0 && <p>{labels.importedWorkers(result.workerCount)}</p>}
      </div>}
      {error !== undefined && <p className="portable-session-form__error" role="alert">{error}</p>}

      <div className="modal__actions">
        {step !== "done" && step !== "conflict" && <Button disabled={busy} onClick={close}>{labels.cancel}</Button>}
        {step === "password" && <Button tone="primary" disabled={password === "" || unlocking} onClick={() => void unlock()}>
          {unlocking && <LoaderCircle className="is-spinning" aria-hidden="true" />}{labels.unlock}
        </Button>}
        {(step === "preview" || step === "committing") && <Button tone="primary" disabled={!canCommit || step === "committing"} onClick={() => void commit(false)}>
          {step === "committing" && <LoaderCircle className="is-spinning" aria-hidden="true" />}{labels.import}
        </Button>}
        {step === "conflict" && <><Button onClick={() => setStep("preview")}>{labels.cancel}</Button><Button tone="primary" disabled={!canCommit || conflictTargetId !== targetId} onClick={() => void commit(true)}>{labels.overwrite}</Button></>}
        {step === "done" && result !== undefined && <>
          <Button disabled={retryingActivation} onClick={close}>{labels.close}</Button>
          {result.status === "ready"
            ? <Button tone="primary" onClick={() => { onOpenTask(result.sessionId); onClose(); }}>{labels.openTask}</Button>
            : <Button tone="primary" disabled={retryingActivation} onClick={() => void retryActivation()}>
                {retryingActivation && <LoaderCircle className="is-spinning" aria-hidden="true" />}{labels.retryActivation}
              </Button>}
        </>}
      </div>
    </div>
  </Modal>;
}

function portableSessionErrorCode(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const direct = "code" in value ? value.code : undefined;
  if (typeof direct === "string") return direct;
  const publicError = "publicError" in value ? value.publicError : undefined;
  if (publicError === null || typeof publicError !== "object" || !("code" in publicError)) return undefined;
  return typeof publicError.code === "string" ? publicError.code : undefined;
}
