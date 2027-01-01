import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Users } from "lucide-react";
import { networkGroupRoute, partnerNetworkActorName, PartnerGroupViewController,
  type PartnerGroupSummary, type PartnerNetworkRoom, type PartnerSkillsApi } from "@joko/contracts";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import type { MachineSelection } from "../machine-federation.js";
import type { ConnectionProfile } from "../model.js";
import { partnerSourceKey, type PartnerSourceRow, type PartnerSourceView } from "../partner-sources.js";
import { groupDrop, partnerSplitDrop, withPartnerSplitDrag } from "../partner-split-drag.js";
import { partnerConversationButton } from "../partner-window-navigation.js";
import { PartnerAvatar, PartnerAvatarProvider } from "./PartnerAvatar.js";
import { usePartnerNetworkDirectory } from "./PartnerNetwork.js";
import { usePartnerDocumentForeground } from "./use-partner-working-status.js";
import { cx } from "./ui.js";
import type { Translator } from "./types.js";

export interface PartnerSearchOption {
  readonly kind: "partnerConversation";
  readonly key: string;
  readonly owner: string;
  readonly source: string;
  readonly profile: ConnectionProfile;
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  readonly row?: PartnerSourceRow;
  readonly archived?: boolean;
  readonly revision?: bigint;
}

export function projectPartnerSearch(query: string, owner: string, active: ConnectionProfile, profiles: readonly ConnectionProfile[],
  sources: readonly PartnerSourceView[], selection: MachineSelection, skills: ReadonlyMap<string, readonly string[]>,
  groups: readonly PartnerGroupSummary[], rooms: readonly PartnerNetworkRoom[]): PartnerSearchOption[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const matches = (text: string) => text.toLocaleLowerCase().includes(needle);
  const local = partnerSourceKey(active);
  const allowed = (id: string) => selection === "all" || selection.includes(id);
  const available = new Map([...profiles, active].map(profile => [partnerSourceKey(profile), profile]));
  const options: PartnerSearchOption[] = [];
  for (const source of sources) {
    const profile = available.get(source.key);
    if (!profile || profile.id !== source.profileId || source.status !== "online" || !allowed(profile.id)) continue;
    const here = source.key === local;
    for (const row of source.rows) {
      if (row.lifecycle !== "active" && row.lifecycle !== "paused") continue;
      if (!matches(row.displayName) && !matches(row.description)
        && !(here ? skills.get(row.id)?.some(matches) : matches(source.name))) continue;
      options.push({ kind: "partnerConversation", key: JSON.stringify([owner, source.key, "private", row.id]), owner,
        source: source.key, profile, id: row.id, name: row.displayName, detail: here ? row.description : source.name, row });
    }
  }
  options.sort((a, b) => Number(b.source === local) - Number(a.source === local)
    || (a.source === local && b.source === local ? Number(!!b.row?.pinnedAt) - Number(!!a.row?.pinnedAt)
      || b.row!.activityAt - a.row!.activityAt || a.id.localeCompare(b.id) : 0));
  if (!allowed(active.id)) return options;
  const group = (id: string, name: string, members: readonly string[], revision: bigint | undefined, archived = false) => {
    if (!matches(name) && !members.some(matches)) return;
    options.push({ kind: "partnerConversation", key: JSON.stringify([owner, local, "group", id]), owner, source: local,
      profile: active, id, name, detail: members.join(" · "), revision, archived });
  };
  for (const item of groups) group(item.id, item.name, item.members.map(member => member.name), item.revision?.value);
  for (const room of rooms) {
    if (room.removedFromList || room.availability !== "available" || room.state !== "active" && room.state !== "archived") continue;
    group(networkGroupRoute(room), room.name, room.members.filter(member => member.state === "joined")
      .map(member => partnerNetworkActorName(member, room)), room.revision, room.state === "archived");
  }
  return options;
}

async function skillNames(api: PartnerSkillsApi, row: PartnerSourceRow, signal: AbortSignal) {
  // Search the local roster's skill labels. Do not fetch bodies or contact other computers for them.
  const names: string[] = [];
  let offset = 0;
  for (;;) {
    signal.throwIfAborted();
    const page = await api.list("", offset, signal);
    if (page.owner.partnerId !== row.id || page.owner.revision !== row.revision) return [];
    for (const skill of page.skills) names.push(skill.name, skill.slug);
    if (page.nextOffset === undefined) return names;
    if (page.nextOffset <= offset || page.nextOffset > page.total) return [];
    offset = page.nextOffset;
  }
}

const subscribeNone = () => () => {};
export function useSidebarPartnerSearch(controller: AppController | undefined, query: string, selection: MachineSelection) {
  const foreground = usePartnerDocumentForeground();
  const current = useRef(controller);
  current.current = controller;
  const state = controller?.state;
  const owner = foreground && query && state?.ready ? authenticatedConnectionKey(state) : undefined;
  const profile = owner && state?.activeProfile;
  const local = profile && (selection === "all" || selection.includes(profile.id)) ? owner : undefined;
  const view = useMemo(() => {
    const api = local ? current.current?.partnerGroupApi?.(local) : undefined;
    return api ? new PartnerGroupViewController(api) : undefined;
  }, [local]);
  const catalog = useSyncExternalStore(view?.subscribe ?? subscribeNone, () => view?.state, () => undefined);
  useEffect(() => { view?.setActive(true); return () => view?.setActive(false); }, [view]);
  const network = usePartnerNetworkDirectory(local ? controller?.partnerNetwork : undefined);
  const source = local && profile ? state?.partnerSources?.find(s => s.key === partnerSourceKey(profile) && s.status === "online") : undefined;
  const rows = source?.rows.filter(row => row.initializationState === "ready") ?? [];
  const skillScope = source && rows.length ? JSON.stringify([local, source.key, source.epoch,
    rows.map(row => [row.id, String(row.revision)])]) : undefined;
  const [skills, setSkills] = useState<{ scope: string; names: Map<string, readonly string[]> }>();
  useEffect(() => {
    if (!skillScope || !local || !controller?.partnerSkillsApi) { setSkills(undefined); return; }
    const lifetime = new AbortController();
    const read = async () => {
      const names = new Map<string, readonly string[]>();
      for (const row of rows) {
        if (lifetime.signal.aborted) return;
        try { names.set(row.id, await skillNames(controller.partnerSkillsApi(row.id, local), row, lifetime.signal)); }
        catch { /* An unreadable skill list cannot contribute a match. */ }
      }
      if (!lifetime.signal.aborted) setSkills({ scope: skillScope, names });
    };
    void read();
    return () => lifetime.abort();
  }, [skillScope]);
  if (!owner || !profile || !state) return [];
  return projectPartnerSearch(query, owner, profile, state.profiles ?? [], state.partnerSources ?? [], selection,
    skills && skills.scope === skillScope ? skills.names : new Map(),
    catalog?.status === "ready" ? catalog.catalog?.groups ?? [] : [],
    network.error === undefined ? network.rooms ?? [] : []);
}

export function PartnerSearchResult({ option, controller, t, id, selected, activate, highlight, onWindow, dragStart, dragEnd }: {
  option: PartnerSearchOption; controller: AppController; t: Translator; id?: string; selected: boolean;
  activate(): void; highlight(): void; onWindow(): void; dragStart?(): void; dragEnd?(dropped: boolean): void;
}) {
  const { row, name, detail, archived } = option;
  const windowProfile = !row || row.initializationState === "ready" ? option.profile : undefined;
  const activation = partnerConversationButton(windowProfile, row ? "private" : "group", option.id, name, t("session.openNewWindow"), activate);
  const props = withPartnerSplitDrag(activation.props, row ? partnerSplitDrop(controller, option.source, row) : groupDrop(controller, option.id, option.revision));
  return <div className="conversation-search-result">
    <button {...props} type="button" id={id} role="option" aria-selected={selected}
      className={cx("conversation-search-result__session", selected && "is-keyboard-active")}
      onMouseMove={highlight} onDragStart={event => {
        props.onDragStart?.(event);
        if (!event.defaultPrevented && props.draggable) dragStart?.();
      }} onDragEnd={event => { props.onDragEnd?.(event); dragEnd?.(event.dataTransfer.dropEffect !== "none"); }}
      onClick={event => { props.onClick?.(event); if (event.defaultPrevented) onWindow(); }}
      onAuxClick={event => { props.onAuxClick?.(event); if (event.defaultPrevented) onWindow(); }}>
      {row ? <PartnerAvatarProvider controller={controller} sourceKey={option.source} ownerKey={option.owner}>
        <PartnerAvatar preset={row.avatar} partner={row} />
      </PartnerAvatarProvider> : <Users aria-hidden="true" />}
      <span className="conversation-search-result__copy">
        <span className="conversation-search-result__title">{name}</span>
        {detail && <span className="conversation-search-result__meta">{detail}</span>}
      </span>
      <span className="conversation-search-result__kind">{archived ? t("nav.archived") : row ? t("nav.partners") : t("contacts.groups")}</span>
    </button>
  </div>;
}
