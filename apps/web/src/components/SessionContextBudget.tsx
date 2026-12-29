import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { contextBudgetOptions, formatWorkingContextPresetTokens, type SessionContextBudgetView } from "@joko/contracts";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import type { SessionView } from "../model.js";
import { sessionContextRouteKey } from "../model-source-catalog.js";
import type { Translator } from "./types.js";
import { formatTokenCount } from "./ContextCapacityRing.js";
import { Button, Modal, Spinner } from "./ui.js";

export function SessionContextBudget({ controller, session, supported, t, children }: { readonly controller: AppController;
  readonly session: SessionView; readonly supported: boolean; readonly t: Translator; readonly children?: (window?: number) => ReactNode }) {
  const [editorOwner, setEditorOwner] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [shared, setShared] = useState<{ owner: string; tokens: number }>();
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const connection = authenticatedConnectionKey(controller.state);
  const owner = JSON.stringify([connection, session.id, String(session.generation), sessionContextRouteKey(session)]);
  const model = session.model;
  const canEdit = supported && controller.state.sessionAccess?.role !== "guest"
    && !!controller.getSessionContextBudget && !!controller.setSessionContextBudget;
  const open = canEdit && editorOwner === owner;
  useLayoutEffect(() => { if (!open) setEditorOwner(undefined); }, [open]);
  const needsWindow = !!children && canEdit && connection !== undefined && model?.available && model.backendId === session.backendId
    && model.source?.kind === "share" && session.context?.contextWindow === 0 && session.context.usedTokens > 0;
  useLayoutEffect(() => {
    setShared(undefined);
    if (!needsWindow || !model) return;
    const abort = new AbortController();
    void controllerRef.current.getSessionContextBudget!(session.id, session.generation, abort.signal, { limitsOnly: true }).then(view => {
      if (abort.signal.aborted || view.sessionId !== session.id || view.generation !== session.generation
        || view.target?.backendId !== session.backendId || view.target.providerId !== model.providerId || view.target.modelId !== model.modelId
        || !view.canConfigure || !view.effectiveWindowTokens) return;
      const tokens = Number(view.effectiveWindowTokens);
      if (Number.isSafeInteger(tokens) && tokens > 0 && (model.metadata?.contextWindowSource !== "estimated"
        || view.budgetTokens !== undefined || view.modelLimitTokens !== undefined)) setShared({ owner, tokens });
    }).catch(() => { /* The indicator stays unknown until the original grant reports a window. */ });
    return () => abort.abort();
  }, [needsWindow, owner, revision, model?.metadata?.contextWindowSource]);
  const capacity = children?.(needsWindow && shared?.owner === owner ? shared.tokens : undefined);
  if (!canEdit) return <>{capacity}</>;
  return <>{capacity}<Button onClick={() => setEditorOwner(owner)}>{t("contextBudget.title")}</Button>
    <Modal open={open} onClose={() => setEditorOwner(undefined)} title={t("contextBudget.title")} closeLabel={t("common.close")} showClose size="small">
      {open && connection !== undefined && <BudgetEditor key={owner} controller={controller} session={session} t={t}
        onChange={() => setRevision(value => value + 1)} />}
    </Modal></>;
}
function BudgetEditor({ controller, session, t, onChange }: { readonly controller: AppController; readonly session: SessionView; readonly t: Translator;
  readonly onChange: () => void }) {
  const [view, setView] = useState<SessionContextBudgetView>(), [error, setError] = useState(false), [busy, setBusy] = useState(false), [reload, setReload] = useState(0);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useLayoutEffect(() => {
    const abort = new AbortController(); abortRef.current = abort; let live = true;
    setView(undefined); setError(false);
    void controllerRef.current.getSessionContextBudget!(session.id, session.generation, abort.signal)
      .then(value => { if (live && !abort.signal.aborted) setView(value); }).catch(() => { if (live && !abort.signal.aborted) setError(true); });
    return () => { live = false; abort.abort(); if (abortRef.current === abort) abortRef.current = undefined; };
  }, [session.id, session.generation, reload]);
  const options = view ? contextBudgetOptions({ defaultWindow: numeric(view.defaultWindowTokens), maximumWindow: numeric(view.maximumWindowTokens), modelLimit: numeric(view.modelLimitTokens) }) : [];
  const current = numeric(view?.budgetTokens), defaultWindow = numeric(view?.defaultWindowTokens);
  const effective = numeric(view?.effectiveWindowTokens);
  const save = async (tokens: number | undefined) => {
    const original = view, abort = abortRef.current; if (!original || !abort || busy || abort.signal.aborted) return;
    setBusy(true); setError(false);
    try { await controllerRef.current.setSessionContextBudget!(original, tokens, abort.signal);
      if (abort.signal.aborted || abortRef.current !== abort) return;
      onChange();
      const next = await controllerRef.current.getSessionContextBudget!(session.id, session.generation, abort.signal);
      if (!abort.signal.aborted && abortRef.current === abort) setView(next);
    } catch { if (!abort.signal.aborted && abortRef.current === abort) setError(true); }
    finally { if (!abort.signal.aborted && abortRef.current === abort) setBusy(false); }
  };
  return <div className="session-context-budget">
    <p>{t("contextBudget.help")}</p>
    {!view && !error && <Spinner label={t("settings.providerGroups.loading")} />}
    {error && <p role="alert">{t("contextBudget.failed")}</p>}
    {view && <>
      {view.canConfigure ? <label>{t("contextBudget.title")}<select aria-label={t("contextBudget.title")} disabled={busy || error} value={current === undefined ? "default" : String(current)} onChange={event => void save(event.target.value === "default" ? undefined : Number(event.target.value))}>
        <option value="default">{t("contextBudget.default", { tokens: defaultWindow ? formatWorkingContextPresetTokens(defaultWindow) : "—" })}</option>
        {options.filter(value => !value.isDefault).map(value => <option key={value.tokens} value={value.tokens}>{formatWorkingContextPresetTokens(value.tokens)}</option>)}
        {current !== undefined && !options.some(value => !value.isDefault && value.tokens === current) && <option value={current}>{t("contextBudget.current", { tokens: formatWorkingContextPresetTokens(current) })}</option>}
      </select></label> : <p>{t("contextBudget.unsupported")}</p>}
      {effective !== undefined && <p>{t("contextBudget.effective", { tokens: formatTokenCount(effective) })}</p>}
      {effective !== undefined && (session.context?.usedTokens ?? 0) > effective && <p>{t("contextBudget.compactSoon")}</p>}
    </>}
    {error && <Button disabled={busy} onClick={() => setReload(value => value + 1)}>{t("common.retry")}</Button>}
  </div>;
}
function numeric(value: bigint | undefined): number | undefined { return value === undefined ? undefined : Number(value); }
