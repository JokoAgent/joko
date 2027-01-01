import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import {
  filterMobilePartnerDirectory,
  firstIdentityLine,
  type MobilePartnerCatalog,
  type MobilePartnerDirectoryOpenResult,
  type MobilePartnerDirectoryProfile,
  type MobilePartnerDirectoryTransport
} from "./mobile-partner-directory";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { MobilePartnerAvatar, MobilePartnerAvatarProvider } from "./MobilePartnerAvatar";
import type { MobilePartnerRoster, MobilePartnerRosterShard, MobilePartnerRosterDisplay, MobilePartnerRosterSource, MobilePartnerTaskOwner } from "./mobile-partner-roster";
import { MobilePartnerInitializationScreen } from "./MobilePartnerInitializationScreen";
import type { MobilePartnerInitializationTransport } from "./mobile-partner-initialization";
import type { MobilePartnerCreationTransport } from "./mobile-partner-creation";
import { MobilePartnerCreateSheet } from "./MobilePartnerCreateSheet";
import { MobilePartnerImportSheet } from "./MobilePartnerImportSheet";
import { partnerImportMessages, partnerIdentityMessages, samePartnerTaskGroup, type PartnerGlanceRow, type PartnerImportEditor } from "@joko/contracts";
import { MobilePartnerPresenceRing } from "./MobilePartnerPresenceRing";
import { mobilePartnerActivityState, mobilePartnerDirectoryPreview, type MobilePartnerDirectoryObservation } from "./mobile-partner-activity";
import { mobilePartnerDirectoryWorkingStatus, type MobilePartnerWorkingTransport } from "./mobile-partner-working";
import { useMobilePartnerWorkingCaption } from "./use-mobile-partner-working-caption";
import { MobileWorkingStatusText } from "./MobileWorkingStatusText";
import { MobilePartnerDeletionPanel } from "./MobilePartnerDeletionPanel";
import { MobilePartnerDeletionSheet } from "./MobilePartnerDeletionSheet";
import { MobilePartnerRestartPanel } from "./MobilePartnerRestartPanel";
import { MobilePartnerRestartSheet } from "./MobilePartnerRestartSheet";
import type { MobilePartnerRestartTransport } from "./mobile-partner-restart";
import type { MobilePartnerDeletionTransport } from "./mobile-partner-deletion";
import { partnerResumeMessages, type PartnerResumeEditor } from "@joko/contracts";
import { MobilePartnerResumeSheet } from "./MobilePartnerResumeSheet";
import { MobilePartnerMemorySheet } from "./MobilePartnerMemorySheet";
import { partnerMemoryMessages, type PartnerMemoryEditor } from "@joko/contracts";
import { partnerGroupMessages, type PartnerGroupApi, type PartnerGroupSummary, type RoutineReceiptStorage } from "@joko/contracts";
import { MobileGroupAction, MobilePartnerGroupChat, MobilePartnerGroupCreateSheet, MobilePartnerGroupRow, useMobilePartnerGroups } from "./MobilePartnerGroups";
import { groupCountLabel, MobileGroupCount, ordinaryGroupCount } from "./MobileGroupCount";
import { MobilePartnerGroupAvatar } from "./MobilePartnerGroupAvatar";
import type { MobileGroupAttachmentTransport } from "./mobile-partner-groups";
import type { GroupShareStore } from "./use-incoming-group-draft";
import { MobileActionSheet } from "./MobileActionSheet";
import type { MobilePartnerGroupRoster, MobilePartnerGroupRosterShard, MobilePartnerGroupDisplay, MobilePartnerGroupSelection } from "./mobile-partner-group-roster";
import type { MobilePartnerOfflineConversation } from "./mobile-partner-offline-conversation";
import { MobilePartnerOfflineConversationScreen } from "./MobilePartnerOfflineConversation";
import type { MobileHomePartnerEntry } from "./MobileHomePartners";
import { localPartnerGroupPinId, setMobileGroupPinned, useMobileGroupPins, useMobilePinActions } from "./mobile-partner-group-pins";
import { mobileRadius, mobileReadingSurface } from "./mobile-surface-style";

export interface MobilePartnerDirectoryScreenProps {
  readonly colors: MobilePartnersColors;
  readonly locale: MobileSupportedLocale;
  readonly transport?: MobilePartnerDirectoryTransport;
  readonly observation?: MobilePartnerDirectoryObservation;
  readonly workingTransport?: MobilePartnerWorkingTransport;
  readonly initializationTransport?: MobilePartnerInitializationTransport;
  readonly creationTransport?: MobilePartnerCreationTransport;
  readonly importFactory?: () => PartnerImportEditor | undefined;
  readonly deletionTransport?: MobilePartnerDeletionTransport;
  readonly restartTransport?: MobilePartnerRestartTransport;
  readonly resumeFactory?: (partner: MobilePartnerDirectoryProfile) => PartnerResumeEditor | undefined;
  readonly memoryFactory?: (partner: MobilePartnerDirectoryProfile) => PartnerMemoryEditor | undefined;
  readonly groupApi?: PartnerGroupApi;
  readonly groupAttachments?: MobileGroupAttachmentTransport;
  readonly incomingDraftStore?: GroupShareStore;
  readonly groupCreationStorage?: RoutineReceiptStorage;
  readonly groupReceiptScope?: string;
  readonly groupSourceKey?: string;
  readonly initialGroupSelection?: MobilePartnerGroupSelection;
  readonly groupRoster?: MobilePartnerGroupRoster;
  readonly groupSourceClaimCurrent?: (selection: MobilePartnerGroupSelection) => boolean;
  readonly groupSourceClaimRetained?: (selection: MobilePartnerGroupSelection) => boolean;
  readonly onOpenGroupSource?: (source: MobilePartnerRosterSource, groupId: string | undefined, signal: AbortSignal) => Promise<MobilePartnerGroupSelection>;
  readonly onGroupOpened?: () => void;
  readonly onOpenConversations?: () => void;
  readonly onOpenNetworkSource?: (source: MobilePartnerRosterSource, id: string, signal: AbortSignal) => Promise<void>;
  readonly onOpenIdentities?: () => void;
  readonly onBack: () => void;
  readonly onOpenTask: (sessionId: string) => void;
  readonly roster?: MobilePartnerRoster;
  readonly rosterActive?: boolean;
  readonly initialHomeEntry?: MobileHomePartnerEntry;
  readonly onHomeEntryConsumed?: () => void;
  readonly readOfflineConversation?: (source: MobilePartnerRosterSource, row: MobilePartnerRosterDisplay,
    signal: AbortSignal) => Promise<MobilePartnerOfflineConversation>;
  readonly onOpenSource?: (source: MobilePartnerRosterSource, partner: MobilePartnerDirectoryProfile,
    mode: "conversation" | "settings", signal: AbortSignal) => Promise<void>;
  readonly onOpenSourceTask?: (source: MobilePartnerRosterSource, partner: MobilePartnerTaskOwner,
    task: PartnerGlanceRow, signal: AbortSignal) => Promise<void>;
  readonly onOpenSourceInitialization?: (source: MobilePartnerRosterSource, partner: MobilePartnerDirectoryProfile,
    signal: AbortSignal) => Promise<{ readonly ownerKey: string; readonly partnerId: string }>;
}
const NO_SHARDS: readonly MobilePartnerRosterShard[] = [];
const NO_GROUP_SHARDS: readonly MobilePartnerGroupRosterShard[] = [];
const noSubscription = (): (() => void) => () => undefined;

interface DirectoryState {
  readonly ownerKey?: string;
  readonly status: "loading" | "ready" | "offline" | "error";
  readonly catalog?: MobilePartnerCatalog;
  readonly refreshing: boolean;
  readonly error?: string;
}

function formatTime(value: number, locale: MobileSupportedLocale): string {
  const date = new Date(value);
  if (!Number.isFinite(value) || Number.isNaN(date.valueOf())) return mobileMessage(locale, "common.unknown");
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

function statusLabel(partner: MobilePartnerDirectoryProfile, locale: MobileSupportedLocale): string {
  if (partner.lifecycle === "archived") return mobileMessage(locale, "partnerDirectory.state.archived");
  if (partner.lifecycle === "paused") return partnerResumeMessages(locale).paused;
  if (partner.capabilities.modelChain.length === 0 || partner.initializationErrorCode === "modelUnavailable") {
    return mobileMessage(locale, "partner.missingModelGuidance");
  }
  if (partner.initializationState === "pending") return mobileMessage(locale, "partnerDirectory.state.pending");
  if (partner.initializationState === "error") return mobileMessage(locale, "partnerDirectory.state.error");
  return mobileMessage(locale, "partnerDirectory.state.ready");
}

function Action({ label, colors, onPress, disabled = false, testID }: {
  readonly label: string;
  readonly colors: MobilePartnersColors;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly testID?: string;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
    disabled={disabled} onPress={onPress} testID={testID}
    style={[styles.action, { borderColor: colors.border, backgroundColor: colors.surface }, disabled && styles.disabled]}>
    <Text style={[styles.actionLabel, { color: colors.ink }]}>{label}</Text>
  </Pressable>;
}

export function MobilePartnerDirectoryRow({ partner, colors, locale, opening, recoverable, online, observation, workingTransport, last, deviceName, pinProps, onOpen }: {
  readonly partner: MobilePartnerDirectoryProfile;
  readonly colors: MobilePartnersColors;
  readonly locale: MobileSupportedLocale;
  readonly opening: boolean;
  readonly recoverable: boolean;
  readonly online: boolean;
  readonly observation?: MobilePartnerDirectoryObservation;
  readonly workingTransport?: MobilePartnerWorkingTransport;
  readonly last: boolean;
  readonly deviceName?: string;
  readonly pinProps?: ReturnType<ReturnType<typeof useMobilePinActions>["props"]>;
  readonly onOpen: () => void;
}) {
  const available = online && partner.lifecycle === "active" && partner.initializationState === "ready"
    && partner.canonicalSessionId !== undefined;
  const identity = firstIdentityLine(partner.description || partner.identitySource);
  const activity = mobileMessage(locale, "partnerDirectory.activity", {
    artifacts: partner.activity.artifactCount, delegations: partner.activity.activeDelegationCount
  });
  const execution = observation ? mobilePartnerActivityState(partner, observation) : online ? "unknown" : "offline";
  const working = online && partner.lifecycle === "active" && partner.initializationState === "ready"
    && ["working", "recovering", "compacting"].includes(execution);
  const prefix = !online ? mobileMessage(locale, "partnerDirectory.execution.offline")
    : partner.lifecycle !== "active" || partner.initializationState !== "ready" ? statusLabel(partner, locale)
      : execution === "ready" || execution === "working" ? "" : mobileMessage(locale, `partnerDirectory.execution.${execution}`);
  const detailed = mobilePartnerDirectoryWorkingStatus(partner, observation);
  const caption = useMobilePartnerWorkingCaption(partner, detailed, locale, workingTransport);
  const preview = working ? caption ?? mobileMessage(locale, `partnerDirectory.execution.${execution}`)
    : mobilePartnerDirectoryPreview(partner) || mobileMessage(locale, "partnerDirectory.startChat");
  return <Pressable {...pinProps} accessibilityRole="button"
    accessibilityLabel={mobileMessage(locale, recoverable ? "partnerInitialization.openAccessibility"
      : "partnerDirectory.openAccessibility", { name: partner.displayName })}
    accessibilityHint={[...(partner.pinnedAt ? [mobileMessage(locale, "common.pinned")] : []), prefix, preview, identity, activity,
      recoverable ? mobileMessage(locale, "partnerInitialization.openAccessibility", { name: partner.displayName })
        : mobileMessage(locale, available ? "partnerDirectory.openTask" : "partnerDirectory.unavailable")].join(" · ")}
    accessibilityState={{ disabled: !available && !recoverable || opening }} disabled={!available && !recoverable || opening}
    onPress={onOpen} testID={`partnerDirectory.item.${partner.partnerId}`}
    style={[styles.row, { backgroundColor: colors.surface }, !available && !recoverable && styles.unavailable]}>
    <View style={styles.avatar}>
      <View style={!online ? styles.unavailable : undefined}><MobilePartnerAvatar preset={partner.avatar} partner={partner} colors={colors} /></View>
      <MobilePartnerPresenceRing active={working} color={colors.accent} />
      <View accessible={false} style={[styles.presence, { backgroundColor: colors.surface }]}>
        <View style={[styles.presenceDot, { backgroundColor: online ? colors.ink : colors.muted }]} />
      </View>
    </View>
    <View style={[styles.rowBody, !last && { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
      <View style={styles.titleRow}>
        <Text style={[styles.name, !deviceName && styles.grow, { color: colors.ink }]} numberOfLines={1}>{partner.displayName}</Text>
        {deviceName && <Text style={[styles.caption, { color: colors.muted, flexShrink: 3 }]} numberOfLines={1}>· {deviceName}</Text>}
        {deviceName && <View style={styles.grow} />}
        {!!partner.pinnedAt && <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "common.pinned")}</Text>}
        {opening || working ? <View testID={`partnerDirectory.working.${partner.partnerId}`}><ActivityIndicator color={colors.muted} /></View>
          : <Text style={[styles.time, { color: colors.muted }]} numberOfLines={1}>
            {formatTime(partner.activity.latestReplyAt ?? partner.updatedAt, locale)}
          </Text>}
      </View>
      <View style={styles.previewRow}>
        {working && detailed ? <MobileWorkingStatusText key={detailed.turnKey} text={preview}
          style={[styles.preview, { color: colors.muted }]} /> : <Text style={[styles.preview, { color: colors.muted }]} numberOfLines={1}>
          {!working && prefix !== "" && <Text style={{ color: colors.ink, fontWeight: "500" }}>{prefix} · </Text>}
          {preview}
        </Text>}
        {partner.activity.unreadReplyCount > 0 && <View accessibilityLabel={mobileMessage(locale,
          "partnerDirectory.unreadReplies", { count: partner.activity.unreadReplyCount })}
          testID={`partnerDirectory.unread.${partner.partnerId}`} style={[styles.unread, { backgroundColor: colors.accent }]} />}
      </View>
    </View>
  </Pressable>;
}
const PartnerRow = MobilePartnerDirectoryRow;

export function MobilePartnerDirectoryScreen({ colors, locale, transport, observation, workingTransport, initializationTransport, creationTransport, importFactory, deletionTransport, restartTransport, resumeFactory, memoryFactory,
  groupApi, groupAttachments, incomingDraftStore, groupCreationStorage, groupReceiptScope, groupSourceKey, initialGroupSelection, groupRoster, groupSourceClaimCurrent, groupSourceClaimRetained, onOpenGroupSource, onGroupOpened, onOpenNetworkSource, onOpenConversations, onOpenIdentities, onBack, onOpenTask,
  roster, rosterActive = true, onOpenSource, onOpenSourceTask, onOpenSourceInitialization, readOfflineConversation, initialHomeEntry, onHomeEntryConsumed }:
  MobilePartnerDirectoryScreenProps) {
  const shards = useSyncExternalStore(roster?.subscribe ?? noSubscription, () => roster?.snapshot ?? NO_SHARDS);
  const groupShards = useSyncExternalStore(groupRoster?.subscribe ?? noSubscription, () => groupRoster?.snapshot ?? NO_GROUP_SHARDS);
  useEffect(() => { roster?.setActive(rosterActive); return () => roster?.setActive(false); }, [roster, rosterActive]);
  useEffect(() => { groupRoster?.setActive(rosterActive); return () => groupRoster?.setActive(false); }, [groupRoster, rosterActive]);
  const sourceOpenRef = useRef<AbortController | undefined>(undefined);
  const [sourceOpening, setSourceOpening] = useState<string>();
  const [offlineConversation, setOfflineConversation] = useState<MobilePartnerOfflineConversation>();
  useEffect(() => {
    if (!rosterActive || offlineConversation && !shards.some(shard => shard.source.key === offlineConversation.sourceKey)) {
      setOfflineConversation(undefined); sourceOpenRef.current?.abort();
    }
  }, [rosterActive, shards, offlineConversation?.sourceKey]);
  useEffect(() => { if (!rosterActive) { sourceOpenRef.current?.abort(); setSourceOpening(undefined); } return () => sourceOpenRef.current?.abort(); }, [rosterActive]);
  const [state, setState] = useState<DirectoryState>(() => transport
    ? { ownerKey: transport.ownerKey, status: "loading", refreshing: false }
    : { status: "offline", refreshing: false });
  const [lifecycle, setLifecycle] = useState<MobilePartnerDirectoryProfile["lifecycle"]>("active");
  const [query, setQuery] = useState("");
  const [openingId, setOpeningId] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [initialization, setInitialization] = useState<{ readonly ownerKey: string; readonly partnerId: string }>();
  const [creation, setCreation] = useState(false);
  const consumedHomeEntry = useRef<MobileHomePartnerEntry | undefined>(undefined);
  const [importEditor, setImportEditor] = useState<PartnerImportEditor>();
  useEffect(() => () => importEditor?.dispose(), [importEditor]);
  const [deletion, setDeletion] = useState<{ readonly ownerKey: string; readonly partner: MobilePartnerDirectoryProfile }>();
  const [restart, setRestart] = useState<{ readonly ownerKey: string; readonly partner: MobilePartnerDirectoryProfile }>();
  const [resume, setResume] = useState<PartnerResumeEditor>();
  const [memory, setMemory] = useState<PartnerMemoryEditor>();
  const [groupEntry, setGroupEntry] = useState<{ readonly selection: MobilePartnerGroupSelection; readonly groupId?: string }>();
  const groupIdentity = groupSourceKey ?? "current";
  const groupMatches = (selection: MobilePartnerGroupSelection, retained = false): boolean => selection.sourceKey === groupIdentity
    && selection.receiptScope === groupReceiptScope && (retained ? !groupSourceClaimRetained || groupSourceClaimRetained(selection)
      : (!groupApi || selection.ownerKey === groupApi.ownerKey) && (!rosterActive || !groupApi || !groupSourceClaimCurrent || groupSourceClaimCurrent(selection)));
  const selectedGroupId = groupEntry && groupMatches(groupEntry.selection, true) ? groupEntry.groupId : undefined;
  const groupCreation = !!groupEntry && groupMatches(groupEntry.selection) && groupEntry.groupId === undefined;
  const [groupChoosing, setGroupChoosing] = useState(false);
  const groups = useMobilePartnerGroups(groupApi, groupReceiptScope, selectedGroupId), groupCopy = partnerGroupMessages(locale);
  const sourcePins = useMobileGroupPins(groupCreationStorage, groupRoster
    ? groupShards.map(item => item.source.key) : groupSourceKey ? [groupSourceKey] : []);
  const localGroupPins = groupSourceKey ? sourcePins?.get(groupSourceKey) : undefined;
  const pinActions = useMobilePinActions(rosterActive, locale);
  useEffect(() => { if (initialGroupSelection && groupMatches(initialGroupSelection)) {
    setGroupEntry({ selection: initialGroupSelection, groupId: initialGroupSelection.groupId }); onGroupOpened?.();
  } }, [initialGroupSelection, groupApi?.ownerKey, groupReceiptScope, groupSourceKey]);
  useEffect(() => () => memory?.dispose(), [memory]);
  useEffect(() => () => resume?.dispose(), [resume]);
  const transportRef = useRef(transport);
  const requestRef = useRef<AbortController | undefined>(undefined);
  const openRef = useRef<AbortController | undefined>(undefined);
  const generationRef = useRef(0);
  const ownerKey = observation?.ownerKey ?? transport?.ownerKey;
  const ownerRef = useRef(ownerKey); ownerRef.current = ownerKey;
  const rosterActiveRef = useRef(rosterActive); rosterActiveRef.current = rosterActive;
  transportRef.current = transport;

  const load = (): void => {
    if (requestRef.current) return;
    const current = transportRef.current;
    const generation = ++generationRef.current;
    if (!current) {
      setState((previous) => previous.ownerKey === ownerRef.current && previous.catalog
        ? { ...previous, status: "offline", refreshing: false } : { status: "offline", refreshing: false });
      return;
    }
    const ownerKey = current.ownerKey;
    const controller = new AbortController();
    requestRef.current = controller;
    setState((previous) => previous.ownerKey === ownerKey && previous.catalog
      ? { ...previous, status: "ready", refreshing: true, error: undefined }
      : { ownerKey, status: "loading", refreshing: false });
    void current.list(controller.signal).then((catalog) => {
      if (controller.signal.aborted || generationRef.current !== generation
        || transportRef.current?.ownerKey !== ownerKey) return;
      setState({ ownerKey, status: "ready", catalog, refreshing: false });
    }).catch((error: unknown) => {
      if (controller.signal.aborted || generationRef.current !== generation
        || transportRef.current?.ownerKey !== ownerKey) return;
      const message = error instanceof Error ? error.message : String(error);
      setState((previous) => previous.ownerKey === ownerKey && previous.catalog
        ? { ...previous, status: "ready", refreshing: false, error: message }
        : { ownerKey, status: "error", refreshing: false, error: message });
    }).finally(() => { if (requestRef.current === controller) requestRef.current = undefined; });
  };

  useEffect(() => {
    setDeletion(undefined);
    setRestart(undefined);
    setResume(undefined);
    setMemory(undefined);
    requestRef.current?.abort(); requestRef.current = undefined;
    load();
    return () => {
      generationRef.current += 1;
      requestRef.current?.abort();
    };
  }, [ownerKey, transport?.ownerKey]);

  useEffect(() => {
    setOpeningId(undefined);
    setActionError(undefined);
    return () => { openRef.current?.abort(); openRef.current = undefined; };
  }, [ownerKey, rosterActive]);

  useEffect(() => {
    if (!transport || state.ownerKey !== transport.ownerKey || !state.catalog || state.refreshing || state.error
      || initialization || creation || deletion || openingId || resume || memory) return;
    const timer = setTimeout(load, 2500);
    return () => clearTimeout(timer);
  }, [transport?.ownerKey, state.catalog, state.refreshing, state.error, initialization, creation, deletion, openingId, resume, memory]);

  const partnerPinProps = (partner: MobilePartnerDirectoryProfile, key: string | undefined, local = false) => {
    const pin = key && roster?.pinAction(key, partner);
    if (!pin) return;
    const valid = () => rosterActiveRef.current && (!local || ownerRef.current === ownerKey);
    return pinActions.props(!!partner.pinnedAt, () => {
      if (!valid()) return;
      setActionError(undefined);
      void pin().then(() => {
        if (!local || !valid()) return;
        requestRef.current?.abort(); requestRef.current = undefined;
        load();
      }).catch(() => { if (valid()) setActionError(mobileMessage(locale, "partnerDirectory.unavailable")); });
    });
  };
  const leaveInitialization = (): void => { setInitialization(undefined); load(); };
  const leaveDirectory = (): void => { sourceOpenRef.current?.abort(); onBack(); };
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (offlineConversation) setOfflineConversation(undefined); else if (selectedGroupId) setGroupEntry(undefined); else if (initialization) leaveInitialization(); else leaveDirectory();
      return true;
    });
    return () => subscription.remove();
  }, [onBack, initialization, selectedGroupId, offlineConversation]);

  const currentOwner = ownerKey !== undefined && state.ownerKey === ownerKey;
  const catalog = currentOwner ? state.catalog : undefined;
  const status = currentOwner ? state.status : transport ? "loading" : "offline";
  const visible = useMemo(() => filterMobilePartnerDirectory(catalog?.partners ?? [], lifecycle, query, locale),
    [catalog?.partners, lifecycle, query, locale]);
  type Entry = { kind: "partner"; partner: MobilePartnerDirectoryProfile } | { kind: "group"; group: PartnerGroupSummary }
    | { kind: "source"; shard: MobilePartnerRosterShard }
    | { kind: "remote"; shard: MobilePartnerRosterShard; partner: MobilePartnerDirectoryProfile }
    | { kind: "cached"; shard: MobilePartnerRosterShard; row: MobilePartnerRosterDisplay }
    | { kind: "source-group"; shard: MobilePartnerGroupRosterShard; row: MobilePartnerGroupDisplay };
  const localEntries = useMemo<Extract<Entry, { kind: "partner" | "group" }>[]>(() => [
    ...visible.map(partner => ({ kind: "partner" as const, partner })),
    ...(!groupRoster && lifecycle === "active" ? groups.state.catalog?.groups.filter(group => !query.trim() || [group.name, ...group.members.map(member => member.name)].join(" ").toLocaleLowerCase(locale).includes(query.trim().toLocaleLowerCase(locale))).map(group => ({ kind: "group" as const, group })) ?? [] : [])
  ].sort((left, right) => {
    const leftPin = left.kind === "group" ? localGroupPins?.get(localPartnerGroupPinId(left.group.id)) : left.partner.pinnedAt;
    const rightPin = right.kind === "group" ? localGroupPins?.get(localPartnerGroupPinId(right.group.id)) : right.partner.pinnedAt;
    if (leftPin !== undefined || rightPin !== undefined) {
      return (rightPin ?? 0) - (leftPin ?? 0);
    }
    const time = (entry: Extract<Entry, { kind: "partner" | "group" }>) => entry.kind === "partner" ? entry.partner.activity.latestReplyAt ?? entry.partner.updatedAt : Number((entry.group.lastMessage?.createdAt ?? entry.group.updatedAt)?.seconds ?? 0n) * 1000;
    return time(right) - time(left);
  }), [visible, groups.state.catalog, groupRoster, lifecycle, query, locale, localGroupPins]);
  const entries = useMemo<Entry[]>(() => {
    if (!roster) return localEntries;
    const result: Entry[] = [], current = shards.find(shard => shard.source.current);
    const groupEntries = (key: string): Extract<Entry, { kind: "source-group" }>[] => {
      const shard = groupShards.find(item => item.source.key === key);
      const normalized = query.trim().normalize("NFKC").toLocaleLowerCase(locale);
      return lifecycle !== "active" || !shard || shard.status === "loading" && !shard.settled ? [] : shard.display.filter(row => !normalized
        || [row.name, ...row.members.map(member => member.name), row.preview].join(" ").normalize("NFKC").toLocaleLowerCase(locale).includes(normalized))
        .map(row => ({ kind: "source-group", shard, row }));
    };
    const time = (entry: Exclude<Entry, { kind: "source" }>): number => entry.kind === "source-group" ? entry.row.updatedAt
      : entry.kind === "cached" ? entry.row.updatedAt : entry.kind === "group" ? Number((entry.group.lastMessage?.createdAt ?? entry.group.updatedAt)?.seconds ?? 0n) * 1000
        : entry.partner.activity.latestReplyAt ?? entry.partner.updatedAt;
    const pinTime = (entry: Exclude<Entry, { kind: "source" }>) => entry.kind === "source-group"
      ? sourcePins?.get(entry.shard.source.key)?.get(localPartnerGroupPinId(entry.row.groupId)) ?? 0
      : entry.kind === "cached" ? entry.row.pinnedAt ?? 0 : entry.kind === "group" ? localGroupPins?.get(localPartnerGroupPinId(entry.group.id)) ?? 0
        : entry.partner.pinnedAt ?? 0;
    const compare = (a: Exclude<Entry, { kind: "source" }>, b: Exclude<Entry, { kind: "source" }>) =>
      pinTime(b) - pinTime(a) || time(b) - time(a);
    if (current && catalog) result.push({ kind: "source", shard: current }, ...[...localEntries, ...groupEntries(current.source.key)].sort(compare));
    else if (localEntries.length) result.push(...localEntries);
    for (const shard of shards) {
      if (shard.source.current && catalog) continue;
      result.push({ kind: "source", shard });
      if (shard.status === "loading" && !shard.settled) continue;
      const sourceEntries: Exclude<Entry, { kind: "source" }>[] = [...groupEntries(shard.source.key)];
      if (shard.catalog && roster.transport(shard.source.key)) {
        sourceEntries.push(...filterMobilePartnerDirectory(shard.catalog.partners.filter(partner => shard.source.current || partner.lifecycle !== "archived"), lifecycle, query, locale)
          .map(partner => ({ kind: "remote" as const, shard, partner })));
      } else {
        const normalized = query.trim().normalize("NFKC").toLocaleLowerCase(locale);
        sourceEntries.push(...shard.display.filter(row => (shard.source.current || row.lifecycle !== "archived")
          && (row.lifecycle === lifecycle || lifecycle === "active" && row.lifecycle === "paused")
          && (!normalized || [row.displayName, row.preview].join(" ").normalize("NFKC").toLocaleLowerCase(locale).includes(normalized)))
          .map(row => ({ kind: "cached" as const, shard, row })));
      }
      result.push(...sourceEntries.sort(compare));
    }
    return result;
  }, [roster, shards, catalog, localEntries, groupShards, lifecycle, query, locale, sourcePins, localGroupPins]);
  const groupCreateTargets = groupShards.filter(shard => groupRoster?.transport(shard.source.key) !== undefined);
  const localGroupSelection = (groupId?: string): MobilePartnerGroupSelection | undefined => groupApi && groupReceiptScope
    ? { sourceKey: groupIdentity, receiptScope: groupReceiptScope, ownerKey: groupApi.ownerKey, profileId: "current", groupId } : undefined;
  const requestGroupSource = (source: MobilePartnerRosterSource, groupId?: string): void => {
    if (!onOpenGroupSource || sourceOpening || !rosterActive) return;
    const abort = new AbortController(); sourceOpenRef.current = abort;
    setSourceOpening(JSON.stringify([source.key, groupId ?? "create"])); setActionError(undefined);
    void onOpenGroupSource(source, groupId, abort.signal).then(selection => {
      if (abort.signal.aborted || selection.sourceKey !== source.key || selection.groupId !== groupId) return;
      setGroupEntry({ selection, groupId });
    }).catch((error: unknown) => { if (!abort.signal.aborted) setActionError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!abort.signal.aborted) setSourceOpening(undefined); });
  };
  const openGroupSource = (source: MobilePartnerRosterSource, groupId?: string): void => {
    if (groupRoster?.transport(source.key)) requestGroupSource(source, groupId);
  };
  const openSource = (source: MobilePartnerRosterSource, partner: MobilePartnerTaskOwner, mode: "conversation" | "settings",
    task?: PartnerGlanceRow): void => {
    if (sourceOpening || !rosterActive || !roster?.transport(source.key)) return;
    const invoke = task && onOpenSourceTask ? (signal: AbortSignal) => onOpenSourceTask(source, partner, task, signal)
      : !task && onOpenSource && !("actorId" in partner) ? (signal: AbortSignal) => onOpenSource(source, partner, mode, signal) : undefined;
    if (!invoke) return;
    const abort = new AbortController(); sourceOpenRef.current = abort;
    setSourceOpening(`${source.key}:${partner.partnerId}`); setActionError(undefined);
    void invoke(abort.signal).catch((error: unknown) => {
      if (!abort.signal.aborted) setActionError(error instanceof Error ? error.message : String(error));
    }).finally(() => { if (!abort.signal.aborted) setSourceOpening(undefined); });
  };
  const openOfflineConversation = (source: MobilePartnerRosterSource, row: MobilePartnerRosterDisplay): void => {
    if (!readOfflineConversation || sourceOpening || !rosterActive || !row.conversation) return;
    const abort = new AbortController(); sourceOpenRef.current = abort;
    setSourceOpening(`${source.key}:${row.partnerId}`); setActionError(undefined);
    void readOfflineConversation(source, row, abort.signal).then(conversation => {
      if (!abort.signal.aborted && conversation.sourceKey === source.key && conversation.partnerId === row.partnerId
        && roster?.snapshot.some(shard => shard.source.key === source.key)) setOfflineConversation(conversation);
    }).catch((error: unknown) => { if (!abort.signal.aborted) setActionError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!abort.signal.aborted) setSourceOpening(undefined); });
  };
  const openSourceInitialization = (source: MobilePartnerRosterSource, partner: MobilePartnerDirectoryProfile): void => {
    if (!onOpenSourceInitialization || sourceOpening || !rosterActive || !roster?.transport(source.key)) return;
    const abort = new AbortController(); sourceOpenRef.current = abort;
    setSourceOpening(`${source.key}:${partner.partnerId}`); setActionError(undefined);
    void onOpenSourceInitialization(source, partner, abort.signal).then(owner => {
      if (!abort.signal.aborted) setInitialization(owner);
    }).catch((error: unknown) => {
      if (!abort.signal.aborted) setActionError(error instanceof Error ? error.message : String(error));
    }).finally(() => { if (!abort.signal.aborted) setSourceOpening(undefined); });
  };
  useEffect(() => {
    const entry = initialHomeEntry;
    if (!entry || consumedHomeEntry.current === entry || !rosterActive || sourceOpening) return;
    if (entry.kind === "create" || entry.kind === "create-group") {
      consumedHomeEntry.current = entry; onHomeEntryConsumed?.();
      if (entry.kind === "create-group" && groupRoster) setGroupChoosing(true);
      else if (entry.kind === "create" && creationTransport && creationTransport.ownerKey === transport?.ownerKey) setCreation(true);
      else setActionError(mobileMessage(locale, "partnerDirectory.unavailable"));
      return;
    }
    const shard = roster?.snapshot.find(item => item.source.key === entry.sourceKey);
    if (entry.kind === "network") {
      consumedHomeEntry.current = entry; onHomeEntryConsumed?.();
      if (!shard || !onOpenNetworkSource) { setActionError(groupCopy.unavailable); return; }
      const abort = new AbortController();
      sourceOpenRef.current = abort;
      setSourceOpening(entry.id);
      setActionError(undefined);
      void onOpenNetworkSource(shard.source, entry.id, abort.signal)
        .catch(() => { if (!abort.signal.aborted) setActionError(groupCopy.unavailable); })
        .finally(() => { if (!abort.signal.aborted) setSourceOpening(undefined); });
      return;
    }
    if (entry.kind === "group") {
      // Home dispatches only live groups. Leaving it retires the polling transports.
      // Revalidate the exact source, group and membership through MobileClient before
      // and after adoption, independently of the replacement directory's first poll.
      const source = groupRoster?.snapshot.find(item => item.source.key === entry.sourceKey)?.source;
      consumedHomeEntry.current = entry; onHomeEntryConsumed?.();
      if (shard && source && onOpenGroupSource) requestGroupSource(source, entry.id);
      else setActionError(groupCopy.unavailable);
      return;
    }
    if (shard && !roster?.transport(entry.sourceKey) && (shard.refreshing || shard.status === "loading")) return;
    consumedHomeEntry.current = entry; onHomeEntryConsumed?.();
    if (entry.kind === "assistant-task") {
      const groups = shard?.catalog?.taskGroups?.filter(group => group.assistant && samePartnerTaskGroup(group, entry.group));
      if (shard && groups?.length === 1 && samePartnerTaskGroup(entry.task.group, entry.group)
        && entry.task.creatorPartnerId === undefined && onOpenSourceTask && roster?.transport(entry.sourceKey)) {
        openSource(shard.source, groups[0]!, "conversation", entry.task);
      } else setActionError(mobileMessage(locale, "partnerDirectory.unavailable"));
      return;
    }
    const partner = shard?.catalog?.partners.find(item => item.partnerId === entry.id && item.lifecycle !== "archived");
    if (shard && entry.kind === "partner-task" && partner?.revision === entry.revision && partner.lifecycle === "active"
      && partner.initializationState === "ready" && onOpenSourceTask && roster?.transport(entry.sourceKey)) {
      openSource(shard.source, partner, "conversation", entry.task); return;
    }
    if (shard && entry.kind === "partner" && partner && roster?.transport(entry.sourceKey)) {
      if (partner.lifecycle === "active" && partner.initializationState !== "ready") openSourceInitialization(shard.source, partner);
      else openSource(shard.source, partner, "conversation");
      return;
    }
    const cached = shard?.display.find(item => item.partnerId === entry.id);
    if (shard && entry.kind === "partner" && cached?.conversation && readOfflineConversation) {
      openOfflineConversation(shard.source, cached); return;
    }
    setActionError(mobileMessage(locale, "partnerDirectory.unavailable"));
  }, [initialHomeEntry, rosterActive, shards, groupShards, sourceOpening, creationTransport?.ownerKey, transport?.ownerKey]);
  const openTask = (partnerId: string, perform: (transport: MobilePartnerDirectoryTransport,
    signal: AbortSignal) => Promise<MobilePartnerDirectoryOpenResult>): void => {
    const current = transportRef.current;
    if (!current || !rosterActiveRef.current || openRef.current || current.ownerKey !== state.ownerKey || current.ownerKey !== ownerRef.current) return;
    const controller = new AbortController();
    openRef.current = controller;
    const ownerKey = current.ownerKey;
    const stillCurrent = (): boolean => !controller.signal.aborted && rosterActiveRef.current && ownerRef.current === ownerKey;
    setOpeningId(partnerId);
    setActionError(undefined);
    void perform(current, controller.signal).then((result) => {
      if (!stillCurrent()) return;
      onOpenTask(result.sessionId);
    }).catch((error: unknown) => {
      if (!stillCurrent()) return;
      setActionError(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (openRef.current === controller) openRef.current = undefined;
      if (stillCurrent()) setOpeningId(undefined);
    });
  };

  const emptyKey = query.trim() !== "" ? "partnerDirectory.noResults"
    : lifecycle === "active" ? "partnerDirectory.emptyActive" : "partnerDirectory.emptyArchived";
  if (offlineConversation) return <MobilePartnerOfflineConversationScreen conversation={offlineConversation} colors={colors} locale={locale}
    onBack={() => setOfflineConversation(undefined)} />;
  if (selectedGroupId && groups.view) return <MobilePartnerGroupChat key={`${groupReceiptScope}:${selectedGroupId}`} view={groups.view} partners={catalog?.partners ?? []} colors={colors} locale={locale}
    attachments={groupAttachments?.ownerKey === groups.view.api.ownerKey ? groupAttachments : undefined}
    incomingDraftStore={incomingDraftStore}
    onDeleted={deletedGroupId => {
      void setMobileGroupPinned(groupCreationStorage, groupSourceKey, localPartnerGroupPinId(deletedGroupId), false).catch(() => undefined);
    }}
    onBack={() => setGroupEntry(undefined)} />;
  if (initialization) return <MobilePartnerInitializationScreen partnerId={initialization.partnerId}
    transport={initializationTransport?.ownerKey === initialization.ownerKey ? initializationTransport : undefined}
    foreground={rosterActive} colors={colors} locale={locale} onBack={leaveInitialization} onOpenTask={onOpenTask} />;
  const readingSurface = mobileReadingSurface(colors);
  return <View style={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]} testID="partnerDirectory.screen">
    <View style={[styles.header, readingSurface]}>
      <Action label={mobileMessage(locale, "common.back")} colors={colors} onPress={leaveDirectory} testID="partnerDirectory.back" />
      <View style={styles.grow}>
        <Text style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale, "partnerDirectory.title")}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "partnerDirectory.subtitle")}</Text>
      </View>
    </View>
    <View style={styles.headerActions}>
      {onOpenConversations && <Action label={locale === "zh-CN" ? "群聊" : "Group conversations"} colors={colors} onPress={onOpenConversations} />}
      {onOpenIdentities && <Action label={partnerIdentityMessages(locale).title} colors={colors} onPress={onOpenIdentities} />}
      <Action label={mobileMessage(locale, "common.refresh")} colors={colors}
        disabled={roster ? !rosterActive : !transport || status === "loading" || state.refreshing}
        onPress={() => { load(); roster?.refresh(); groupRoster?.refresh(); void groups.view?.refresh(); }}
        testID="partnerDirectory.refresh" />
      <Action label={mobileMessage(locale, "partnerCreation.create")} colors={colors} onPress={() => setCreation(true)}
        disabled={!creationTransport || creationTransport.ownerKey !== transport?.ownerKey} testID="partnerDirectory.create" />
    </View>
    {(groupRoster || groups.view) && <View style={styles.controls}><MobileGroupAction label={groupCopy.create} colors={colors}
      disabled={groupRoster ? !rosterActive || sourceOpening !== undefined || groupCreateTargets.length === 0 : groups.state.status !== "ready" || !catalog}
      onPress={() => { if (groupRoster) setGroupChoosing(true); else { const selection = localGroupSelection(); if (selection) setGroupEntry({ selection }); } }} testID="partnerGroups.create" /></View>}
    <MobileActionSheet {...pinActions.sheet} colors={colors} locale={locale} />
    <MobileActionSheet visible={groupChoosing} colors={colors} locale={locale} onClose={() => setGroupChoosing(false)}
      items={groupCreateTargets.map(shard => ({ id: shard.source.key, label: mobileMessage(locale, "partnerGroups.sourceChoice", {
        name: shard.source.profile.displayName, origin: shard.source.profile.origin }), disabled: sourceOpening !== undefined || !rosterActive }))}
      onAction={key => { const shard = groupCreateTargets.find(item => item.source.key === key); if (shard) openGroupSource(shard.source); }} />
    {groups.state.error && <View style={[styles.notice, readingSurface]}><Text accessibilityRole="alert" style={{ color: colors.negative }}>{groups.state.unsupported ? groupCopy.unsupported : groups.state.error}</Text><MobileGroupAction label={groupCopy.refresh} colors={colors} onPress={() => groups.view?.setActive(true)} /></View>}
    {groupCreation && groups.view && <MobilePartnerGroupCreateSheet key={groups.view.api.ownerKey} view={groups.view} partners={catalog?.partners ?? []} colors={colors} locale={locale} storage={groupCreationStorage} receiptScope={groupReceiptScope}
      onClose={() => setGroupEntry(undefined)} onCreated={id => { if (groupEntry && groupMatches(groupEntry.selection)) {
        setGroupEntry({ selection: groupEntry.selection, groupId: id }); groupRoster?.refresh(groupEntry.selection.sourceKey);
      } }} />}
    {importFactory && <View style={styles.controls}><Action label={partnerImportMessages(locale).title} colors={colors}
      onPress={() => { const editor = importFactory(); if (editor?.api.ownerKey === transportRef.current?.ownerKey) setImportEditor(editor); else editor?.dispose(); }}
      disabled={!transport || status !== "ready" || openingId !== undefined} testID="partnerDirectory.import" /></View>}
    {importEditor && importEditor.api.ownerKey === transport?.ownerKey && importEditor.api.ownerKey === ownerKey && <MobilePartnerImportSheet
      key={`import:${ownerKey}`} editor={importEditor} colors={colors} locale={locale} onClose={() => { setImportEditor(undefined); load(); }}
      onSaved={receipt => {
        if (importEditor.api.ownerKey === ownerRef.current) openTask(receipt.partnerId, (current, signal) => current.openImported(receipt, signal));
      }} />}
    <MobilePartnerDeletionPanel transport={deletionTransport} colors={colors} locale={locale} onChanged={() => load()} />
    <MobilePartnerRestartPanel transport={restartTransport} colors={colors} locale={locale} onChanged={() => load()} />
    {catalog && <View style={[styles.summary, readingSurface]} accessibilityLabel={mobileMessage(locale, "partnerDirectory.summary", {
      active: catalog.directory.activeCount, archived: catalog.directory.archivedCount,
      errors: catalog.directory.errorCount
    })}>
      <Text style={[styles.summaryText, { color: colors.ink }]}>{mobileMessage(locale, "partnerDirectory.activeCount", { count: catalog.directory.activeCount })}</Text>
      <Text style={[styles.summaryText, { color: colors.muted }]}>{mobileMessage(locale, "partnerDirectory.archivedCount", { count: catalog.directory.archivedCount })}</Text>
      <Text style={[styles.summaryText, { color: catalog.directory.errorCount > 0 ? colors.negative : colors.muted }]}>
        {mobileMessage(locale, "partnerDirectory.errorCount", { count: catalog.directory.errorCount })}
      </Text>
    </View>}
    {(catalog || roster) && <View style={styles.controls}>
      <View accessibilityRole="radiogroup" style={[styles.segmented, readingSurface, { borderColor: colors.border }]}>
        {(["active", "archived"] as const).map((value) => <Pressable key={value} accessibilityRole="radio"
          accessibilityState={{ checked: lifecycle === value }} onPress={() => setLifecycle(value)}
          testID={`partnerDirectory.filter.${value}`}
          style={[styles.segment, lifecycle === value && { backgroundColor: colors.brandBackground }]}>
          <Text style={[styles.actionLabel, { color: colors.ink }]}>{mobileMessage(locale,
            value === "active" ? "partnerDirectory.active" : "partnerDirectory.archived")}</Text>
        </Pressable>)}
      </View>
      <View style={[styles.searchField, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      <TextInput accessibilityLabel={mobileMessage(locale, groupRoster ? "partnerGroups.search" : "partnerDirectory.search")} value={query}
        onChangeText={setQuery} autoCorrect={false} clearButtonMode="while-editing"
        placeholder={mobileMessage(locale, groupRoster ? "partnerGroups.search" : "partnerDirectory.search")}
        placeholderTextColor={colors.muted} testID="partnerDirectory.search"
        style={[styles.search, { color: colors.ink }]} />
      {query.length > 0 && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "common.clear")}
        onPress={() => setQuery("")} style={styles.clear} testID="partnerDirectory.clearSearch">
        <Text style={[styles.body, { color: colors.muted }]}>×</Text>
      </Pressable>}
      </View>
    </View>}
    {(currentOwner && state.error || actionError) && <View accessibilityRole="alert" style={[styles.notice, {
      borderColor: colors.negative, backgroundColor: colors.surface
    }]}>
      <Text style={[styles.body, { color: colors.negative }]}>{actionError ?? mobileMessage(locale,
        catalog ? "partnerDirectory.stale" : "partnerDirectory.error")}</Text>
    </View>}
    {!roster && status === "offline" && !catalog ? <View style={styles.center}>
      <Text style={[styles.body, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "partnerDirectory.offline")}</Text>
    </View> : !roster && status === "loading" ? <View style={styles.center}>
      <ActivityIndicator color={colors.accent} />
      <Text style={[styles.body, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "partnerDirectory.loading")}</Text>
    </View> : !roster && status === "error" ? <View style={styles.center}>
      <Text style={[styles.body, readingSurface, { color: colors.negative }]}>{mobileMessage(locale, "partnerDirectory.error")}</Text>
      <Action label={mobileMessage(locale, "common.retry")} colors={colors} onPress={load} />
    </View> : <FlatList data={entries} keyExtractor={entry => entry.kind === "partner" ? `partner:${entry.partner.partnerId}`
      : entry.kind === "group" ? `group:${entry.group.id}` : entry.kind === "source" ? `source:${entry.shard.source.key}`
        : `${entry.shard.source.key}:${entry.kind === "remote" ? entry.partner.partnerId : entry.kind === "source-group" ? `group:${entry.row.groupId}` : entry.row.partnerId}`}
      contentContainerStyle={[styles.list, entries.length === 0 && styles.emptyList]}
      keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
      refreshControl={<RefreshControl refreshing={state.refreshing || groups.state.refreshing || shards.some(shard => shard.refreshing) || groupShards.some(shard => shard.refreshing)}
        onRefresh={() => { load(); roster?.refresh(); groupRoster?.refresh(); void groups.view?.refresh(); }} tintColor={colors.accent} />}
      ListEmptyComponent={<View style={styles.center}><Text style={[styles.body, readingSurface, styles.emptyText, { color: colors.muted }]}>
        {mobileMessage(locale, emptyKey)}
      </Text>{!query.trim() && lifecycle === "active" && <Action label={mobileMessage(locale, "partnerCreation.create")}
        colors={colors} onPress={() => setCreation(true)} disabled={!creationTransport || creationTransport.ownerKey !== transport?.ownerKey}
        testID="partnerDirectory.emptyCreate" />}</View>}
      renderItem={({ item: entry, index }) => {
        if (entry.kind === "source") {
          const shard = entry.shard, live = roster?.transport(shard.source.key) !== undefined;
          const groupShard = groupShards.find(item => item.source.key === shard.source.key), groupLive = !!groupRoster?.transport(shard.source.key);
          const label = shard.status === "loading" ? mobileMessage(locale, "partnerDirectory.loading")
            : live ? mobileMessage(locale, "connections.state.connected")
              : shard.status === "error" ? mobileMessage(locale, shard.display.length ? "partnerDirectory.stale" : "partnerDirectory.error")
                : mobileMessage(locale, "common.offline");
          return <View style={[styles.sourceHeader, readingSurface]} testID={`partnerDirectory.source.${shard.source.profile.profileId}`}>
            <View style={styles.grow}><Text style={[styles.body, { color: colors.ink }]}>{shard.source.profile.displayName}</Text>
              <Text style={[styles.caption, { color: colors.muted }]}>{shard.source.profile.origin}</Text>
              <Text accessibilityRole={shard.error ? "alert" : undefined} style={[styles.caption, { color: shard.error ? colors.negative : colors.muted }]}>{label}</Text>
              {!live && shard.savedAt !== undefined && <Text style={[styles.caption, { color: colors.muted }]}>
                {mobileMessage(locale, "offline.saved")} · {formatTime(shard.savedAt, locale)}
              </Text>}
              {!live && shard.displayTotal > shard.display.length && <Text style={[styles.caption, { color: colors.muted }]}>
                {mobileMessage(locale, "partnerDirectory.cachedLimited", { shown: shard.display.length, total: shard.displayTotal })}
              </Text>}
              {!shard.refreshing && shard.display.length === 0 && <Text style={[styles.caption, { color: colors.muted }]}>
                {mobileMessage(locale, emptyKey)}
              </Text>}
              {groupShard && <Text accessibilityRole={groupShard.error ? "alert" : undefined} style={[styles.caption, { color: groupShard.error ? colors.negative : colors.muted }]}
                testID={`partnerGroups.sourceState.${shard.source.profile.profileId}`}>
                {mobileMessage(locale, groupShard.refreshing && !groupShard.display.length ? "partnerGroups.loading"
                  : groupLive ? groupShard.display.length ? "partnerGroups.online" : "partnerGroups.empty"
                    : groupShard.status === "error" ? "partnerGroups.failed" : "partnerGroups.offline")}
                {!groupLive && groupShard.savedAt !== undefined ? ` · ${formatTime(groupShard.savedAt, locale)}` : ""}
              </Text>}
              {groupShard && !groupLive && groupShard.displayTotal > groupShard.display.length && <Text style={[styles.caption, { color: colors.muted }]}>
                {mobileMessage(locale, "partnerDirectory.cachedLimited", { shown: groupShard.display.length, total: groupShard.displayTotal })}
              </Text>}
            </View>{shard.refreshing && <ActivityIndicator color={colors.muted} />}
            <View style={styles.sourceActions}><Action label={mobileMessage(locale, "common.retry")} colors={colors} disabled={!rosterActive || shard.refreshing}
              testID={`partnerDirectory.sourceRetry.${shard.source.profile.profileId}`} onPress={() => roster?.refresh(shard.source.key)} />
              {groupShard && <Action label={mobileMessage(locale, "partnerGroups.retry")} colors={colors} disabled={!rosterActive || groupShard.refreshing}
                testID={`partnerGroups.sourceRetry.${shard.source.profile.profileId}`} onPress={() => groupRoster?.refresh(shard.source.key)} />}
            </View>
          </View>;
        }
        if (entry.kind === "source-group") {
          const { shard, row } = entry, source = shard.source, live = !!groupRoster?.transport(source.key);
          const group = live ? shard.catalog?.groups.find(item => item.id === row.groupId) : undefined;
          const partners = source.current && catalog ? catalog.partners : shards.find(item => item.source.key === source.key)?.catalog?.partners ?? [];
          const cachedPartners = shards.find(item => item.source.key === source.key)?.display ?? [];
          const indicator = ordinaryGroupCount(row.unreadCount);
          const working = !!group?.speakers.length;
          const preview = live ? working ? groupCopy.replying : group?.openPlan ? groupCopy.plan : row.preview || row.members.map(member => member.name).join(" · ")
            : `${mobileMessage(locale, "common.offline")} · ${row.preview || row.members.map(member => member.name).join(" · ")}`;
          const disabled = !live || !rosterActive || sourceOpening !== undefined || !onOpenGroupSource || !group || group.deleting;
          const pinId = localPartnerGroupPinId(row.groupId), pins = sourcePins?.get(source.key);
          const pinned = !!pins?.has(pinId);
          const current = () => rosterActiveRef.current && !!groupRoster?.transport(source.key)
            && !!groupRoster.snapshot.find(item => item.source.key === source.key)?.catalog?.groups.some(item => item.id === row.groupId && !item.deleting);
          const pinProps = !disabled && pins ? pinActions.props(pinned, () => {
            if (current()) void setMobileGroupPinned(groupCreationStorage, source.key, pinId, !pinned, current)
              .catch(() => { if (current()) setActionError(groupCopy.unavailable); });
          }) : undefined;
          const avatarSource = groupRoster?.transport(source.key);
          const fallback = <View style={[styles.groupAvatars, !live && readingSurface && styles.unavailable]}>{row.members.slice(0, 4).map(member => {
            const partner = partners.find(item => item.partnerId === member.partnerId), cached = cachedPartners.find(item => item.partnerId === member.partnerId);
            return <View key={member.partnerId} style={styles.groupAvatar}><MobilePartnerAvatar closeUp preset={partner?.avatar ?? cached?.avatar} fallbackName={member.name} partner={partner} colors={colors} size={26} /></View>;
          })}</View>;
          return <MobilePartnerAvatarProvider transport={roster?.transport(source.key)?.avatar}>
            <Pressable {...pinProps} accessibilityRole="button" accessibilityLabel={`${row.name} · ${groupCopy.groups}${pinned ? ` · ${mobileMessage(locale, "common.pinned")}` : ""}${indicator ? ` · ${groupCopy.unread}` : ""}${!live ? ` · ${mobileMessage(locale, "common.offline")}` : ""}`}
              accessibilityHint={groupCountLabel(indicator, locale)} accessibilityState={{ disabled }} disabled={disabled} onPress={() => openGroupSource(source, row.groupId)}
              testID={`partnerGroups.sourceItem.${source.profile.profileId}.${row.groupId}`} style={[styles.row, readingSurface, !live && !readingSurface && styles.unavailable]}>
              <MobilePartnerGroupAvatar owner={avatarSource?.readAvatar ? avatarSource : undefined} groupKey={row.groupId} digest={group?.avatarSha256}
                read={signal => avatarSource!.readAvatar!(row.groupId, group!.avatarSha256!, signal)} fallback={fallback} />
              <View style={[styles.rowBody, { borderBottomWidth: index === entries.length - 1 ? 0 : StyleSheet.hairlineWidth, borderColor: colors.border }]}>
                <View style={styles.titleRow}><Text style={[styles.name, styles.grow, { color: colors.ink }]} numberOfLines={1}>{row.name}</Text>
                  {pinned && <Text style={{ color: colors.muted }}>{mobileMessage(locale, "common.pinned")}</Text>}
                  {sourceOpening === JSON.stringify([source.key, row.groupId]) ? <ActivityIndicator color={colors.muted} />
                    : <Text style={[styles.time, { color: colors.muted }]}>{working ? groupCopy.replying : formatTime(row.updatedAt, locale)}</Text>}</View>
                <View style={styles.previewRow}><Text style={[styles.preview, { color: colors.muted }]} numberOfLines={1}>{preview}</Text>
                  <MobileGroupCount indicator={indicator} colors={colors} locale={locale} /></View>
              </View>
            </Pressable>
          </MobilePartnerAvatarProvider>;
        }
        if (entry.kind === "cached") return <Pressable accessibilityRole="button" accessibilityLabel={`${entry.row.displayName} · ${mobileMessage(locale, "offline.saved")}`}
          accessibilityState={{ disabled: !readOfflineConversation || !entry.row.conversation || !rosterActive || !!sourceOpening }}
          disabled={!readOfflineConversation || !entry.row.conversation || !rosterActive || !!sourceOpening}
          onPress={() => openOfflineConversation(entry.shard.source, entry.row)}
          style={[styles.row, readingSurface ?? styles.unavailable]} testID={`partnerDirectory.cached.${entry.shard.source.profile.profileId}.${entry.row.partnerId}`}>
          <MobilePartnerAvatarProvider><View style={readingSurface && styles.unavailable}><MobilePartnerAvatar preset={entry.row.avatar} colors={colors} /></View></MobilePartnerAvatarProvider>
          <View style={styles.grow}><Text style={[styles.name, { color: colors.ink }]}>{entry.row.displayName}</Text>
            <Text style={[styles.preview, { color: colors.muted }]} numberOfLines={1}>{mobileMessage(locale, "common.offline")} · {entry.row.preview || mobileMessage(locale, "partnerDirectory.startChat")}</Text></View>
        </Pressable>;
        if (entry.kind === "remote") {
          const source = entry.shard.source, remote = roster?.transport(source.key), item = entry.partner;
          const preparing = remote !== undefined && item.lifecycle === "active" && item.initializationState !== "ready"
            && onOpenSourceInitialization !== undefined;
          return <MobilePartnerAvatarProvider transport={remote?.avatar}><View style={styles.managedRow} testID={`partnerDirectory.sourceItem.${source.profile.profileId}.${item.partnerId}`}>
            <View style={styles.grow}><PartnerRow partner={item} colors={colors} locale={locale} recoverable={preparing}
              pinProps={partnerPinProps(item, source.key)} online={remote !== undefined} observation={remote?.observation()} last={index === entries.length - 1}
              opening={sourceOpening === `${source.key}:${item.partnerId}`} onOpen={() => preparing
                ? openSourceInitialization(source, item) : openSource(source, item, "conversation")} /></View>
            <Action label={mobileMessage(locale, "settings.title")} colors={colors}
              disabled={!remote || sourceOpening !== undefined || item.lifecycle === "archived" || item.initializationState !== "ready"}
              testID={`partnerDirectory.sourceSettings.${source.profile.profileId}.${item.partnerId}`} onPress={() => openSource(source, item, "settings")} />
          </View></MobilePartnerAvatarProvider>;
        }
        if (entry.kind === "group") {
          const pinId = localPartnerGroupPinId(entry.group.id);
          const pinned = localGroupPins?.has(pinId) ?? false;
          return <MobilePartnerGroupRow group={entry.group} partners={catalog?.partners ?? []} colors={colors} locale={locale} api={groups.view?.api}
            pinned={pinned}
            onTogglePin={groupCreationStorage && groupSourceKey && localGroupPins ? () => {
              void setMobileGroupPinned(groupCreationStorage, groupSourceKey, pinId, !pinned).catch(() => setActionError(groupCopy.unavailable));
            } : undefined}
            disabled={!groups.view || groups.state.status !== "ready" || entry.group.deleting} onOpen={() => { const selection = localGroupSelection(entry.group.id); if (selection) setGroupEntry({ selection, groupId: entry.group.id }); }} />;
        }
        const item = entry.partner;
        const recoverable = item.lifecycle === "active" && item.initializationState !== "ready"
          && initializationTransport !== undefined && initializationTransport.ownerKey === transport?.ownerKey;
        return <View style={styles.managedRow}><View style={styles.grow}><PartnerRow partner={item} colors={colors} locale={locale} recoverable={recoverable}
          pinProps={transport ? partnerPinProps(item, shards.find(shard => shard.source.current)?.source.key, true) : undefined}
          online={transport !== undefined} observation={observation?.ownerKey === ownerKey ? observation : undefined}
          workingTransport={workingTransport?.ownerKey === ownerKey ? workingTransport : undefined}
          last={index === entries.length - 1} opening={openingId === item.partnerId} onOpen={() => {
            if (recoverable && transport) setInitialization({ ownerKey: transport.ownerKey, partnerId: item.partnerId });
            else openTask(item.partnerId, (current, signal) => current.open(item, signal));
          }} /></View>{onOpenSource && shards.find(shard => shard.source.current) && <Action label={mobileMessage(locale, "settings.title")} colors={colors}
            disabled={!transport || sourceOpening !== undefined || item.lifecycle === "archived" || item.initializationState !== "ready"}
            testID={`partnerDirectory.settings.${item.partnerId}`} onPress={() => openSource(shards.find(shard => shard.source.current)!.source, item, "settings")} />}
          {deletionTransport && deletionTransport.ownerKey === transport?.ownerKey && deletionTransport.ownerKey === ownerKey
            && <View style={styles.deleteAction}><Action label={mobileMessage(locale, "partnerDeletion.delete")} colors={colors}
              testID={`partnerDirectory.delete.${item.partnerId}`} disabled={openingId !== undefined}
              onPress={() => setDeletion({ ownerKey: deletionTransport.ownerKey, partner: item })} /></View>}
          {memoryFactory && item.initializationState === "ready" && item.canonicalSessionId && <View style={styles.deleteAction}>
            <Action label={partnerMemoryMessages(locale).title} colors={colors} disabled={openingId !== undefined || !transport}
              testID={`partnerDirectory.memory.${item.partnerId}`} onPress={() => setMemory(memoryFactory(item))} /></View>}
          {restartTransport && restartTransport.ownerKey === ownerKey && restartTransport.ownerKey === transport?.ownerKey
            && item.lifecycle === "active" && item.canonicalSessionId !== undefined
            && <View style={styles.deleteAction}><Action label={mobileMessage(locale, "partnerRestart.action")} colors={colors}
              testID={`partnerDirectory.restart.${item.partnerId}`} disabled={openingId !== undefined}
              onPress={() => setRestart({ ownerKey: restartTransport.ownerKey, partner: item })} /></View>}
          {resumeFactory && transport && item.lifecycle === "paused" && <View style={styles.deleteAction}>
            <Action label={partnerResumeMessages(locale).action} colors={colors} disabled={openingId !== undefined}
              testID={`partnerDirectory.resume.${item.partnerId}`} onPress={() => setResume(resumeFactory(item))} /></View>}</View>;
      }} />}
    {memory && memory.api.ownerKey === ownerKey && <MobilePartnerMemorySheet editor={memory} colors={colors} locale={locale} onClose={() => setMemory(undefined)} />}
    {resume && transport && resume.api.ownerKey === ownerKey && <MobilePartnerResumeSheet editor={resume} colors={colors} locale={locale}
      onClose={() => { setResume(undefined); load(); }} onChanged={load} />}
    {restart && restartTransport && restart.ownerKey === ownerKey && restart.ownerKey === restartTransport.ownerKey
      && restart.ownerKey === transport?.ownerKey && <MobilePartnerRestartSheet key={`${restart.ownerKey}:${restart.partner.partnerId}`}
        partner={restart.partner} transport={restartTransport} colors={colors} locale={locale}
        onClose={() => { setRestart(undefined); load(); }} onChanged={() => load()} />}
    <MobilePartnerCreateSheet visible={creation} transport={creationTransport?.ownerKey === transport?.ownerKey ? creationTransport : undefined}
      colors={colors} locale={locale} onClose={() => { setCreation(false); load(); }} onCreated={(partner) => {
        if (creationTransport && creationTransport.ownerKey === transportRef.current?.ownerKey && initializationTransport?.ownerKey === creationTransport.ownerKey) {
          setInitialization({ ownerKey: creationTransport.ownerKey, partnerId: partner.partnerId });
        }
      }} />
    {deletion && deletionTransport && deletion.ownerKey === ownerKey && deletion.ownerKey === deletionTransport.ownerKey
      && deletion.ownerKey === transport?.ownerKey && <MobilePartnerDeletionSheet key={`${deletion.ownerKey}:${deletion.partner.partnerId}`}
        partner={deletion.partner} transport={deletionTransport} colors={colors} locale={locale}
        onClose={() => { setDeletion(undefined); load(); }} onChanged={() => load()} />}
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, paddingTop: 12 },
  sourceHeader: { minHeight: 70, padding: 14, flexDirection: "row", alignItems: "center", gap: 10 },
  sourceActions: { gap: 8 },
  groupAvatars: { width: 54, height: 54, flexDirection: "row", flexWrap: "wrap" },
  groupAvatar: { width: 27, height: 27 },
  header: { minHeight: 54, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10, paddingHorizontal: 14 },
  headerActions: { flexDirection: "row", flexWrap: "wrap", gap: 10, paddingHorizontal: 14 },
  grow: { flex: 1, minWidth: 0 },
  title: { fontSize: 23, lineHeight: 29, fontWeight: "700" },
  name: { flexShrink: 1, fontSize: 18, lineHeight: 28, fontWeight: "500" },
  body: { fontSize: 15, lineHeight: 21 },
  caption: { fontSize: 12, lineHeight: 17 },
  action: { minHeight: 44, minWidth: 44, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 12,
    alignItems: "center", justifyContent: "center" },
  actionLabel: { fontSize: 14, lineHeight: 19, fontWeight: "600" },
  disabled: { opacity: 0.45 },
  summary: { flexDirection: "row", flexWrap: "wrap", gap: 12, paddingHorizontal: 14, paddingTop: 12 },
  summaryText: { fontSize: 13, lineHeight: 18, fontWeight: "600" },
  controls: { gap: 10, paddingHorizontal: 14, paddingVertical: 12 },
  segmented: { alignSelf: "flex-start", flexDirection: "row", borderWidth: 1, borderRadius: mobileRadius.control, overflow: "hidden" },
  segment: { minHeight: 44, justifyContent: "center", paddingHorizontal: 16 },
  searchField: { flexDirection: "row", alignItems: "center", minHeight: 44, borderWidth: 1, borderRadius: mobileRadius.control },
  search: { flex: 1, minWidth: 0, minHeight: 44, paddingHorizontal: 13, fontSize: 15 },
  clear: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  notice: { marginHorizontal: 14, marginBottom: 10, borderWidth: 1, borderRadius: mobileRadius.panel, padding: 10 },
  center: { flex: 1, minHeight: 180, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 },
  list: { paddingBottom: 28 },
  emptyList: { flexGrow: 1, justifyContent: "center" },
  emptyText: { textAlign: "center" },
  row: { height: 78, paddingLeft: 16, gap: 12, flexDirection: "row", alignItems: "center" },
  managedRow: { flexDirection: "row", alignItems: "center" },
  deleteAction: { paddingRight: 12 },
  avatar: { width: 44, height: 44 },
  presence: { position: "absolute", right: 0, bottom: 0, padding: 2, borderRadius: mobileRadius.pip },
  presenceDot: { width: 10, height: 10, borderRadius: mobileRadius.pip },
  rowBody: { flex: 1, minWidth: 0, alignSelf: "stretch", justifyContent: "center", paddingRight: 16 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 4, height: 28 },
  time: { fontSize: 13, lineHeight: 22, fontVariant: ["tabular-nums"] },
  previewRow: { flexDirection: "row", alignItems: "center", gap: 8, height: 26 },
  preview: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 26 },
  unavailable: { opacity: 0.68 },
  unread: { width: 10, height: 10, borderRadius: mobileRadius.pip }
});
