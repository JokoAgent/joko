import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { confirmPartnerGlanceTask, partnerAutonomyMessages, readPartnerGlance, type PartnerGlanceRow } from "@joko/contracts";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import type { SessionView } from "../model.js";
import { partnerSourceKey } from "../partner-sources.js";
import { partnerConversationDragProps } from "../partner-window-navigation.js";
import { PartnerAvatar, PartnerAvatarProvider } from "./PartnerAvatar.js";
import type { Translator } from "./types.js";
import { IconButton } from "./ui.js";
import { usePartnerDocumentForeground } from "./use-partner-working-status.js";

const COLLAPSED_TASKS = 4;
const PARTNER_PREVIEW_LIMIT = 5;

export function useSidebarPartners(controller: AppController | undefined, enabled: boolean, sessions: readonly SessionView[]) {
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const foreground = usePartnerDocumentForeground();
  const state = controller?.state;
  const owner = enabled && foreground && state?.ready ? authenticatedConnectionKey(state) : undefined;
  const profile = owner && state?.activeProfile;
  const sourceKey = profile ? partnerSourceKey(profile) : undefined;
  const source = state?.partnerSources?.find(candidate => candidate.key === sourceKey && (candidate.status === "online" || candidate.status === "loading"));
  const api = useMemo(() => {
    if (owner === undefined) return undefined;
    try { return controllerRef.current?.partnerAutonomyApi?.(owner); } catch { return undefined; }
  }, [owner]);
  const [expansion, setExpansion] = useState<{ owner: string; partnerId: string; showAll: boolean }>();
  const [page, setPage] = useState<{ key: string; rows: readonly PartnerGlanceRow[] }>();
  const [failed, setFailed] = useState<string>();
  const [retry, setRetry] = useState(0);
  const rows = source?.rows.filter(row => row.lifecycle === "active" && row.initializationState === "ready") ?? [];
  const partner = owner && expansion?.owner === owner ? rows.find(row => row.id === expansion.partnerId) : undefined;
  const key = partner && JSON.stringify([owner, source?.epoch, partner.id, partner.revision.toString()]);
  const partnerId = partner?.id, revision = partner?.revision;
  const opening = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    if (!api || !key || !partnerId) return;
    const request = new AbortController();
    let reading = false;
    const read = async () => {
      if (reading || request.signal.aborted) return;
      reading = true;
      try {
        const observed = await readPartnerGlance(api, partnerId, request.signal, false);
        if (observed.partnerId !== partnerId || observed.partnerRevision?.value !== revision) throw new Error("The Partner changed.");
        if (!request.signal.aborted) { setPage({ key, rows: observed.rows }); setFailed(undefined); }
      } catch {
        if (!request.signal.aborted) { setPage(undefined); setFailed(key); }
      } finally { reading = false; }
    };
    void read();
    const refresh = window.setInterval(read, 30_000);
    return () => { request.abort(); opening.current?.abort(); window.clearInterval(refresh); };
  }, [api, key, partnerId, revision, retry]);

  const taskPairs = useMemo(() => {
    if (!key || !page || page.key !== key) return [];
    const byId = new Map<string, SessionView | undefined>();
    for (const session of sessions) byId.set(session.id, byId.has(session.id) ? undefined : session);
    return page.rows.flatMap(row => {
      const session = byId.get(row.sessionId);
      if (!session || !row.online || row.creatorPartnerId !== partnerId || session.targetId !== row.targetId
        || session.generation !== row.generation || session.archived || session.provisionalDraftId) return [];
      return [{ row, session }];
    });
  }, [key, page, partnerId, sessions]);
  const displayed = expansion?.showAll ? taskPairs : taskPairs.slice(0, COLLAPSED_TASKS);
  const current = useRef({ key, displayed });
  current.current = { key, displayed };
  const confirm = async (sessionId: string, open: (session: SessionView) => void) => {
    const scoped = displayed.find(task => task.session.id === sessionId);
    if (!key || !scoped || !api || !partnerId) return;
    const request = new AbortController(); opening.current?.abort(); opening.current = request;
    try {
      const id = await confirmPartnerGlanceTask(api, partnerId, scoped.row, request.signal, revision);
      if (request.signal.aborted || current.current.key !== key) return;
      const live = current.current.displayed.find(task => task.session.id === id && task.session.targetId === scoped.row.targetId
        && task.session.generation === scoped.row.generation);
      if (live) open(live.session);
    } catch { if (!request.signal.aborted) { setPage(undefined); setFailed(key); } }
  };
  const toggle = (id: string) => {
    if (!owner) return;
    opening.current?.abort();
    setPage(undefined); setFailed(undefined);
    setExpansion(partner?.id === id ? undefined : { owner, partnerId: id, showAll: false });
  };
  return { owner, profile, source, rows, available: api !== undefined, partner, displayed, confirm, toggle,
    hasMore: taskPairs.length > COLLAPSED_TASKS, showAll: expansion?.showAll === true,
    toggleAll: () => setExpansion(previous => previous && { ...previous, showAll: !previous.showAll }),
    loading: !!key && page?.key !== key && failed !== key, failed: !!key && failed === key,
    retry: () => { setFailed(undefined); setRetry(current => current + 1); } };
}

export function SidebarPartners({ controller, navigation, t, onClose, renderTasks }: {
  readonly controller: AppController;
  readonly navigation: ReturnType<typeof useSidebarPartners>;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly renderTasks: (sessions: readonly SessionView[]) => ReactNode;
}): JSX.Element | null {
  const { owner, profile, source, rows, available, partner, displayed } = navigation;
  const [failure, setFailure] = useState<{ owner: string; partnerId: string }>();
  const [unfoldedOwner, setUnfoldedOwner] = useState<string>();
  if (!owner || !profile || !source || rows.length === 0) return null;
  const unfolded = unfoldedOwner === owner;
  const preview = rows.slice(0, PARTNER_PREVIEW_LIMIT);
  if (partner && !preview.includes(partner)) preview[preview.length - 1] = partner;
  const m = partnerAutonomyMessages(controller.state.effectiveLocale);
  const openPartner = async (id: string) => {
    setFailure(undefined);
    try { await controller.openSourcePartner?.(source.key, id, "session"); onClose(); }
    catch { setFailure({ owner, partnerId: id }); }
  };
  const title = t("nav.partners");
  return <PartnerAvatarProvider controller={controller} sourceKey={source.key} ownerKey={owner}>
    <section className="partner-groups-navigation sidebar-partners" aria-label={title}>
      <header>{title}</header>
      {(unfolded ? rows : preview).map(row => <div key={row.id} data-sidebar-partner-id={row.id}>
        <div className="partner-group-pin-row">
          <button type="button" className={`partner-group-directory-row${controller.state.route.kind === "session" && controller.state.route.partnerId === row.id ? " is-active" : ""}`}
            {...partnerConversationDragProps(profile, "private", row.id, row.displayName, t("session.openNewWindow"))}
            onClick={() => void openPartner(row.id)}><PartnerAvatar preset={row.avatar} partner={row} /><span><strong>{row.displayName}</strong></span></button>
          {available && <IconButton label={`${row.displayName} · ${t("projects.tasks")}`} aria-expanded={partner?.id === row.id}
            onClick={() => navigation.toggle(row.id)}>{partner?.id === row.id ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</IconButton>}
        </div>
        {failure?.owner === owner && failure.partnerId === row.id && <p role="alert">{t("partners.actionFailed")}</p>}
        {partner?.id === row.id && <div className="sidebar-partner-tasks">
          {renderTasks(displayed.map(({ row: task, session }) => ({ ...session, name: task.title || session.name })))}
          {navigation.failed && <p role="alert">{m.failed} <button type="button" onClick={navigation.retry}>{m.refresh}</button></p>}
          {navigation.loading && <p className="sidebar__empty" role="status">{m.loading}</p>}
          {!navigation.failed && !navigation.loading && displayed.length === 0 && <p className="sidebar__empty">{t("partners.noTasks")}</p>}
          {navigation.hasMore && <button type="button" className="session-list-show-all" onClick={navigation.toggleAll}>{navigation.showAll ? m.less : m.more}</button>}
        </div>}
      </div>)}
      {rows.length > PARTNER_PREVIEW_LIMIT && <button type="button" className="session-list-show-all" aria-expanded={unfolded}
        onClick={() => setUnfoldedOwner(unfolded ? undefined : owner)}>{unfolded ? m.less : m.more}</button>}
    </section>
  </PartnerAvatarProvider>;
}
