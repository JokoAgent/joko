import { useEffect, useRef, useState, type JSX } from "react";
import { confirmPartnerGlanceTask, partnerAutonomyMessages, partnerGlanceSections, partnerGlanceTaskGroups, readPartnerGlance, type GetPartnerGlanceResponse,
  partnerGlanceWorkspace, type PartnerAutonomyApi, type PartnerGlanceOwner, type PartnerGlanceRow, type PartnerGlanceSection } from "@joko/contracts";
import { type liveInboxSources, webPartnerTasks } from "../task-inbox-sources.js";
import { useTaskSnoozeClock } from "../use-task-snooze-clock.js";
import { CodeHostPullRequestSummary } from "./CodeHostPullRequestSummary.js";
import { PartnerGlanceContents } from "./PartnerGlanceContents.js";
import { PartnerChannelDetail } from "./PartnerChannelDetail.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function PartnerAutonomyPanel({ api, partnerId, snapshot, workspaceOwner, locale, t, onOpenTask, onOpenPullRequest, onOpenWorkbench }: {
  readonly api: PartnerAutonomyApi; readonly partnerId: string; readonly locale?: string; readonly t: Translator;
  readonly snapshot?: Parameters<typeof liveInboxSources>[0]; readonly onOpenTask: (sessionId: string) => void;
  readonly workspaceOwner?: PartnerGlanceOwner; readonly onOpenWorkbench?: () => void;
  readonly onOpenPullRequest?: (sessionId: string, url: string) => Promise<void>;
}): JSX.Element {
  const m = partnerAutonomyMessages(locale), element = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false), [expanded, setExpanded] = useState<Partial<Record<PartnerGlanceSection, boolean>>>({});
  const [page, setPage] = useState<{ api: PartnerAutonomyApi; partnerId: string; value: GetPartnerGlanceResponse }>(), [failed, setFailed] = useState(false);
  const now = useTaskSnoozeClock(open ? snapshot?.sessions ?? [] : [], element.current?.ownerDocument);
  const opening = useRef<AbortController | undefined>(undefined);
  const [channel, setChannel] = useState<string>();
  const [channelsOnly, setChannelsOnly] = useState(false);
  useEffect(() => { setChannelsOnly(false); }, [api, partnerId, open]);
  const [linkFailed, setLinkFailed] = useState(false), [refresh, setRefresh] = useState(0);
  useEffect(() => {
    setChannel(undefined);
    if (!open) return;
    const owner = element.current!.ownerDocument;
    let request: AbortController | undefined;
    const read = () => {
      request?.abort();
      if (owner.hidden) { opening.current?.abort(); setPage(undefined); setChannel(undefined); return; }
      const scope = request = new AbortController();
      void readPartnerGlance(api, partnerId, scope.signal).then(value => {
        if (!scope.signal.aborted) { setPage({ api, partnerId, value }); setFailed(false); }
      }).catch(() => { if (!scope.signal.aborted) { setFailed(true); setPage(undefined); } });
    };
    read();
    const timer = owner.defaultView?.setInterval(read, 30_000);
    owner.addEventListener("visibilitychange", read);
    return () => { request?.abort(); opening.current?.abort(); owner.defaultView?.clearInterval(timer); owner.removeEventListener("visibilitychange", read); };
  }, [open, api, partnerId, refresh]);

  const close = () => { if (element.current) element.current.open = false; };
  const observation = open && page?.api === api && page.partnerId === partnerId ? page.value : undefined;
  const rows = observation?.rows ?? [];
  const workspace = partnerGlanceWorkspace(observation, workspaceOwner, locale);
  const { grouped, matched, channelTasks } = webPartnerTasks(rows, snapshot, now);
  const browsingChannels = channelsOnly && !!channelTasks.length;
  const openVerified = async (verify: (signal: AbortSignal) => Promise<() => void>, onFailure: () => void) => {
    const request = new AbortController(); opening.current?.abort(); opening.current = request;
    const active = () => !request.signal.aborted && element.current?.open && !element.current.ownerDocument.hidden;
    try {
      const navigate = await verify(request.signal);
      if (active()) { close(); navigate(); }
    } catch { if (active()) onFailure(); }
    finally { if (opening.current === request) opening.current = undefined; }
  };
  const openTask = (row: PartnerGlanceRow) => {
    if (row.channel) {
      opening.current?.abort();
      const key = row.channel.bindingKey;
      setChannel(current => current === key ? undefined : key);
      return;
    }
    setChannel(undefined);
    return openVerified(async signal => {
      const sessionId = await confirmPartnerGlanceTask(api, partnerId, row, signal, observation?.partnerRevision?.value);
      return () => onOpenTask(sessionId);
    }, () => { setPage(undefined); setFailed(true); });
  };
  const references = rows.flatMap(row => {
    return (matched.get(row)?.codeHostPullRequests ?? []).map(ref => ({ ref, sessionId: row.sessionId }));
  });
  const unique = new Map(references.map(item => [item.ref.key, item]));
  return <details ref={element} className="partner-glance" onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) { opening.current?.abort(); setExpanded({}); setPage(undefined); setFailed(false); setLinkFailed(false); }
  }}><summary>{m.glance}</summary>
    <div className="partner-glance__content" aria-label={m.glance}>
      {open && element.current && <PartnerGlanceContents api={api} partnerId={partnerId} locale={locale} owner={element.current.ownerDocument}
        close={close} openVerified={openVerified} />}
      {failed && <p role="alert">{m.failed} <Button onClick={() => setRefresh(value => value + 1)}>{m.refresh}</Button></p>}
      {workspaceOwner && (observation?.workspaceUnavailable || observation?.workspace && !workspace) && <p role="alert">{m.workspaceFailed}
        <Button onClick={() => setRefresh(value => value + 1)}>{m.refresh}</Button></p>}
      {!!workspace?.projects.length && <section><h3>{m.projects}</h3><ul>{workspace.projects.map((name, index) =>
        <li key={index}>{name}</li>)}</ul></section>}
      {!!workspace?.automations.length && <section><h3>{m.automations}</h3><ul>{workspace.automations.map(item =>
        <li key={item.key}><span>{item.title}</span> <small>{item.status}</small></li>)}</ul></section>}
      {workspace && onOpenWorkbench && <Button onClick={() => { close(); onOpenWorkbench(); }}>{m.openWorkspace}</Button>}
      {!!channelTasks.length && <Button aria-pressed={browsingChannels} onClick={() => {
        opening.current?.abort(); setChannel(undefined); setChannelsOnly(!browsingChannels);
      }}>{browsingChannels ? m.backToTasks : m.allChannels}</Button>}
      {partnerGlanceSections.map(section => {
        if (browsingChannels && section !== "channels") return null;
        const tasks = browsingChannels ? channelTasks : grouped[section];
        if (!tasks.length) return null;
        const fold = !browsingChannels && section !== "inbox" && section !== "working" && tasks.length > 5;
        const showAll = expanded[section] === true, label = section === "recent" || section === "silent" || section === "channels" ? m[section] : t(`inbox.section.${section}`);
        return <section key={section}><h3>{label}</h3>
          {partnerGlanceTaskGroups(section, fold && !showAll ? tasks.slice(0, 5) : tasks).map(group =>
            <div key={group.key}>{group.title && <h4>{group.title}</h4>}<ul>{group.tasks.map(({ row, unread, canOpen }) =>
              <li key={row.sessionId}><button type="button" disabled={!canOpen} onClick={() => void openTask(row)}
                aria-expanded={row.channel && channel === row.channel.bindingKey}>
                {row.title}{unread && <small>{m.unread}</small>}
                {browsingChannels && row.channel?.pinned && <small>{m.pinned}</small>}
                {row.channel && section !== "channels" && <small>{row.channel.displayName}{row.channel.pinned && ` · ${m.pinned}`}</small>}
              </button>
              {canOpen && row.channel && channel === row.channel.bindingKey && observation?.partnerRevision &&
                <PartnerChannelDetail api={api} partnerId={partnerId} revision={observation.partnerRevision.value} row={row} locale={locale}
                  onChanged={() => { setChannel(undefined); setRefresh(value => value + 1); }} />}
              </li>)}</ul></div>)}
          {fold && <Button aria-expanded={showAll} aria-label={`${label} · ${showAll ? m.less : m.more}`}
            onClick={() => setExpanded(value => ({ ...value, [section]: !showAll }))}>{showAll ? m.less : m.more}</Button>}</section>;
      })}
      {unique.size > 0 && <section><h3>{m.requests}</h3><ul>{[...unique.values()].map(({ ref, sessionId }) => <li key={ref.key}>
        <span>{ref.projection?.title || `${ref.repositoryOwner}/${ref.repositoryName}`}</span>
        <CodeHostPullRequestSummary pullRequests={[ref]} t={t} onOpen={onOpenPullRequest && (url => {
          setLinkFailed(false);
          void onOpenPullRequest(sessionId, url).catch(() => setLinkFailed(true));
        })} />
      </li>)}</ul>{linkFailed && <p role="alert">{m.openFailed}</p>}</section>}
    </div>
  </details>;
}
