import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import type { Translator } from "./types.js";
import { Button, CheckboxControl, Modal } from "./ui.js";
import { LocalAgentAccessDecision, type DecideDesktopLocalAgentAccessRequest, type DesktopLocalAgentAccessRequest } from "@joko/contracts";

type LocalAgentApi = NonNullable<JokoDesktopApi["localAgents"]>;
type Review = { request: DesktopLocalAgentAccessRequest; origin: string;
  decide: (choice?: Pick<DecideDesktopLocalAgentAccessRequest, "decision" | "createVisibleSessions">) => void };

function sameRequest(original: DesktopLocalAgentAccessRequest, request: DesktopLocalAgentAccessRequest): boolean {
  return original.requestId === request.requestId && original.expiresAtUnixMs === request.expiresAtUnixMs
    && request.requestModelRoutes === original.requestModelRoutes
    && request.application !== undefined && request.application.clientId === original.application?.clientId
    && request.application.displayName === original.application.displayName && request.application.version === original.application.version;
}

export function DesktopLocalAgentSettings({ t }: { readonly t: Translator }): JSX.Element | null {
  const api = typeof window === "undefined" ? undefined : window.jokoDesktop?.localAgents;
  return api === undefined ? null : <LocalAgentSettingsPanel api={api} t={t} />;
}

function LocalAgentSettingsPanel({ api, t }: { readonly api: LocalAgentApi; readonly t: Translator }): JSX.Element {
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<LocalAgentApi["list"]>>>();
  const [unavailable, setUnavailable] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [review, setReview] = useState<Review>();
  const [createVisibleSessions, setCreateVisibleSessions] = useState(true);
  const currentReview = useRef<Review | undefined>(undefined);
  const mounted = useRef(false);
  const readId = useRef(0);
  const load = useCallback(async () => {
    const current = ++readId.current;
    try {
      const result = await api.list();
      if (current === readId.current) { setSnapshot(result); setUnavailable(false); }
    } catch {
      if (current === readId.current) { setSnapshot(undefined); setUnavailable(true); }
    }
  }, [api]);
  useEffect(() => {
    mounted.current = true;
    let active = true;
    let timer: number | undefined;
    const tick = async () => {
      await load();
      if (active) timer = window.setTimeout(() => { void tick(); }, 2_500);
    };
    void tick();
    return () => {
      active = false; mounted.current = false; readId.current++; window.clearTimeout(timer);
      currentReview.current?.decide();
    };
  }, [load]);
  useEffect(() => {
    if (review && (snapshot?.origin !== review.origin || !snapshot.applications.requests.some(row => sameRequest(review.request, row)))) {
      review.decide();
    }
  }, [review, snapshot]);
  const change = async (action: () => Promise<void>) => {
    setPending(true);
    setActionFailed(false);
    try { await action(); }
    catch { setActionFailed(true); }
    finally { if (mounted.current) { await load(); setPending(false); } }
  };
  const openReview = async (original: DesktopLocalAgentAccessRequest) => {
    try {
      await api.review(original.requestId, (request, origin) => new Promise(resolve => {
        if (!mounted.current || currentReview.current || snapshot?.origin !== origin || !sameRequest(original, request)
          || Number(request.expiresAtUnixMs) <= Date.now()) { resolve(undefined); return; }
        const prompt: Review = { request: structuredClone(request), origin, decide: choice => {
          if (currentReview.current !== prompt) return;
          currentReview.current = undefined;
          if (mounted.current) setReview(undefined);
          resolve(choice);
        } };
        currentReview.current = prompt;
        setCreateVisibleSessions(true);
        setReview(prompt);
      }));
    } finally { currentReview.current?.decide(); }
  };
  return <>
    <h3 className="settings-subheading">{t("settings.localAgents.title")}</h3>
    <section className="settings-card settings-list">
      {snapshot === undefined ? <p className="muted" role="status">{t(unavailable ? "settings.localAgents.unavailable" : "common.loading")}</p> : <>
        <article><div><span><strong>{t("settings.localAgents.endpoint")}</strong><small>{snapshot.origin}</small></span></div></article>
        {snapshot.applications.requests.map(request => <article key={request.requestId}>
          <div><span><strong>{request.application?.displayName}</strong><small>{request.application?.clientId}</small>
            {request.application?.version && <small><bdi>{request.application.version}</bdi></small>}
            {request.requestModelRoutes && <small>{t("settings.localAgents.modelRoutes")}</small>}</span></div>
          <Button disabled={pending || !request.application} onClick={() => void change(() => openReview(request))}>{t("settings.localAgents.review")}</Button>
        </article>)}
        {snapshot.applications.grants.map(grant => <article key={grant.grantId}>
          <div><span><strong>{grant.application?.displayName}</strong><small>{grant.application?.clientId}</small>
            {grant.application?.version && <small><bdi>{grant.application.version}</bdi></small>}
            {grant.allowModelRoutes && <small>{t("settings.localAgents.modelRoutes")}</small>}
            {grant.retired && <small role="status">{t("settings.localAgents.retired")}</small>}
            {!grant.retired && <label className="settings-checkbox-row" style={{ marginTop: 6, display: "flex", alignItems: "flex-start", gap: 8 }}>
              <CheckboxControl
                checked={grant.createVisibleSessions === true}
                disabled={pending}
                onChange={(event) => void change(() => api.setVisibleSessions(grant.grantId, event.target.checked))}
              />
              <span>
                <span>{t("settings.localAgents.createVisibleSessions")}</span>
                <small style={{ display: "block" }}>{t("settings.localAgents.createVisibleSessionsHint")}</small>
              </span>
            </label>}</span></div>
          <Button disabled={pending} tone="ghost" onClick={() => void change(() => api.revoke(grant.grantId))}>
            {t(grant.retired ? "common.retry" : "settings.localAgents.revoke")}
          </Button>
        </article>)}
        {snapshot.applications.requests.length === 0 && snapshot.applications.grants.length === 0 && <p className="muted">{t("settings.localAgents.empty")}</p>}
      </>}
      {actionFailed && <p role="alert">{t("settings.localAgents.actionFailed")}</p>}
    </section>
    {review && <Modal open dialogRole="alertdialog" title={t("settings.localAgents.reviewTitle")}
      description={t("settings.localAgents.reviewBody")} onClose={() => review.decide()}>
      <div className="settings-card settings-list">
        <article><div><span><strong><bdi>{review.request.application?.displayName}</bdi></strong>
          <small>{review.request.application?.clientId}</small>
          {review.request.application?.version && <small><bdi>{review.request.application.version}</bdi></small>}</span></div></article>
        <article><div><span><strong>{t("settings.localAgents.endpoint")}</strong><small>{review.origin}</small></span></div></article>
      </div>
      {review.request.requestModelRoutes && <p>{t("settings.localAgents.reviewModelRoutes")}</p>}
      <p>{t("settings.localAgents.reviewTrust")}</p>
      <label className="settings-checkbox-row" style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <CheckboxControl checked={createVisibleSessions} onChange={event => setCreateVisibleSessions(event.target.checked)} />
        <span>{t("settings.localAgents.createVisibleSessions")}
          <small style={{ display: "block" }}>{t("settings.localAgents.createVisibleSessionsHint")}</small>
        </span>
      </label>
      <p>{t("settings.localAgents.reviewLifetime")}</p>
      <div className="modal__actions" style={{ flexWrap: "wrap" }}>
        <Button onClick={() => review.decide()}>{t("common.cancel")}</Button>
        <Button onClick={() => review.decide({ decision: LocalAgentAccessDecision.DENY, createVisibleSessions: false })}>{t("settings.localAgents.deny")}</Button>
        <Button onClick={() => review.decide({ decision: LocalAgentAccessDecision.ALWAYS, createVisibleSessions })}>{t("settings.localAgents.allowAlways")}</Button>
        <Button tone="primary" onClick={() => review.decide({ decision: LocalAgentAccessDecision.ONCE, createVisibleSessions })}>{t("settings.localAgents.allowOnce")}</Button>
      </div>
    </Modal>}
  </>;
}
