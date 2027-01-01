import { Archive, ChevronDown, ChevronRight, Copy, EyeOff, MessageSquare, Monitor, Pin, Trash2, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { confirmPartnerGlanceTask, partnerAutonomyMessages, partnerTaskGroups, readPartnerGlance, readPartnerTaskRows,
  samePartnerGlanceTask, type PartnerGlanceRow, type PartnerTaskMember } from "@joko/contracts";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { SidebarPartnerList } from "../sidebar-layout.js";
import type { AppController } from "../controller.js";
import type { MachineSelection } from "../machine-federation.js";
import type { AppSnapshot, ConnectionProfile, SessionView } from "../model.js";
import { useTaskSnoozeClock } from "../use-task-snooze-clock.js";
import { webPartnerTasks } from "../task-inbox-sources.js";
import { matchesPartnerSourceTask, partnerSourceKey, type PartnerSourceTaskView } from "../partner-sources.js";
import { PartnerChannelDetail } from "./PartnerChannelDetail.js";
import { PartnerConversationButton } from "./PartnerConversationButton.js";
import { partnerSplitDrop, withPartnerSplitDrag } from "../partner-split-drag.js";
import { partnerConversationButton } from "../partner-window-navigation.js";
import { PartnerAvatar, PartnerAvatarProvider } from "./PartnerAvatar.js";
import { partnerListAttentionOnly, partnerListShowsIcons, SidebarConversationList, SidebarPartnerHeader, useGroupListView, useSidebarGroupsPresent } from "./SidebarPartnerView.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Modal } from "./ui.js";
import { HiddenPartners, usePartnerVisibility } from "./PartnerVisibility.js";
import { usePartnerDocumentForeground } from "./use-partner-working-status.js";

const COLLAPSED_TASKS = 4;

export function useSidebarPartners(controller: AppController | undefined, list: SidebarPartnerList, enabled: boolean, sessions: readonly SessionView[],
  selection: MachineSelection = "all",
  sourceMatcher?: (profile: ConnectionProfile, snapshot: AppSnapshot) => (session: SessionView) => boolean,
  channelMatcher?: (profile: ConnectionProfile, row: PartnerGlanceRow) => boolean) {
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const foreground = usePartnerDocumentForeground();
  const state = controller?.state;
  const owner = enabled && foreground && state?.ready ? authenticatedConnectionKey(state) : undefined;
  const activeProfile = owner ? state?.activeProfile : undefined;
  const activeKey = activeProfile && partnerSourceKey(activeProfile);
  const remoteAvailable = !!controller?.readSourcePartnerTasks && !!controller.openSourcePartnerTask;
  const profiles = new Map((state?.profiles ?? []).map(profile => [partnerSourceKey(profile), profile]));
  if (activeKey && activeProfile) profiles.set(activeKey, activeProfile);
  const visibility = usePartnerVisibility(owner ? controller : undefined);
  const allEntries = owner ? (state?.partnerSources ?? []).flatMap(source => {
    const profile = profiles.get(source.key);
    const local = source.key === activeKey;
    if (!profile || !local && !remoteAvailable || selection !== "all" && !selection.includes(profile.id)
      || source.status !== "online" && source.status !== "loading") return [];
    const ready = source.rows.filter(row => row.lifecycle === "active" && row.initializationState === "ready");
    const partners = ready.map(row => ({ key: JSON.stringify([source.key, row.id]), source, profile, row, local,
      name: row.displayName, members: [{ partnerId: row.id, revision: row.revision }] as PartnerTaskMember[] }));
    const rooms = partnerTaskGroups(source.taskGroups).flatMap(room => {
      const members = room.members.flatMap<PartnerTaskMember>(group => {
        if (group.assistant) return [{ partnerId: "", revision: group.accessRevision, group }];
        const row = ready.find(item => item.id === group.partnerId);
        return row ? [{ partnerId: row.id, revision: row.revision, group }] : [];
      });
      return members.length ? [{ key: JSON.stringify([source.key, "group", room.key]), source, profile, row: undefined,
        local, name: room.name, members }] : [];
    });
    return [...partners, ...rooms];
  }).sort((left, right) => (right.row?.pinnedAt ?? 0) - (left.row?.pinnedAt ?? 0)
    || Number(right.local) - Number(left.local)) : [];
  const archived = activeProfile && state?.connectionState === "connected" && state.connectionGeneration !== undefined
    && (selection === "all" || selection.includes(activeProfile.id))
    ? state.partnerSources?.find(source => source.key === activeKey && source.status === "online")?.archived ?? [] : [];
  const hidden = allEntries.flatMap(entry => entry.row && visibility.hidden(entry.source, entry.row)
    ? [{ source: entry.source, row: entry.row }] : []);
  const entries = allEntries.filter(entry => !entry.row || !visibility.hidden(entry.source, entry.row));
  const api = useMemo(() => {
    if (owner === undefined) return undefined;
    try { return controllerRef.current?.partnerAutonomyApi?.(owner); } catch { return undefined; }
  }, [owner]);
  const [expansion, setExpansion] = useState<{ owner: string; entryKey: string; showAll: boolean }>();
  const [page, setPage] = useState<{ key: string; rows: readonly PartnerGlanceRow[]; remote?: AppSnapshot; channels?: PartnerSourceTaskView["channels"] }>();
  const [channel, setChannel] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [retry, setRetry] = useState(0);
  const active = entries.find(entry => entry.local && entry.row && state?.route.kind === "session" && state.route.partnerId === entry.row.id);
  const visible = partnerListAttentionOnly(list)
    ? entries.filter(entry => entry === active || (entry.row && (entry.row.unreadReplyCount > 0 || entry.source.attention?.has(entry.row.id)))) : entries;
  // Only a visible nested task list takes ownership of rows from the main sidebar.
  const selected = owner && expansion?.owner === owner && !partnerListShowsIcons(list)
    ? visible.find(entry => entry.key === expansion.entryKey) : undefined;
  const sourceKey = selected?.source.key, local = selected?.local;
  const key = selected && JSON.stringify([owner, selected.key, selected.source.epoch, selected.members.map(member =>
    [member.partnerId, String(member.revision), member.group?.actorId, member.group?.accessRevision.toString()])]);
  const opening = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setChannel(undefined);
    if (!key || !sourceKey || !selected) return;
    const request = new AbortController();
    let reading = false;
    const read = async () => {
      if (reading || request.signal.aborted) return;
      reading = true;
      try {
        let remote: AppSnapshot | undefined;
        let channels: PartnerSourceTaskView["channels"];
        const rows = await readPartnerTaskRows(selected.members, request.signal, async ({ partnerId, revision, group }) => {
          const assistant = group?.assistant ? group : undefined;
          if (local) {
            if (!api) throw new Error("The Partner task source is unavailable.");
            const observed = await readPartnerGlance(api, partnerId, request.signal, false, assistant);
            if (observed.partnerId !== partnerId || (observed.assistantGroup?.accessRevision ?? observed.partnerRevision?.value) !== revision) {
              throw new Error("The Partner changed.");
            }
            return observed.rows;
          }
          const readTasks = controllerRef.current?.readSourcePartnerTasks;
          const observed = assistant ? await readTasks?.(sourceKey, partnerId, revision, request.signal, assistant)
            : await readTasks?.(sourceKey, partnerId, revision, request.signal);
          if (!observed || remote && remote.generation !== observed.snapshot.generation) throw new Error("The saved Partner task source changed.");
          remote = observed.snapshot;
          if (!group) channels = observed.channels;
          return observed.rows;
        });
        if (!request.signal.aborted) { setPage({ key, rows, remote, channels }); setFailed(undefined); }
      } catch {
        if (!request.signal.aborted) { setPage(undefined); setFailed(key); }
      } finally { reading = false; }
    };
    void read();
    const refresh = window.setInterval(read, 30_000);
    return () => { request.abort(); opening.current?.abort(); window.clearInterval(refresh); };
  }, [api, key, local, retry, sourceKey]);

  const taskNow = useTaskSnoozeClock(key && page?.key === key ? page.remote?.sessions ?? sessions : []);
  const taskPairs = useMemo(() => {
    if (!key || !page || page.key !== key || !selected) return [];
    const snapshot = page.remote ?? (state?.snapshot && { ...state.snapshot, sessions });
    if (!snapshot) return [];
    const matchesSource = sourceMatcher?.(selected.profile, snapshot);
    const { sidebar, matched } = webPartnerTasks(page.rows, snapshot, taskNow);
    return sidebar.flatMap<{ row: PartnerGlanceRow; session?: SessionView }>(row => {
      if (row.channel) {
        if (!selected.row || !(selected.local ? api : page.channels) || channelMatcher && !channelMatcher(selected.profile, row)
          || selected.local && state?.snapshot?.sessions.some(item => item.id === row.sessionId)) return [];
        return [{ row }];
      }
      const session = matched.get(row);
      if (!session || !matchesPartnerSourceTask(session, row)
        || matchesSource && !matchesSource(session)) return [];
      return [{ row, session }];
    });
  }, [api, key, sourceMatcher, channelMatcher, page, selected?.profile, sessions, state?.snapshot, taskNow]);
  const preview = expansion?.showAll ? taskPairs : taskPairs.slice(0, COLLAPSED_TASKS);
  const displayed = preview.flatMap(({ row, session }) => session ? [{ row, session }] : []);
  const current = useRef({ key, displayed });
  current.current = { key, displayed };
  const confirm = async (sessionId: string, open: (session: SessionView) => void) => {
    const scoped = displayed.find(task => task.session.id === sessionId);
    const member = selected?.members.find(item => item.group?.assistant ? scoped?.row.group?.assistant
      : item.partnerId === scoped?.row.creatorPartnerId);
    if (!key || !scoped || !sourceKey || !member) return;
    const { partnerId, revision } = member;
    const request = new AbortController(); opening.current?.abort(); opening.current = request;
    try {
      if (!local) {
        await controllerRef.current?.openSourcePartnerTask?.(sourceKey, partnerId, revision, scoped.row, request.signal);
        if (!request.signal.aborted) open(scoped.session);
        return;
      }
      if (!api) return;
      const id = await confirmPartnerGlanceTask(api, partnerId, scoped.row, request.signal, revision);
      if (request.signal.aborted || current.current.key !== key) return;
      const live = current.current.displayed.find(task => task.session.id === id && samePartnerGlanceTask(scoped.row, task.row));
      if (live) open(live.session);
    } catch { if (!request.signal.aborted) { setPage(undefined); setFailed(key); } }
  };
  const toggle = (entryKey: string) => {
    if (!owner) return;
    opening.current?.abort();
    setPage(undefined); setFailed(undefined);
    setExpansion(selected?.key === entryKey ? undefined : { owner, entryKey, showAll: false });
  };
  return { owner, entries, active, visible, archived, hidden, visibility, localAvailable: api !== undefined, selected, displayed, preview, confirm, toggle,
    channel, channelApi: local ? api : page?.channels,
    toggleChannel: (id: string) => { opening.current?.abort(); setChannel(current => current === id ? undefined : id); },
    remoteGeneration: page?.key === key ? page?.remote?.generation : undefined,
    hasMore: taskPairs.length > COLLAPSED_TASKS, showAll: expansion?.showAll === true,
    toggleAll: () => setExpansion(previous => previous && { ...previous, showAll: !previous.showAll }),
    loading: !!key && page?.key !== key && failed !== key, failed: !!key && failed === key,
    retry: () => { setFailed(undefined); setRetry(current => current + 1); } };
}

export function SidebarPartners({ controller, navigation, list, change, t, onClose, renderTasks }: {
  readonly controller: AppController;
  readonly list: SidebarPartnerList;
  readonly change: (list: SidebarPartnerList) => void;
  readonly navigation: ReturnType<typeof useSidebarPartners>;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly renderTasks: (sessions: readonly SessionView[]) => ReactNode;
}): JSX.Element | null {
  const { owner, entries, active, visible, localAvailable, selected, preview: taskPreview, displayed, channelApi } = navigation;
  const { icons } = useGroupListView();
  const [failure, setFailure] = useState<{ owner: string; entryKey: string }>();
  const [unfoldedOwner, setUnfoldedOwner] = useState<string>();
  const [transfer, setTransfer] = useState<{ owner: string; key: string; revision: bigint; epoch: number }>();
  const hasGroups = useSidebarGroupsPresent();
  if (!owner) return <SidebarConversationList t={t} />;
  const { archived } = navigation;
  if (!entries.length && !navigation.hidden.length && !archived.length && !hasGroups) return null;
  const openArchived = (row: typeof archived[number], kind: "archived-settings" | "archived-delete") => {
    const { activeProfile, connectionState, connectionGeneration, snapshot } = controller.state;
    if (!activeProfile || connectionState !== "connected" || connectionGeneration === undefined || document.visibilityState === "hidden") return;
    controller.navigate({ kind: "partners", rosterSelection: {
      kind, sourceKey: partnerSourceKey(activeProfile), connectionGeneration, serviceGeneration: String(snapshot.generation),
      partnerId: row.id, homeTargetId: row.homeTargetId, revision: String(row.revision), name: row.displayName
    } });
    onClose();
  };
  const unfolded = unfoldedOwner === owner;
  const showAll = () => {
    setUnfoldedOwner(owner);
    change({ ...list, icons: false, collapsed: false });
  };
  const m = partnerAutonomyMessages(controller.state.effectiveLocale);
  const destinations = (server: string) => controller.state.profiles.filter(profile => profile.serverId !== server
    && controller.state.partnerSources?.some(item => item.key === partnerSourceKey(profile) && item.status === "online"));
  const transferring = transfer?.owner === owner && visible.find(item => item.key === transfer.key && item.source.status === "online"
    && item.source.epoch === transfer.epoch && item.row?.revision === transfer.revision);
  const openPartner = async (sourceKey: string, id: string, entryKey: string) => {
    setFailure(undefined);
    try { await controller.openSourcePartner?.(sourceKey, id, "session"); onClose(); }
    catch { setFailure({ owner, entryKey }); }
  };
  const partners = visible.map(({ key, source, row, profile, local, name }) => {
    const review = (kind: "duplicate" | "delete") => {
      if (!row || !controller.openSourcePartner) return;
      setFailure(undefined);
      void controller.openSourcePartner(source.key, row.id, {
        kind, epoch: source.epoch, revision: row.revision, name: row.displayName
      }).then(onClose).catch(() => setFailure({ owner, entryKey: key }));
    };
    const button = row && partnerConversationButton(source.status === "online" ? profile : undefined, "private",
      row.id, row.displayName, t("session.openNewWindow"), () => void openPartner(source.key, row.id, key));
    const status = row && source.attention?.get(row.id);
    const attention = status && t(status === "waiting" ? "workbench.state.waiting" : "partners.state.error");
    const unread = row && row.unreadReplyCount > 0 ? t("partners.unreadReplies", { count: row.unreadReplyCount }) : undefined;
    return {
      key, name, activityAt: row?.activityAt ?? 0, pinnedAt: row?.pinnedAt, attention, unread,
      active: active?.key === key, expanded: selected?.key === key,
      node: <PartnerAvatarProvider controller={controller}
        sourceKey={source.key} ownerKey={`${owner}:${source.epoch}`}><div data-sidebar-partner-id={row?.id} data-machine-profile={profile.id}>
        <div className="partner-group-pin-row">
          {row && button ? <PartnerConversationButton name={name} t={t} active={active?.key === key} activation={{ ...button, props: withPartnerSplitDrag(button.props, partnerSplitDrop(controller, source.key, row)) }}
            owner={JSON.stringify([owner, key, source.epoch, String(row.revision), row.pinnedAt])} pinned={!!row.pinnedAt}
            actions={source.status === "online" ? [{ label: t("partners.hide"), icon: <EyeOff aria-hidden="true" />, run: () => {
              setFailure(undefined);
              void navigation.visibility.change(source, row, true).catch(() => setFailure({ owner, entryKey: key }));
            } },
            ...(local && controller.openSourcePartner ? [{ label: t("partners.duplicate"), icon: <Copy aria-hidden="true" />, run: () => review("duplicate") }] : []),
            ...(controller.readPartnerTransfer && controller.openSourcePartner && destinations(profile.serverId).length
              ? [{ label: t("partners.transfer"), icon: <Monitor aria-hidden="true" />,
                run: () => setTransfer({ owner, key, revision: row.revision, epoch: source.epoch }) }] : []),
            ...(controller.openSourcePartner ? [{ label: t("common.delete"), icon: <Trash2 aria-hidden="true" />, run: () => review("delete") }] : [])] : undefined}
            title={icons ? [name, ...(!local ? [source.name] : []), row.latestReplyPreview].filter(Boolean).join(" · ") : undefined}
            onPin={source.status === "online" && controller.pinSourcePartner ? () => {
              setFailure(undefined);
              void controller.pinSourcePartner!(source.key, source.epoch, row).catch(() => setFailure({ owner, entryKey: key }));
            } : undefined}><PartnerAvatar closeUp preset={row.avatar} partner={row} />
            <span className={icons ? "sr-only" : undefined}><strong>{row.displayName}{!local && <small> · {source.name}</small>}</strong>
              {row.latestReplyPreview && <small>{row.latestReplyPreview}</small>}</span>
            {!!row.pinnedAt && <Pin className="sidebar-partner-pin" aria-label={t("partnerGroup.unpin", { name })} />}
            {attention && <span className="partner-group-unread partner-group-unread--attention" aria-label={attention} />}
            {unread && <span className="partner-group-unread" aria-label={unread} />}
          </PartnerConversationButton>
            : <button type="button" className="partner-group-directory-row" aria-expanded={selected?.key === key}
              title={icons ? [name, ...(!local ? [source.name] : [])].join(" · ") : undefined}
              disabled={local && !localAvailable} onClick={() => { if (icons) showAll(); navigation.toggle(key); }}>
              <Users aria-hidden="true" /><span className={icons ? "sr-only" : undefined}><strong>{name}</strong>{!local && <small>{source.name}</small>}</span>
              {!icons && (selected?.key === key ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />)}</button>}
          {!icons && row && (!local || localAvailable) && <IconButton label={[name, ...(!local ? [source.name] : []), t("projects.tasks")].join(" · ")}
            aria-expanded={selected?.key === key} onClick={() => navigation.toggle(key)}>{selected?.key === key ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</IconButton>}
        </div>
        {failure?.owner === owner && failure.entryKey === key && <p role="alert">{t("partners.actionFailed")}</p>}
        {selected?.key === key && <div className="sidebar-partner-tasks">
          {local && taskPreview.length === displayed.length ? renderTasks(displayed.map(({ row: task, session }) => ({
            ...session, name: task.title || session.name
          }))) : taskPreview.map(({ row: task, session }) => {
            const channel = task.channel;
            if (channel && row && channelApi) return <div key={task.sessionId}>
              <button type="button" className="session-row__main" data-partner-channel-id={task.sessionId}
                aria-expanded={navigation.channel === channel.bindingKey} onClick={() => navigation.toggleChannel(channel.bindingKey)}>
                <MessageSquare aria-hidden="true" /><span>{task.title} · {channel.displayName}</span></button>
              {navigation.channel === channel.bindingKey && <PartnerChannelDetail api={channelApi} partnerId={row.id}
                revision={row.revision} row={task} locale={controller.state.effectiveLocale} onChanged={navigation.retry} />}
            </div>;
            if (!session) return null;
            return local ? <div key={task.sessionId}>{renderTasks([{ ...session, name: task.title || session.name }])}</div>
              : <ul key={task.sessionId}><li className="session-row">
                <button type="button" className="session-row__main" data-partner-task-id={task.sessionId} onClick={() => void navigation.confirm(task.sessionId, onClose)}>
                  <MessageSquare aria-hidden="true" /><span>{task.title}</span></button></li></ul>;
          })}
          {navigation.failed && <p role="alert">{m.failed} <button type="button" onClick={navigation.retry}>{m.refresh}</button></p>}
          {navigation.loading && <p className="sidebar__empty" role="status">{m.loading}</p>}
          {!navigation.failed && !navigation.loading && taskPreview.length === 0 && <p className="sidebar__empty">{t("partners.noTasks")}</p>}
          {navigation.hasMore && <button type="button" className="session-list-show-all" onClick={navigation.toggleAll}>{navigation.showAll ? m.less : m.more}</button>}
        </div>}
      </div></PartnerAvatarProvider>
    };
  });
  return <SidebarConversationList t={t} partners={partners} unfolded={unfolded} showAll={showAll}
    toggle={{ label: unfolded ? m.less : m.more, click: () => setUnfoldedOwner(unfolded ? undefined : owner) }}
    footer={archived.length > 0 && <section aria-label={t("partners.archivedPartners")}>
      <div className="sidebar__empty">{t("partners.archivedPartners")}</div>
      {archived.map(row => <div key={row.id} className="partner-group-pin-row">
        <button type="button" className="session-row__main" title={row.displayName} onClick={() => openArchived(row, "archived-settings")}>
          <Archive aria-hidden="true" /><span className="session-row__copy"><span className="session-row__title-line"><span className="sidebar-title-marquee">{row.displayName}</span></span></span>
        </button>
        <IconButton label={t("partners.deleteTitle", { name: row.displayName })} onClick={() => openArchived(row, "archived-delete")}>
          <Trash2 aria-hidden="true" />
        </IconButton>
      </div>)}
    </section>}
    header={<><SidebarPartnerHeader key={owner} list={list} change={change} showAll={showAll} t={t}
      pinnedPartner={entries.some(entry => entry.source.status === "online" && !!entry.row?.pinnedAt)} />
      {transferring && transferring.row && <Modal open showClose closeLabel={t("common.close")} title={t("partners.transfer")}
        description={t("partners.transferChoose")} onClose={() => setTransfer(undefined)}>
        <div className="partner-group-form">
          <strong>{transferring.name} · {transferring.source.name}</strong>
          {destinations(transferring.profile.serverId).map(profile => <Button key={partnerSourceKey(profile)} onClick={() => {
            setTransfer(undefined); setFailure(undefined);
            const { row, source, key } = transferring;
            if (row && controller.openSourcePartner) void controller.openSourcePartner(source.key, row.id, {
              kind: "transfer", epoch: source.epoch, revision: row.revision, name: row.displayName, targetKey: partnerSourceKey(profile)
            }).then(onClose).catch(() => setFailure({ owner, entryKey: key }));
          }}><Monitor aria-hidden="true" />{profile.name}</Button>)}
        </div>
      </Modal>}
      {navigation.hidden.length > 0 && <HiddenPartners key={"hidden:" + owner} entries={navigation.hidden} visibility={navigation.visibility} t={t} />}</>} />;
}
