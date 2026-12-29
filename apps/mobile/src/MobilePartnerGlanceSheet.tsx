import { MobilePartnerGlancePreferences, type MobileGlanceSection } from "./mobile-partner-glance-preferences";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { AppState } from "./mobile-app-state";
import { SafeAreaView } from "react-native-safe-area-context";
import { confirmPartnerGlanceFile, partnerGlanceFiles, partnerGlanceTaskGroups,
  partnerMemoryMessages, partnerWorkspaceChannelLabel, partnerWorkspaceMessages, type PartnerMemoryEditor,
  confirmPartnerGlanceTask, isValidCodeHostPullRequestReference, partnerAutonomyMessages, partnerGlanceSections, readPartnerGlance,
  partnerGlanceWorkspace, setPartnerGlanceRoutineEnabled, type GetPartnerGlanceResponse, type PartnerAutonomyApi, type PartnerGlanceOwner, type PartnerGlanceRoutine,
  type PartnerGlanceRow, type PartnerGlanceSection, type PartnerTaskOutput, type Snapshot } from "@joko/contracts";
import { mobilePartnerTasks } from "./home-navigation";
import { mobileMessage } from "./mobile-messages";
import { partnerHomeMessages, type PartnerHomeApi, type ListPartnerHomeTargetsResponse } from "@joko/contracts";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileRadius } from "./mobile-surface-style";
import { MobilePartnerChannelDetail } from "./MobilePartnerChannelDetail";

interface GlanceSheetProps {
  readonly preferences: MobilePartnerGlancePreferences;
  readonly preferenceOwner?: string;
  readonly api: PartnerAutonomyApi; readonly partnerId: string; readonly name: string; readonly visible: boolean; readonly snapshot?: Snapshot;
  readonly homeApi?: PartnerHomeApi;
  readonly workspaceOwner?: PartnerGlanceOwner;
  readonly memoryFactory?: () => PartnerMemoryEditor | undefined;
  readonly onManageMemory?: () => void;
  readonly colors: MobilePartnersColors; readonly locale: MobileSupportedLocale; readonly onClose: () => void;
  readonly onOpenTask: (sessionId: string) => void; readonly onHomeSettings: () => void;
}

export function MobilePartnerGlanceSheet(props: GlanceSheetProps) {
  return <GlancePage key={JSON.stringify([props.api.ownerKey, props.preferenceOwner, props.partnerId])} {...props} />;
}

function GlancePage({ api, homeApi, partnerId, name, visible, snapshot, workspaceOwner, memoryFactory, onManageMemory, colors, locale,
  onClose, onOpenTask, onHomeSettings, preferences, preferenceOwner }: GlanceSheetProps) {
  const [temporaryPreferences] = useState(() => new MobilePartnerGlancePreferences());
  const m = partnerAutonomyMessages(locale), alive = useRef(true), flights = useRef(new Set<AbortController>());
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [page, setPage] = useState<{ api: PartnerAutonomyApi; partnerId: string; value: GetPartnerGlanceResponse }>();
  const [failed, setFailed] = useState(false), [linkFailed, setLinkFailed] = useState(false);
  const [expanded, setExpanded] = useState<Partial<Record<PartnerGlanceSection | "active", boolean>>>({});
  const [channel, setChannel] = useState<string>();
  const [channelsOnly, setChannelsOnly] = useState(false);
  const [taskNow, setTaskNow] = useState(Date.now);
  const [all, setAll] = useState(false), [outputs, setOutputs] = useState<readonly PartnerTaskOutput[]>([]);
  const [outputFailed, setOutputFailed] = useState(false), [refresh, setRefresh] = useState(0);
  const [home, setHome] = useState<ListPartnerHomeTargetsResponse>(), [homeFailed, setHomeFailed] = useState(false);
  const [routineBusy, setRoutineBusy] = useState(false), [routineFailed, setRoutineFailed] = useState(false);
  const routineMutation = useRef<AbortController | undefined>(undefined);
  const taskFlight = useRef<AbortController | undefined>(undefined);
  const pending = useRef<(() => void) | undefined>(undefined), current = useRef({ visible, api, onOpenTask, onHomeSettings, onManageMemory });
  current.current = { visible, api, onOpenTask, onHomeSettings, onManageMemory };
  const deliver = () => { const action = pending.current; pending.current = undefined; if (action && alive.current && !current.current.visible
    && current.current.api === api && AppState.currentState === "active") action(); };
  const close = () => { taskFlight.current?.abort(); routineMutation.current?.abort(); onClose(); };
  const afterClose = (action: () => void) => { pending.current = action; close(); };
  useEffect(() => {
    alive.current = true;
    const suspend = () => { pending.current = undefined; for (const request of flights.current) request.abort(); };
    const subscription = AppState.addEventListener("change", value => {
      setForeground(value === "active");
      if (value !== "active") suspend();
    });
    return () => { alive.current = false; suspend(); subscription.remove(); };
  }, [api]);
  useEffect(() => { if (!visible && Platform.OS === "android" && pending.current) { const frame = requestAnimationFrame(deliver); return () => cancelAnimationFrame(frame); } }, [visible]);
  useEffect(() => {
    if (!visible || !foreground) return;
    let active = true; const abort = new AbortController(); flights.current.add(abort);
    let reading = false;
    const read = async () => {
      if (reading || abort.signal.aborted || AppState.currentState !== "active") return;
      reading = true;
      try {
        const value = await readPartnerGlance(api, partnerId, abort.signal);
        if (!abort.signal.aborted) { setPage({ api, partnerId, value }); setFailed(false); }
      } catch { if (!abort.signal.aborted) { setPage(undefined); setFailed(true); } }
      finally { reading = false; }
    };
    void read();
    const timer = setInterval(read, 30_000);
    void api.outputs(partnerId, abort.signal).then(value => { if (active && !abort.signal.aborted) { setOutputs(value); setOutputFailed(false); } })
      .catch(() => { if (active && !abort.signal.aborted) { setOutputs([]); setOutputFailed(true); } });
    return () => { active = false; clearInterval(timer); abort.abort(); flights.current.delete(abort); };
  }, [visible, foreground, api, partnerId, refresh]);
  useEffect(() => {
    setHome(undefined); setHomeFailed(false);
    if (!visible || !homeApi || !foreground) return;
    const abort = new AbortController(); flights.current.add(abort);
    void homeApi.list(partnerId, abort.signal).then(value => { if (!value.home) throw new Error("The home computer is unavailable."); if (!abort.signal.aborted) { setHome(value); setHomeFailed(false); } })
      .catch(() => { if (!abort.signal.aborted) setHomeFailed(true); });
    return () => { abort.abort(); flights.current.delete(abort); };
  }, [visible, foreground, homeApi, partnerId, refresh]);
  useEffect(() => {
    if (visible && foreground) return;
    setPage(undefined); setHome(undefined); setOutputs([]); setAll(false);
    setFailed(false); setHomeFailed(false); setLinkFailed(false); setOutputFailed(false);
  }, [visible, foreground]);
  const action = (label: string, onPress: () => void, disabled = false) => <Pressable accessibilityRole="button" accessibilityLabel={label}
    disabled={disabled} onPress={onPress} style={[styles.action, { borderColor: colors.border }, disabled && { opacity: .45 }]}><Text style={{ color: colors.ink }}>{label}</Text></Pressable>;
  const observation = page?.api === api && page.partnerId === partnerId ? page.value : undefined;
  const rows = observation?.rows ?? [];
  const workspace = partnerGlanceWorkspace(observation, workspaceOwner, locale);
  const { profileVersion, sessionId, sessionGeneration, targetId } = workspaceOwner ?? {};
  useEffect(() => {
    setRoutineFailed(false);
    return () => routineMutation.current?.abort();
  }, [visible, foreground, api, partnerId, profileVersion, sessionId, sessionGeneration, targetId]);
  const changeRoutine = async (routine: PartnerGlanceRoutine, enabled: boolean) => {
    const revision = observation?.partnerRevision?.value;
    if (!workspaceOwner || !revision || !visible || AppState.currentState !== "active" || routineMutation.current) return;
    const request = new AbortController(); routineMutation.current = request; flights.current.add(request);
    setRoutineFailed(false); setRoutineBusy(true);
    try { await setPartnerGlanceRoutineEnabled(api, workspaceOwner, revision, routine, enabled, request.signal); }
    catch { if (!request.signal.aborted) setRoutineFailed(true); }
    finally {
      flights.current.delete(request); routineMutation.current = undefined;
      if (alive.current) {
        setRoutineBusy(false);
        if (!request.signal.aborted) setRefresh(value => value + 1);
      }
    }
  };
  const { grouped, matched, nextWake, channelTasks, sidebar } = mobilePartnerTasks(rows, snapshot, taskNow);
  const browsingChannels = channelsOnly && !!channelTasks.length;
  useLayoutEffect(() => {
    // Native dismissal may arrive after the same sheet has already reopened.
    if (visible) pending.current = undefined;
    setExpanded({});
    setChannel(undefined);
    setChannelsOnly(false);
    return () => taskFlight.current?.abort();
  }, [visible, foreground, api, partnerId]);
  useEffect(() => { if (visible && foreground) setTaskNow(Date.now()); }, [visible, foreground, page, snapshot]);
  useEffect(() => {
    if (!visible || !foreground || nextWake === undefined || !Number.isFinite(nextWake)) return;
    const timer = setTimeout(() => setTaskNow(Date.now()), Math.max(1, Math.min(nextWake - Date.now(), 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [visible, foreground, nextWake, taskNow]);
  const headings = { inbox: mobileMessage(locale, "taskInbox.inbox"), working: mobileMessage(locale, "taskInbox.working"),
    snoozed: mobileMessage(locale, "taskInbox.snoozed"), archived: mobileMessage(locale, "common.archived"), silent: m.silent, channels: m.channels, recent: m.recent };
  const references = rows.flatMap(row => {
    const session = matched.get(row);
    if (!session) return [];
    return session.codeHostPullRequests.flatMap(projection => {
      const ref = projection.reference;
      return ref && isValidCodeHostPullRequestReference(ref) ? [{ ref, title: projection.observed ? projection.title : "" }] : [];
    });
  });
  const unique = new Map(references.map(item => [item.ref.referenceKey, item]));
  const openVerifiedTask = (verify: (signal: AbortSignal) => Promise<string>, failed: () => void) => {
    // A native sheet may still be dismissing when a task is replaced or access is revoked.
    const check = async (dismissed: boolean) => {
      const active = () => alive.current && current.current.api === api
        && current.current.visible === !dismissed && AppState.currentState === "active";
      if (!active()) return;
      const request = new AbortController(); taskFlight.current?.abort(); taskFlight.current = request;
      flights.current.add(request);
      try {
        const sessionId = await verify(request.signal);
        if (request.signal.aborted || !active()) return;
        if (dismissed) current.current.onOpenTask(sessionId);
        else afterClose(() => { void check(true); });
      } catch {
        if (request.signal.aborted || !active()) return;
        if (dismissed) Alert.alert(m.glance, m.failed);
        else failed();
      } finally {
        flights.current.delete(request);
        if (taskFlight.current === request) taskFlight.current = undefined;
      }
    };
    return check(false);
  };
  const openTask = (row: PartnerGlanceRow) => {
    if (row.channel) {
      taskFlight.current?.abort();
      const key = row.channel.bindingKey;
      setChannel(current => current === key ? undefined : key);
      return;
    }
    setChannel(undefined);
    return openVerifiedTask(signal => confirmPartnerGlanceTask(api, partnerId, row, signal, observation?.partnerRevision?.value), () => {
      setPage(undefined); setFailed(true);
    });
  };
  const files = partnerGlanceFiles(outputs);
  const openOutput = (source: PartnerTaskOutput, path: string) => openVerifiedTask(async signal => {
    confirmPartnerGlanceFile(await api.outputs(partnerId, signal), source, path);
    return source.sessionId;
  }, () => { setOutputs([]); setOutputFailed(true); });
  const store = preferenceOwner ? preferences : temporaryPreferences;
  const sectionProps = { preferences: store, owner: preferenceOwner ?? api.ownerKey, colors, locale,
    active: visible && foreground, onCollapse: () => { taskFlight.current?.abort(); setChannel(undefined); } };
  const taskRows = (section: PartnerGlanceSection, tasks: typeof grouped.inbox) =>
    partnerGlanceTaskGroups(section, tasks).map(group =>
      <View key={group.key}>{!!group.title && <Text accessibilityRole="header" style={{ color: colors.muted }}>{group.title}</Text>}
        {group.tasks.map(({ row, unread, canOpen }) =>
          <View key={row.sessionId}>{action(row.title, () => void openTask(row), !canOpen)}
            {unread && <Text style={{ color: colors.muted }}>{m.unread}</Text>}
            {browsingChannels && row.channel?.pinned && <Text style={{ color: colors.muted }}>{m.pinned}</Text>}
            {row.channel && section !== "channels" && <Text style={{ color: colors.muted }}>{row.channel.displayName}{row.channel.pinned && ` · ${m.pinned}`}</Text>}
            {visible && foreground && canOpen && row.channel && channel === row.channel.bindingKey && observation?.partnerRevision &&
              <MobilePartnerChannelDetail api={api} partnerId={partnerId} revision={observation.partnerRevision.value} row={row} locale={locale} colors={colors}
                onChanged={() => { setChannel(undefined); setRefresh(value => value + 1); }} />}
          </View>)}
      </View>);
  const pageButton = (section: PartnerGlanceSection | "active", title: string) => {
    const open = expanded[section] === true, toggle = open ? m.less : m.more;
    return <Pressable accessibilityRole="button" accessibilityLabel={`${title} · ${toggle}`} accessibilityState={{ expanded: open }}
      onPress={() => setExpanded(current => ({ ...current, [section]: !current[section] }))}
      style={[styles.action, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{toggle}</Text></Pressable>;
  };
  const activeTitle = locale === "zh-CN" ? "活跃任务" : "Active tasks";
  const activeCount = grouped.inbox.length + grouped.working.length;
  const activeRows = new Set(sidebar);
  for (const task of [...grouped.inbox, ...grouped.working]) activeRows.add(task.row);
  const preview = new Set([...activeRows].slice(0, 5));
  return <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onDismiss={deliver} onRequestClose={close}>
      <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}><View style={styles.header}><Text accessibilityRole="header" style={{ color: colors.ink, fontSize: 20 }}>{name} · {m.glance}</Text>{action(m.close, close)}</View>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={{ color: colors.muted }}>{m.computers}</Text>
          {home?.home ? <View style={styles.section}>
            <View><Text style={{ color: colors.ink }}>{home.home.deviceName}</Text><Text style={{ color: colors.muted }}>{m.here} · {home.home.available ? m.online : m.offline}</Text></View>
            {(home.targets ?? []).filter(target => {
              const loc = target.destination?.location;
              if (!loc?.case) return false;
              if (home.home!.serviceNode && loc.case === "serviceNode") return false;
              if (!home.home!.serviceNode && loc.case === "peer" && loc.value.targetDeviceId === home.home!.deviceId) return false;
              return true;
            }).map((target) => {
              const loc = target.destination!.location;
              const key = loc.case === "peer" ? `peer:${loc.value.targetDeviceId}` : "serviceNode";
              return <View key={key}><Text style={{ color: colors.ink }}>{target.deviceName}</Text><Text style={{ color: colors.muted }}>{target.available ? m.online : m.offline}</Text></View>;
            })}
          </View> : !homeFailed && <Text style={{ color: colors.muted }}>{homeApi ? m.loading : m.here}</Text>}
          {homeFailed && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.computersFailed}</Text>}{homeFailed && action(m.refresh, () => setRefresh(value => value + 1))}
          {home?.home?.available && action(partnerHomeMessages(locale).change, () => afterClose(() => current.current.onHomeSettings()))}
          {failed && <View><Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.failed}</Text>{action(m.refresh, () => setRefresh(value => value + 1))}</View>}
          {workspaceOwner && (observation?.workspaceUnavailable || observation?.workspace && !workspace) && <View>
            <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.workspaceFailed}</Text>
            {action(m.refresh, () => setRefresh(value => value + 1))}</View>}
          {workspace && visible && foreground && !failed && <>
            <View style={styles.section}>
              <Text accessibilityRole="header" style={{ color: colors.muted }}>{partnerWorkspaceMessages(locale).channels}</Text>
              {workspace.channels.length === 0 && <Text style={{ color: colors.muted }}>{partnerWorkspaceMessages(locale).none}</Text>}
              {workspace.channels.map((channel, index) => {
                const { name: label, status } = partnerWorkspaceChannelLabel(channel, locale);
                return <View style={styles.automationRow} key={index}><Text style={[styles.automationLabel, { color: colors.ink }]}>{label}</Text>
                  <Text style={{ color: colors.muted }}>{status}</Text></View>;
              })}
            </View>
            {memoryFactory && <GlanceMemories key={JSON.stringify([api.ownerKey, partnerId, String(profileVersion), sessionId, String(sessionGeneration), targetId])}
              colors={colors} locale={locale} memoryFactory={memoryFactory}
              manage={onManageMemory && (() => afterClose(() => current.current.onManageMemory?.()))} />}
          </>}
          {!!workspace?.projects.length && <View style={styles.section}><Text accessibilityRole="header" style={{ color: colors.muted }}>{m.projects}</Text>
            {workspace.projects.map((project, index) => <Text key={index} style={{ color: colors.ink }}>{project}</Text>)}</View>}
          {!!workspace?.automations.length && <View style={styles.section}><Text accessibilityRole="header" style={{ color: colors.muted }}>{m.automations}</Text>
            {workspace.automations.map(({ key, title, status, routine }) => <View key={key} style={styles.automationRow}>
              <View style={styles.automationLabel}><Text style={{ color: colors.ink }}>{title}</Text>
                <Text style={{ color: colors.muted }}>{status}</Text></View>
              {routine && api.routines && <Switch accessibilityLabel={title} accessibilityHint={status} value={routine.enabled}
                disabled={!foreground || routineBusy} onValueChange={value => { void changeRoutine(routine, value); }} />}
            </View>)}
            {routineFailed && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.routineUpdateFailed}</Text>}
          </View>}
          {!!channelTasks.length && action(browsingChannels ? m.backToTasks : m.allChannels, () => {
            taskFlight.current?.abort(); setChannel(undefined); setChannelsOnly(!browsingChannels);
          })}
          {!browsingChannels && activeCount > 0 && <GlanceSection {...sectionProps} id="active" label={activeTitle} count={activeCount}>
            <Text style={{ color: colors.muted }}>{locale === "zh-CN" ? "查看结果不会将任务标为完成。" : "Viewing a result leaves the task open."}</Text>
            {(["inbox", "working"] as const).map(section => {
              const tasks = grouped[section].filter(task => expanded.active || preview.has(task.row));
              return tasks.length > 0 && <View key={section} style={styles.section}>
                <Text accessibilityRole="header" style={{ color: colors.muted }}>{headings[section]}</Text>
                {taskRows(section, tasks)}
              </View>;
            })}
            {activeCount > 5 && pageButton("active", activeTitle)}
          </GlanceSection>}
          {partnerGlanceSections.map(section => {
            if (section === "inbox" || section === "working" || browsingChannels && section !== "channels") return null;
            const tasks = browsingChannels ? channelTasks : grouped[section];
            if (!tasks.length) return null;
            const foldable = !browsingChannels && tasks.length > 5;
            const body = <>{taskRows(section, foldable && !expanded[section] ? tasks.slice(0, 5) : tasks)}
              {foldable && pageButton(section, headings[section])}</>;
            return browsingChannels || section === "silent" || section === "recent"
              ? <View key={section} style={styles.section}><Text accessibilityRole="header" style={{ color: colors.muted }}>{headings[section]}</Text>{body}</View>
              : <GlanceSection key={section} {...sectionProps} id={section} label={headings[section]} count={tasks.length}>{body}</GlanceSection>;
          })}
          {(files.length + unique.size > 0 || outputFailed) && <GlanceSection {...sectionProps} id="outputs" label={m.outputs} count={files.length + unique.size}>
            {unique.size > 0 && <View style={styles.section}><Text accessibilityRole="header" style={{ color: colors.muted }}>{m.requests}</Text>
              {[...unique.values()].map(({ ref, title }) => <View key={ref.referenceKey}>{action(title || `${ref.repositoryOwner}/${ref.repositoryName} ${ref.webUrl.includes("/-/merge_requests/") ? "!" : "#"}${ref.number}`,
                () => { setLinkFailed(false); void Linking.openURL(ref.webUrl).catch(() => { if (alive.current) setLinkFailed(true); }); })}</View>)}
              {linkFailed && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.openFailed}</Text>}</View>}
            {(files.length > 0 || outputFailed) && <View style={styles.section}>
              {outputFailed && action(`${m.failed} ${m.refresh}`, () => setRefresh(value => value + 1))}
              {(all ? files : files.slice(0, 3)).map(({ output, file }) => {
                const fileName = file.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? file.path;
                return <View key={JSON.stringify([output.sourceKind, output.sourceId, file.path])}>{action(`${fileName} · ${output.title}`, () => void openOutput(output, file.path))}</View>;
              })}
              {files.length > 3 && action(`${all ? m.less : m.more} (${files.length})`, () => setAll(value => !value))}</View>}
          </GlanceSection>}
        </ScrollView>
      </SafeAreaView>
    </Modal>;
}
function GlanceSection({ preferences, owner, id, label, count, children, colors, locale, active, onCollapse }: {
  preferences: MobilePartnerGlancePreferences; owner: string; id: MobileGlanceSection;
  label: string; count: number; children: ReactNode; colors: MobilePartnersColors; locale: MobileSupportedLocale;
  active: boolean; onCollapse: () => void;
}) {
  const section = preferences.section(owner, id);
  const { expanded, failure } = useSyncExternalStore(section.subscribe, section.snapshot);
  const current = useRef(false);
  useLayoutEffect(() => { current.current = active; return () => { current.current = false; }; }, [active, section]);
  useEffect(() => { if (active) void section.hydrate(); }, [active, section]);
  const zh = locale === "zh-CN";
  const toggle = () => {
    if (!current.current || AppState.currentState !== "active") return;
    const wasOpen = section.snapshot().expanded;
    if (wasOpen) onCollapse();
    void section.set(!wasOpen);
  };
  return <View style={styles.section}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} accessibilityValue={{ text: String(count) }}
      accessibilityLabel={(zh ? expanded ? "收起" : "展开" : expanded ? "Collapse " : "Expand ") + label}
      style={[styles.automationRow, styles.heading, { borderColor: colors.border }]} onPress={toggle}>
      <Text accessibilityRole="header" style={[styles.automationLabel, { color: colors.ink }]}>{label}</Text>
      <Text style={{ color: colors.muted }}>{count} {expanded ? "▾" : "▸"}</Text>
    </Pressable>
    {failure && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{failure === "read"
      ? zh ? "无法读取此分区的显示偏好。" : "This section’s display preference could not be read."
      : zh ? "此分区的显示偏好未保存。" : "This section’s display preference was not saved."}</Text>}
    {expanded && children}
  </View>;
}

type GlanceMemoryProps = {
  colors: MobilePartnersColors; locale: MobileSupportedLocale; manage?: () => void;
};

function GlanceMemories({ memoryFactory, ...props }: GlanceMemoryProps & { memoryFactory: () => PartnerMemoryEditor | undefined }) {
  const [editor, setEditor] = useState<PartnerMemoryEditor | null>();
  const m = partnerMemoryMessages(props.locale);
  return <View style={styles.section}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: editor !== undefined }} accessibilityLabel={m.title}
      onPress={() => {
        if (AppState.currentState === "active") setEditor(editor === undefined ? memoryFactory() ?? null : undefined);
      }} style={[styles.action, { borderColor: props.colors.border }]}>
      <Text style={{ color: props.colors.ink }}>{m.title}</Text>
    </Pressable>
    {editor === null && <Text accessibilityRole="alert" style={{ color: props.colors.negative }}>{m.failed}</Text>}
    {editor && <GlanceMemoryReader {...props} editor={editor} />}
  </View>;
}

function GlanceMemoryReader({ colors, locale, editor, manage }: GlanceMemoryProps & { editor: PartnerMemoryEditor }) {
  const m = partnerMemoryMessages(locale);
  const state = useSyncExternalStore(editor.subscribe, editor.snapshot);
  useEffect(() => {
    editor.activate();
    void editor.refresh();
    return () => editor.suspend();
  }, [editor]);
  const action = (label: string, handler: () => void) => <Pressable accessibilityRole="button" accessibilityLabel={label}
    disabled={state.busy} onPress={() => { if (AppState.currentState === "active") handler(); }}
    style={[styles.action, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{label}</Text></Pressable>;
  return <>
    {state.view === "list" ? <>
      <TextInput accessibilityLabel={m.search} placeholder={m.search} placeholderTextColor={colors.muted}
        value={state.query} maxLength={200} onChangeText={value => editor.search(value)}
        style={[styles.action, { borderColor: colors.border, color: colors.ink }]} />
      {state.catalog?.truncated && <Text style={{ color: colors.muted }}>{m.truncated}</Text>}
      {state.catalog?.groups.every(group => !group.count) && <Text style={{ color: colors.muted }}>{state.query.trim() ? m.noResults : m.empty}</Text>}
      {state.catalog?.groups.map(group => !group.count ? null : <View style={styles.section} key={group.kind}>
        <Text accessibilityRole="header" style={{ color: colors.muted }}>{m[group.kind]} · {group.count}</Text>
        {group.entries.map(entry => <View key={entry.id}>
          {action(entry.title, () => { void editor.open(entry.id); })}
          {!!entry.preview && <Text numberOfLines={2} style={{ color: colors.muted }}>{entry.preview}</Text>}
        </View>)}
      </View>)}
    </> : <>
      {action(m.back, () => { void editor.back(); })}
      {state.detail && <><Text accessibilityRole="header" style={{ color: colors.ink }}>{state.detail.title}</Text>
        {state.detail.nativeFile && <Text style={{ color: colors.muted }}>{m.nativeFile}</Text>}
        <Text selectable style={{ color: colors.ink }}>{state.detail.body}</Text></>}
    </>}
    {state.busy && <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{m.loading}</Text>}
    {state.error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m[state.error]}</Text>}
    {action(m.refresh, () => { void editor.refresh(); })}
    {manage && action(partnerWorkspaceMessages(locale).manageMemory, manage)}
  </>;
}

const styles = StyleSheet.create({ screen: { flex: 1 }, header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 14, gap: 10 },
  heading: { borderBottomWidth: StyleSheet.hairlineWidth },
  content: { padding: 16, gap: 16, paddingBottom: 30 }, section: { gap: 10 },
  automationRow: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 12 }, automationLabel: { flex: 1 },
  action: { minHeight: 44, justifyContent: "center", borderWidth: 1, borderRadius: mobileRadius.control, padding: 12 } });
