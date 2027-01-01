import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { partnerAutonomyMessages, partnerGroupMessages, partnerNetworkActorName, partnerNetworkIndicator, partnerNetworkMessages, type PartnerNetworkIndicator, type PartnerNetworkRoom, partnerTaskGroups, readPartnerTaskRows, samePartnerGlanceTask, type PartnerGlanceRow,
  type PartnerTaskGroup, type Snapshot } from "@joko/contracts";
import type { MobilePlainStorageDriver } from "./connection-storage";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { MobilePartnerChannelDetail } from "./MobilePartnerChannelDetail";
import { MobilePartnerAvatar, MobilePartnerAvatarProvider } from "./MobilePartnerAvatar";
import { MobilePartnerGroupAvatar } from "./MobilePartnerGroupAvatar";
import { MobilePartnerDirectoryRow } from "./MobilePartnerDirectoryScreen";
import { MobileActionSheet } from "./MobileActionSheet";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import type { MobilePartnerDirectoryProfile } from "./mobile-partner-directory";
import type { MobilePartnerRoster, MobilePartnerRosterShard, MobilePartnerTaskOwner } from "./mobile-partner-roster";
import { mobilePartnerTasks, type MobileHomeContentFilters } from "./home-navigation";
import type { MobilePartnerGroupRoster, MobilePartnerGroupDisplay } from "./mobile-partner-group-roster";
import { mobileRadius } from "./mobile-surface-style";
import { roomPositionOwner } from "./mobile-network-reading";
import { federatedPartnerNetworkPinId, localPartnerGroupPinId, setMobileGroupPinned, useMobileGroupPins, useMobilePinActions } from "./mobile-partner-group-pins";
import { groupCountLabel, MobileGroupCount, ordinaryGroupCount } from "./MobileGroupCount";

export type MobileHomePartnerEntry = { readonly kind: "create" } | { readonly kind: "create-group" }
  | { readonly kind: "partner"; readonly sourceKey: string; readonly id: string }
  | { readonly kind: "partner-task"; readonly sourceKey: string; readonly id: string; readonly revision: bigint; readonly task: PartnerGlanceRow }
  | { readonly kind: "assistant-task"; readonly sourceKey: string; readonly group: PartnerTaskGroup; readonly task: PartnerGlanceRow }
  | { readonly kind: "group" | "network"; readonly sourceKey: string; readonly id: string };
interface TaskMember {
  readonly partner: MobilePartnerTaskOwner;
  readonly partnerId: string;
  readonly revision: bigint;
  readonly group?: PartnerTaskGroup;
}
interface HomeEntry {
  readonly key: string; readonly source: MobilePartnerRosterShard; readonly id: string;
  readonly kind: "partner" | "group" | "network"; readonly name: string; readonly at: number;
  readonly privateUnread?: boolean; readonly preview: string; readonly online: boolean;
  readonly indicator?: PartnerNetworkIndicator;
  readonly partner?: MobilePartnerDirectoryProfile; readonly group?: MobilePartnerGroupDisplay;
  readonly groupAvatarSha256?: string;
  readonly room?: PartnerNetworkRoom;
  readonly pinId?: string;
  readonly pinnedAt?: number;
}
const PREFERENCE_KEY = "joko.mobile.home-partners.v1";
const NO_VISIBLE_TASKS: readonly PartnerGlanceRow[] = [];

/** All saved sources share the home section; cached rows never grant an action. */
export function MobileHomePartners({ roster, groups, storage, active, visible, query, colors, locale, canCreate, onOpen,
  snapshot, display, onVisibleTasks, onOpenTask }: {
  readonly roster: MobilePartnerRoster; readonly groups: MobilePartnerGroupRoster;
  readonly storage: Pick<MobilePlainStorageDriver, "getItem" | "setItem">;
  readonly active: boolean; readonly visible: boolean; readonly query: string;
  readonly colors: MobilePartnersColors; readonly locale: MobileSupportedLocale; readonly canCreate: boolean;
  readonly onOpen: (entry: MobileHomePartnerEntry) => void;
  readonly snapshot?: Snapshot;
  readonly display?: MobileHomeContentFilters;
  readonly onVisibleTasks?: (tasks: readonly PartnerGlanceRow[]) => void;
  readonly onOpenTask?: (sessionId: string) => void;
}) {
  const shards = useSyncExternalStore(roster.subscribe, () => roster.snapshot);
  const groupShards = useSyncExternalStore(groups.subscribe, () => groups.snapshot);
  const [collapsed, setCollapsed] = useState(false), [showAll, setShowAll] = useState(false);
  const [preferenceError, setPreferenceError] = useState(false);
  const [pinError, setPinError] = useState(false);
  const sourcePins = useMobileGroupPins(storage, groupShards.map(shard => shard.source.key));
  const pinActions = useMobilePinActions(active && visible, locale);
  const [creating, setCreating] = useState(false);
  const [expandedPartner, setExpandedPartner] = useState<string>(), [showAllTasks, setShowAllTasks] = useState(false);
  const [taskPage, setTaskPage] = useState<{ owner: string; key: string; rows: readonly PartnerGlanceRow[] }>();
  const [taskFailed, setTaskFailed] = useState(false), [taskRetry, setTaskRetry] = useState(0);
  const taskOpen = useRef<AbortController | undefined>(undefined);
  const changed = useRef(false), writes = useRef(Promise.resolve());
  useEffect(() => {
    let current = true;
    void storage.getItem(PREFERENCE_KEY).then(value => {
      if (current && !changed.current) setCollapsed(value === "collapsed");
    }).catch(() => { if (current) setPreferenceError(true); });
    return () => { current = false; };
  }, [storage]);
  useEffect(() => {
    roster.setActive(active && visible); groups.setActive(active && visible);
    return () => { roster.setActive(false); groups.setActive(false); };
  }, [roster, groups, active, visible]);
  const search = query.trim().normalize("NFKC").toLocaleLowerCase(locale);
  const entries = useMemo(() => {
    const result: HomeEntry[] = [];
    for (const source of shards) {
      const transport = roster.transport(source.source.key);
      if (transport && source.catalog) for (const partner of source.catalog.partners) {
        if (partner.lifecycle === "archived") continue;
        result.push({ key: JSON.stringify([source.source.key, "partner", partner.partnerId]), source,
          id: partner.partnerId, kind: "partner", name: partner.displayName,
          at: partner.activity.latestReplyAt ?? partner.updatedAt, privateUnread: partner.activity.unreadReplyCount > 0,
          pinnedAt: partner.pinnedAt, preview: partner.activity.latestReplyPreview ?? "", online: true, partner });
      } else for (const row of source.display) {
        if (row.lifecycle === "archived") continue;
        result.push({ key: JSON.stringify([source.source.key, "partner", row.partnerId]), source,
          id: row.partnerId, kind: "partner", name: row.displayName, at: row.updatedAt, privateUnread: row.unread > 0,
          pinnedAt: row.pinnedAt, preview: row.preview, online: false });
      }
      const groupShard = groupShards.find(shard => shard.source.key === source.source.key);
      const pins = sourcePins?.get(source.source.key);
      const pin = (id: string) => pins ? { pinId: id, pinnedAt: pins.get(id) } : {};
      for (const group of groupShard?.display ?? []) {
        const online = !!groups.transport(source.source.key);
        const current = online ? groupShard?.catalog?.groups.find(item => item.id === group.groupId && !item.deleting) : undefined;
        if (online && !current) continue;
        result.push({ key: JSON.stringify([source.source.key, "group", group.groupId]), source,
          id: group.groupId, kind: "group", name: group.name, at: group.updatedAt,
          ...pin(localPartnerGroupPinId(group.groupId)), indicator: ordinaryGroupCount(group.unreadCount),
          preview: group.preview, online, group, groupAvatarSha256: current?.avatarSha256 });
      }
      if (groups.transport(source.source.key)?.networkGroups) for (const room of groupShard?.networkRooms ?? []) {
        const id = roomPositionOwner(source.source.key, room);
        result.push({ key: id, id, kind: "network", source, name: room.name, at: Number(room.updatedAtMs),
          preview: room.members.filter(actor => actor.state === "joined").map(actor => partnerNetworkActorName(actor, room)).join(" · "),
          ...pin(federatedPartnerNetworkPinId(room)), indicator: partnerNetworkIndicator(room), online: true, room });
      }
    }
    return result.filter(entry => !search || entry.name.normalize("NFKC").toLocaleLowerCase(locale).includes(search))
      .sort((left, right) => (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0) || right.at - left.at || left.key.localeCompare(right.key));
  }, [shards, groupShards, roster, groups, locale, search, sourcePins]);
  const duplicateNames = new Set(entries.filter((entry, index) => entries.some((other, at) => at !== index && other.name === entry.name)).map(entry => entry.name));
  const folded = collapsed && !search;
  const shown = search || showAll ? entries : entries.slice(0, 3);
  const summary = folded ? entries : entries.slice(shown.length);
  const ordinary = summary.reduce((sum, entry) => sum + (entry.indicator?.kind === "ordinary" ? entry.indicator.count : 0n), 0n);
  const mentioned = summary.some(entry => entry.indicator?.kind === "mention");
  const countLabel = ordinary ? partnerNetworkMessages(locale).ordinaryGroupUnread.replace("{count}", String(ordinary)) : undefined;
  const count = ordinary > 0n && <Text style={{ color: colors.muted, fontWeight: "600" }}>{ordinary > 99n ? "99+" : String(ordinary)}</Text>;
  const canCreateGroup = groupShards.some(shard => !!groups.transport(shard.source.key));
  const showCreate = (canCreate || canCreateGroup) && !search;
  const failed = preferenceError || shards.some(shard => shard.status === "error" || shard.status === "offline")
    || groupShards.some(shard => shard.status === "error" || shard.status === "offline" || shard.networkFailed);
  const refreshing = shards.some(shard => shard.refreshing) || groupShards.some(shard => shard.refreshing);
  const live = useRef(active); live.current = active;
  useEffect(() => () => { live.current = false; }, []);
  const liveGroup = (kind: "network" | "group", sourceKey: string, id: string) => {
    const current = groups.snapshot.find(shard => shard.source.key === sourceKey), transport = groups.transport(sourceKey);
    return kind === "network" ? !!transport?.networkGroups
      && current?.networkRooms?.filter(room => roomPositionOwner(sourceKey, room) === id).length === 1
      : !!transport && current?.catalog?.groups.filter(group => group.id === id && !group.deleting).length === 1;
  };
  const open = (entry: MobileHomePartnerEntry) => {
    if (!live.current || !visible) return;
    if ((entry.kind === "network" || entry.kind === "group") && !liveGroup(entry.kind, entry.sourceKey, entry.id)) return;
    onOpen(entry);
  };
  const pinProps = (entry: HomeEntry) => {
    const { kind, id, pinId, pinnedAt } = entry, key = entry.source.source.key;
    if (!entry.online) return;
    if (kind === "partner") {
      const pin = entry.partner && roster.pinAction(key, entry.partner);
      if (pin) return pinActions.props(!!pinnedAt, () => {
        if (!live.current) return;
        setPinError(false);
        void pin().catch(() => { if (live.current) setPinError(true); });
      });
      return;
    }
    if (!pinId) return;
    const current = () => live.current && liveGroup(kind, key, id);
    return pinActions.props(!!pinnedAt, () => {
      if (!current()) return;
      setPinError(false);
      void setMobileGroupPinned(storage, key, pinId, !pinnedAt, current)
        .catch(() => { if (current()) setPinError(true); });
    });
  };
  const entryLabel = (entry: HomeEntry) => [entry.name,
    ...(duplicateNames.has(entry.name) ? [entry.source.source.profile.displayName] : []),
    ...(entry.pinnedAt ? [mobileMessage(locale, "common.pinned")] : [])].join(" · ");
  const disabled = (entry: HomeEntry) => !active || (entry.kind !== "partner" ? !entry.online
    : !entry.online && !entry.source.display.some(row => row.partnerId === entry.id && row.conversation));
  const groupButtonId = (entry: HomeEntry) => entry.kind === "group"
    ? `home.partners.group.${entry.source.source.profile.profileId}.${entry.id}` : undefined;
  useEffect(() => { if (!active || !visible) setCreating(false); }, [active, visible]);
  const saveCollapsed = (value: boolean) => {
    writes.current = writes.current.catch(() => undefined).then(() => storage.setItem(PREFERENCE_KEY, value ? "collapsed" : "expanded"))
      .then(() => { if (live.current) setPreferenceError(false); }).catch(() => { if (live.current) setPreferenceError(true); });
  };
  const toggle = () => {
    const next = !collapsed; changed.current = true; setCollapsed(next); setShowAll(false); setPreferenceError(false);
    saveCollapsed(next);
  };
  const expandedEntry = active && visible && !folded && !search && onOpenTask
    ? shown.find(entry => entry.key === expandedPartner) : undefined;
  const rooms = useMemo(() => !active || !visible || folded || search || !onOpenTask ? [] : shards.flatMap(shard => {
    const catalog = shard.catalog;
    if (!catalog || shard.status !== "online" || !roster.transport(shard.source.key)?.tasks) return [];
    return partnerTaskGroups(catalog.taskGroups).flatMap(room => {
      const members = room.members.flatMap<TaskMember>(group => {
        if (group.assistant) return [{ partner: group, partnerId: "", revision: group.accessRevision, group }];
        const partner = catalog.partners.find(row => row.partnerId === group.partnerId && row.lifecycle === "active"
          && row.initializationState === "ready");
        return partner ? [{ partner, partnerId: partner.partnerId, revision: partner.revision, group }] : [];
      });
      return members.length ? [{ key: JSON.stringify([shard.source.key, "room", room.key]), name: room.name,
        source: shard.source, members }] : [];
    });
  }), [active, visible, folded, search, !!onOpenTask, shards, roster]);
  const room = rooms.find(item => item.key === expandedPartner);
  const expandedSource = expandedEntry?.source.source ?? room?.source;
  const members: readonly TaskMember[] = room?.members ?? (expandedEntry?.partner ? [{ partner: expandedEntry.partner,
    partnerId: expandedEntry.partner.partnerId, revision: expandedEntry.partner.revision }] : []);
  const taskKey = members.length ? JSON.stringify([expandedPartner, members.map(({ partnerId, revision, group }) =>
    [partnerId, String(revision), group?.actorId, group?.accessRevision.toString()])]) : undefined;
  const transport = expandedSource ? roster.transport(expandedSource.key) : undefined;
  const tasks = transport?.tasks, taskOwner = transport?.ownerKey;
  const [channel, setChannel] = useState<string>();
  const partner = expandedEntry?.partner;
  const channelApi = useMemo(() => partner && tasks ? tasks.channel(partner) : undefined, [partner, tasks, taskOwner]);
  useLayoutEffect(() => { setChannel(undefined); }, [taskKey, taskOwner]);
  useEffect(() => { setShowAllTasks(false); }, [expandedPartner]);
  useEffect(() => {
    setTaskFailed(false);
    if (!taskKey || !tasks || !taskOwner) { setTaskPage(undefined); return; }
    const request = new AbortController();
    let reading = false;
    const pull = async () => {
      if (reading || request.signal.aborted) return;
      reading = true;
      try {
        const rows = await readPartnerTaskRows(members, request.signal, member => tasks.list(member.partner, request.signal));
        if (!request.signal.aborted) { setTaskPage({ owner: taskOwner, key: taskKey, rows }); setTaskFailed(false); }
      } catch {
        if (!request.signal.aborted) { setTaskPage(undefined); setTaskFailed(true); }
      } finally { reading = false; }
    };
    void pull();
    const timer = setInterval(pull, 30_000);
    return () => { clearInterval(timer); request.abort(); taskOpen.current?.abort(); };
  }, [taskKey, tasks, taskOwner, taskRetry]);
  const ownerSnapshot = expandedSource?.current ? snapshot : transport?.observation()?.snapshot;
  const [wake, setWake] = useState(0);
  const observed = useMemo(() => {
    if (!taskKey || !taskPage || taskPage.owner !== taskOwner || taskPage.key !== taskKey) return;
    return mobilePartnerTasks(taskPage.rows, ownerSnapshot, Date.now(), display, expandedSource?.key);
  }, [taskKey, ownerSnapshot, taskOwner, taskPage, wake, display, expandedSource?.key]);
  const nextWake = observed?.nextWake;
  useEffect(() => {
    if (nextWake === undefined || !Number.isFinite(nextWake)) return;
    const timer = setTimeout(() => setWake(value => value + 1), Math.max(1, Math.min(nextWake - Date.now(), 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [nextWake, wake]);
  const reachable = observed?.sidebar ?? NO_VISIBLE_TASKS;
  const displayed = useMemo(() => showAllTasks ? reachable : reachable.slice(0, 5), [reachable, showAllTasks]);
  const currentTasks = useMemo(() => expandedSource?.current ? displayed.filter(row => !row.channel) : NO_VISIBLE_TASKS, [expandedSource?.current, displayed]);
  const visibleTasks = useRef(currentTasks);
  useLayoutEffect(() => { visibleTasks.current = currentTasks; onVisibleTasks?.(currentTasks); }, [currentTasks, onVisibleTasks]);
  useLayoutEffect(() => () => { onVisibleTasks?.(NO_VISIBLE_TASKS); }, [onVisibleTasks]);
  const openTask = async (row: PartnerGlanceRow) => {
    const expanded = members.find(item => item.group?.assistant ? row.group?.assistant : item.partnerId === row.creatorPartnerId)?.partner;
    if (!tasks || !expanded || !expandedSource || !onOpenTask || !transport?.isCurrent()) return;
    if (row.channel) {
      taskOpen.current?.abort();
      const key = row.channel.bindingKey;
      setChannel(current => current === key ? undefined : key);
      return;
    }
    setChannel(undefined);
    if (!expandedSource.current) {
      if ("actorId" in expanded) open({ kind: "assistant-task", sourceKey: expandedSource.key, group: expanded, task: row });
      else open({ kind: "partner-task", sourceKey: expandedSource.key, id: expanded.partnerId, revision: expanded.revision, task: row });
      return;
    }
    const request = new AbortController(); taskOpen.current?.abort(); taskOpen.current = request;
    try {
      const sessionId = await tasks.confirm(expanded, row, request.signal);
      if (!request.signal.aborted && live.current && transport.isCurrent() && sessionId === row.sessionId
        && visibleTasks.current.some(current => samePartnerGlanceTask(current, row))) onOpenTask(sessionId);
    } catch { if (!request.signal.aborted && live.current) { setTaskPage(undefined); setTaskFailed(true); } }
  };
  const taskMessages = partnerAutonomyMessages(locale);
  const taskList = <View style={styles.tasks}>
    {displayed.map(row => <View key={row.sessionId}>
      <Pressable accessibilityRole="button" style={styles.task} accessibilityLabel={row.channel && `${row.title} · ${row.channel.displayName}`}
        accessibilityState={row.channel && { expanded: channel === row.channel.bindingKey }}
        onPress={() => { void openTask(row); }}><Text numberOfLines={1} style={{ color: colors.ink }}>{row.title}</Text>
        {row.channel && <Text numberOfLines={1} style={{ color: colors.muted }}>{row.channel.displayName}</Text>}
      </Pressable>
      {row.channel && channel === row.channel.bindingKey && channelApi && partner && <MobilePartnerChannelDetail api={channelApi}
        partnerId={partner.partnerId} revision={partner.revision} row={row} locale={locale} colors={colors}
        onChanged={() => { setChannel(undefined); setTaskRetry(value => value + 1); }} />}
    </View>)}
    {taskFailed ? <Pressable accessibilityRole="button" style={styles.task} onPress={() => setTaskRetry(value => value + 1)}>
      <Text style={{ color: colors.negative }}>{taskMessages.failed} {taskMessages.refresh}</Text></Pressable>
      : taskPage?.key !== taskKey ? <ActivityIndicator color={colors.muted} /> : displayed.length === 0
        ? <Text style={{ color: colors.muted }}>{mobileMessage(locale, "home.empty.default")}</Text> : null}
    {reachable.length > 5 && <Pressable accessibilityRole="button" accessibilityState={{ expanded: showAllTasks }}
      style={styles.task} onPress={() => setShowAllTasks(value => !value)}>
      <Text style={{ color: colors.muted }}>{showAllTasks ? taskMessages.less : taskMessages.more}</Text></Pressable>}
  </View>;
  const avatar = (entry: HomeEntry, size: number) => {
    const sourceKey = entry.source.source.key;
    const partnerTransport = roster.transport(sourceKey)?.avatar;
    if (entry.room) {
      const room = entry.room, network = groups.transport(sourceKey)?.networkGroups;
      const fallback = <MobilePartnerAvatar preset={undefined} closeUp fallbackName={room.name} colors={colors} size={size} />;
      return network && room.avatarSha256 ? <MobilePartnerGroupAvatar owner={network} groupKey={entry.key} size={size}
        digest={room.avatarSha256} fallback={fallback} read={signal => network.readAvatar(room, signal)} /> : fallback;
    }
    if (!entry.group) return <MobilePartnerAvatarProvider transport={partnerTransport}>
      <MobilePartnerAvatar closeUp partner={entry.partner}
        preset={entry.partner?.avatar ?? entry.source.display.find(row => row.partnerId === entry.id)?.avatar} fallbackName={entry.name} colors={colors} size={size} />
    </MobilePartnerAvatarProvider>;
    const fallback = <MobilePartnerAvatarProvider transport={partnerTransport}>
      <View style={[styles.groupAvatars, { width: size, height: size }]}>{entry.group.members.slice(0, 4).map(member => {
        const partner = entry.source.catalog?.partners.find(item => item.partnerId === member.partnerId);
        const cached = entry.source.display.find(item => item.partnerId === member.partnerId);
        return <MobilePartnerAvatar closeUp key={member.partnerId} partner={partner} preset={partner?.avatar ?? cached?.avatar} fallbackName={member.name} colors={colors} size={size / 2} />;
      })}</View>
    </MobilePartnerAvatarProvider>;
    const groupTransport = active && visible ? groups.transport(sourceKey) : undefined;
    const readAvatar = groupTransport?.readAvatar;
    const digest = entry.groupAvatarSha256;
    return readAvatar && digest ? <MobilePartnerGroupAvatar owner={groupTransport} groupKey={entry.key} size={size}
      digest={digest} fallback={fallback} read={signal => readAvatar(entry.id, digest, signal)} /> : fallback;
  };
  if (!visible || !entries.length && !rooms.length && (!showCreate || shards.some(shard => !shard.settled && shard.status === "loading")) && !failed) return null;
  return <View testID="home.partners" style={{ backgroundColor: colors.surface, borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth }}>
    <View style={styles.header}>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, folded ? "home.partners.expand" : "home.partners.collapse")}
        accessibilityHint={folded && mentioned ? partnerNetworkMessages(locale).mentionedYou : undefined}
        accessibilityState={{ expanded: !folded, disabled: !!search }} disabled={!!search} onPress={toggle} style={styles.heading}>
        <Text style={{ color: colors.muted }}>{folded ? "▸" : "▾"}</Text><Text style={[styles.title, styles.grow, { color: colors.ink }]} numberOfLines={1}>{mobileMessage(locale, "partnerDirectory.title")}</Text>
        {folded && mentioned && <View testID="home.partners.mentioned" style={[styles.unread, { backgroundColor: colors.accent }]} />}
        {!folded && entries.length > 0 && <Text style={{ color: colors.muted }}>{entries.length}</Text>}
      </Pressable>
      {folded && countLabel && <Pressable accessibilityRole="button" testID="home.partners.groupTotal"
        accessibilityLabel={countLabel} style={styles.action} onPress={() => { toggle(); setShowAll(true); }}>{count}</Pressable>}
      {failed && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "common.retry")} disabled={!active || refreshing}
        onPress={() => { roster.refresh(); groups.refresh(); if (preferenceError) saveCollapsed(collapsed); }} style={styles.action}>{refreshing ? <ActivityIndicator color={colors.muted} /> : <Text style={{ color: colors.ink }}>↻</Text>}</Pressable>}
      {!folded && showCreate && entries.length > 0 && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.partners.create")}
        disabled={!active} onPress={() => setCreating(true)} style={styles.action}><Text style={{ color: colors.ink }}>＋</Text></Pressable>}
    </View>
    {folded ? <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip} testID="home.partners.strip">
      {entries.map(entry => <Pressable key={entry.key} {...pinProps(entry)} accessibilityRole="button" accessibilityLabel={entryLabel(entry)}
        testID={groupButtonId(entry)} accessibilityHint={groupCountLabel(entry.indicator, locale)}
        disabled={disabled(entry)} onPress={() => open({ kind: entry.kind, sourceKey: entry.source.source.key, id: entry.id })} style={styles.cell}>
        <View style={!entry.online && styles.offline}>{avatar(entry, 56)}{(entry.privateUnread || entry.indicator?.kind === "mention") && <View testID={entry.indicator?.kind === "mention" ? "home.partners.groupMention" : undefined} style={[styles.unread, styles.stripUnread, { backgroundColor: colors.accent }]} />}</View>
        <Text style={[styles.cellName, { color: colors.ink, fontWeight: entry.pinnedAt ? "600" : "400" }]} numberOfLines={1}>{entry.name}</Text>
      </Pressable>)}
      {showCreate && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.partners.create")} disabled={!active}
        onPress={() => setCreating(true)} style={styles.cell}><Text style={[styles.addAvatar, { color: colors.ink, borderColor: colors.border }]}>＋</Text></Pressable>}
    </ScrollView> : <>
      {shown.map((entry, index) => entry.partner ? <MobilePartnerAvatarProvider key={entry.key} transport={roster.transport(entry.source.source.key)?.avatar}>
        <View style={styles.rowTitle}>
          <View style={styles.grow}><MobilePartnerDirectoryRow pinProps={pinProps(entry)} partner={entry.partner} colors={colors} locale={locale} opening={false} online={active && entry.online}
            recoverable={active && entry.online && entry.partner.initializationState !== "ready"} observation={roster.transport(entry.source.source.key)?.observation()}
            deviceName={duplicateNames.has(entry.name) ? entry.source.source.profile.displayName : undefined}
            last={index === shown.length - 1} onOpen={() => open({ kind: "partner", sourceKey: entry.source.source.key, id: entry.id })} /></View>
          {active && !search && onOpenTask && entry.partner.lifecycle === "active"
            && entry.partner.initializationState === "ready" && roster.transport(entry.source.source.key)?.tasks && <Pressable accessibilityRole="button"
              accessibilityLabel={[entry.name, ...(!entry.source.source.current ? [entry.source.source.profile.displayName] : []),
                mobileMessage(locale, "common.tasks")].join(" · ")} accessibilityState={{ expanded: expandedPartner === entry.key }}
              style={styles.action} onPress={() => setExpandedPartner(expandedPartner === entry.key ? undefined : entry.key)}>
              <Text style={{ color: colors.muted }}>{expandedPartner === entry.key ? "▾" : "▸"}</Text>
            </Pressable>}
        </View>
        {expandedEntry?.key === entry.key && tasks && taskList}
      </MobilePartnerAvatarProvider> : <Pressable key={entry.key} {...pinProps(entry)} accessibilityRole="button" accessibilityLabel={entryLabel(entry)}
        testID={groupButtonId(entry)} accessibilityHint={groupCountLabel(entry.indicator, locale)}
        disabled={disabled(entry)} accessibilityState={{ disabled: disabled(entry) }}
        onPress={() => open({ kind: entry.kind, sourceKey: entry.source.source.key, id: entry.id })} style={styles.row}>
        <View style={!entry.online && styles.offline}>{avatar(entry, 44)}</View>
        <View style={[styles.rowBody, index < shown.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }]}>
          <View style={styles.rowTitle}><Text style={[styles.title, styles.grow, { color: colors.ink }]} numberOfLines={1}>{entry.name}</Text>
            {!!entry.pinnedAt && <Text style={{ color: colors.muted }}>{mobileMessage(locale, "common.pinned")}</Text>}
            {duplicateNames.has(entry.name) && <Text numberOfLines={1} style={[styles.device, { color: colors.muted }]}>· {entry.source.source.profile.displayName}</Text>}
            <Text style={[styles.time, { color: colors.muted }]}>{formatTime(entry.at, locale)}</Text></View>
          <View style={styles.rowTitle}><Text style={[styles.preview, styles.grow, { color: colors.muted }]} numberOfLines={1}>
            {!entry.online ? `${mobileMessage(locale, "common.offline")} · ` : ""}{entry.preview || entry.group?.members.map(member => member.name).join(" · ") || mobileMessage(locale, "partnerDirectory.startChat")}
          </Text><MobileGroupCount indicator={entry.indicator} colors={colors} locale={locale} />
          {entry.privateUnread && <View accessibilityLabel={partnerGroupMessages(locale).unread} style={[styles.unread, { backgroundColor: colors.accent }]} />}</View>
        </View>
      </Pressable>)}
      {rooms.map(item => <View key={item.key}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: item.key === expandedPartner }}
          accessibilityLabel={[item.name, ...(!item.source.current ? [item.source.profile.displayName] : []), mobileMessage(locale, "common.tasks")].join(" · ")}
          style={styles.row} onPress={() => setExpandedPartner(item.key === expandedPartner ? undefined : item.key)}>
          <Text style={[styles.title, styles.grow, { color: colors.ink }]} numberOfLines={2}>
            {[item.name, ...(!item.source.current ? [item.source.profile.displayName] : []), mobileMessage(locale, "common.tasks")].join(" · ")}
          </Text>
          <Text accessibilityElementsHidden importantForAccessibility="no" style={{ color: colors.muted }}>{room === item ? "▾" : "▸"}</Text>
        </Pressable>
        {room === item && tasks && taskList}
      </View>)}
      {!search && entries.length > 3 && <Pressable testID={showAll ? "home.partners.showLess" : "home.partners.showAll"}
        accessibilityRole="button" accessibilityState={{ expanded: showAll }}
        accessibilityLabel={mobileMessage(locale, showAll ? "home.partners.showLess" : "home.partners.showAll")} accessibilityHint={[mentioned && partnerNetworkMessages(locale).mentionedYou, countLabel].filter(Boolean).join(" · ")} onPress={() => setShowAll(value => !value)} style={[styles.more, styles.rowTitle]}>
        <Text style={{ color: colors.muted }}>{mobileMessage(locale, showAll ? "home.partners.showLess" : "home.partners.showAll")}</Text>
        {mentioned && <View testID="home.partners.mentioned" style={[styles.unread, { backgroundColor: colors.accent }]} />}{count}
      </Pressable>}
      {!entries.length && showCreate && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.partners.create")}
        disabled={!active} onPress={() => setCreating(true)} style={styles.more}><Text style={{ color: colors.ink }}>＋ {mobileMessage(locale, "home.partners.create")}</Text></Pressable>}
    </>}
    {pinError && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{mobileMessage(locale, "partnerDirectory.unavailable")}</Text>}
    <MobileActionSheet {...pinActions.sheet} colors={colors} locale={locale} />
    <MobileActionSheet visible={creating && active} colors={colors} locale={locale} onClose={() => setCreating(false)}
      items={[{ id: "create", label: mobileMessage(locale, "partnerCreation.create"), disabled: !canCreate },
        { id: "create-group", label: partnerGroupMessages(locale).create, disabled: !canCreateGroup }]}
      onAction={kind => { if (kind === "create" && canCreate || kind === "create-group" && canCreateGroup) open({ kind }); }} />
  </View>;
}
function formatTime(value: number, locale: MobileSupportedLocale) {
  if (!Number.isSafeInteger(value) || value <= 0) return "";
  const date = new Date(value); if (Number.isNaN(date.valueOf())) return "";
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) : date.toLocaleDateString(locale, { month: "short", day: "numeric" });
}
const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", minHeight: 48, paddingHorizontal: 16 },
  heading: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }, title: { fontSize: 18, lineHeight: 28, fontWeight: "500", flexShrink: 1 },
  action: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  task: { minHeight: 44, justifyContent: "center" }, tasks: { paddingLeft: 72, paddingRight: 16, paddingBottom: 8 },
  strip: { paddingHorizontal: 16, paddingBottom: 12, gap: 8 }, cell: { width: 64, alignItems: "center", gap: 4 }, cellName: { fontSize: 12, lineHeight: 18 },
  addAvatar: { width: 56, height: 56, borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth, textAlign: "center", fontSize: 28, lineHeight: 54 },
  groupAvatars: { flexDirection: "row", flexWrap: "wrap", overflow: "hidden", borderRadius: mobileRadius.panel },
  row: { height: 78, paddingLeft: 16, gap: 12, flexDirection: "row", alignItems: "center" }, rowBody: { flex: 1, minWidth: 0, alignSelf: "stretch", justifyContent: "center", paddingRight: 16 },
  rowTitle: { flexDirection: "row", alignItems: "center", gap: 4 }, grow: { flex: 1, minWidth: 0 }, device: { maxWidth: "35%", fontSize: 13, lineHeight: 28 },
  preview: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 26 }, time: { fontSize: 13, lineHeight: 22 }, unread: { width: 10, height: 10, borderRadius: mobileRadius.pip },
  stripUnread: { position: "absolute", right: 0, top: 0 }, more: { minHeight: 48, alignItems: "center", justifyContent: "center" }, offline: { opacity: 0.5 }
});
