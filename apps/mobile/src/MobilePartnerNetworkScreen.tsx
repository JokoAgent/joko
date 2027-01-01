import * as Clipboard from "expo-clipboard";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, BackHandler, FlatList, Keyboard, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type FlatListProps } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { MobileKeyboardAvoidingView, useMobileKeyboardState } from "./MobileKeyboardAvoidingView";
import { AppState } from "./mobile-app-state";
import { firstUnreadReply, MobileNetworkViewport, readThreadEntry, roomPositionOwner, type MobileRoomPosition } from "./mobile-network-reading";
import { mobileNetworkMentionLayout } from "./mobile-network-mentions";
import { useMobileGroupVisibility } from "./use-mobile-group-visibility";
import { randomUUID } from "expo-crypto";
import { Code, ConnectError } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { createPartnerMemberSearch } from "@joko/contracts";
import * as pinyinSearch from "pinyin-pro";
import { mobileGroupAccessHint } from "./mobile-group-access";
import type { MobilePartnerNetworkApi } from "./mobile-partner-network";
import { MobilePartnerGroupAvatar, MobilePartnerGroupAvatarSettings } from "./MobilePartnerGroupAvatar";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { MobileImageLightbox } from "./MobileImageLightbox";
import { MobileActionSheet } from "./MobileActionSheet";
import { MobilePhotoLibrarySheet } from "./MobilePhotoLibrarySheet";
import type { MobilePhotoLibraryAsset } from "./mobile-photo-library";
import { useIncomingGroupDraft, type GroupShareStore } from "./use-incoming-group-draft";
import { acceptsNetworkShare, networkShareId } from "./mobile-network-share";
import { useMobileAnnotationBurn } from "./use-mobile-annotation-burn";
import { MOBILE_MAXIMUM_ATTACHMENTS } from "./mobile-attachments";
import { MobileComposerRichInput, type MobileComposerRichInputHandle } from "./MobileComposerRichInput";
import { plainTextMobileComposerDraft, replaceMobileComposerRange, type MobileComposerSelection } from "./mobile-composer-document";
import type { MobileNetworkFile, MobileNetworkPick, MobileNetworkSource } from "./mobile-network-attachments";
import { MobilePartnerNetworkInvite, MobilePartnerNetworkInviteSettings } from "./MobilePartnerNetworkInvite";
import { inspectMobileImageGalleryBytes, mobileImageGalleryPreviewUri } from "./mobile-image-gallery";
import { encodeMobileBase64 } from "./mobile-image-annotation";
import type { MobileComposerImageEditorSession } from "./mobile-composer-image-editor";
import { MobileCopyGroupMessage, MobileGroupQuoteAction, MobileGroupQuotes } from "./MobileGroupQuotes";
import { MobileMarkdownMessage } from "./MobileMarkdownMessage";
import type { MobilePartnerDirectoryProfile, MobilePartnerDirectoryTransport } from "./mobile-partner-directory";
import { useMobilePartnerNetworkFailures } from "./use-mobile-partner-network-failures";
import { mobileMessage } from "./mobile-messages";
import { federatedPartnerNetworkPinId, orderMobilePinnedGroups, setMobileGroupPinned, useMobileGroupPins } from "./mobile-partner-group-pins";
import { mobileRadius } from "./mobile-surface-style";
function NetworkText({ message, human, colors, locale, onQuote, ...props }: {
  message: contract.PartnerNetworkMessage; human: boolean; colors: MobilePartnersColors; locale: MobileSupportedLocale;
  ownerKey: string; messageId: string; answerStateKey: string; resolveGroupAttachment(href: string): (() => void) | undefined;
  onQuote?: (quote: contract.GroupQuote) => void;
}) {
  const text = contract.partnerNetworkMessageBody(message, locale);
  const { quotes, body } = human ? contract.parseGroupQuotes(text) : { quotes: [], body: text };
  return <>
    <MobileGroupQuotes quotes={quotes} colors={colors} locale={locale} />
    {!!body && <MobileMarkdownMessage text={body} colors={colors} locale={locale} {...props} />}
    {onQuote && <MobileGroupQuoteAction text={body} author={message.authorName} colors={colors} locale={locale} onQuote={onQuote} />}
  </>;
}

type MobileNetworkDraft = { quotes?: readonly contract.GroupQuote[]; alsoShare?: boolean; files: MobileNetworkFile[]; topicTitle?: string; text: string; quoteId: string; tracked: contract.NetworkTrackedMention[]; mentions: string[] };
const mobileNetworkDrafts = new Map<string, MobileNetworkDraft>();

function parkMobileNetworkDraft(key: string, draft: MobileNetworkDraft) {
  mobileNetworkDrafts.set(key, draft);
  while (mobileNetworkDrafts.size > 100) {
    const oldest = mobileNetworkDrafts.keys().next().value!;
    mobileNetworkDrafts.get(oldest)?.files.forEach(file => file.release());
    mobileNetworkDrafts.delete(oldest);
  }
}
type TimelineRow = contract.PartnerNetworkMessage | {
  id: string; sequence: bigint; failure: contract.PartnerNetworkFailureView;
};

function failureRowId(executionId: string, lease: bigint, source: string, thread: string) {
  return JSON.stringify([executionId, String(lease), source, thread]);
}
function alertRowId(row: contract.PartnerNetworkFailurePointer) {
  return failureRowId(row.executionId, row.lease, row.sourceMessageId, row.threadRootId);
}
function failureNotice(job: contract.PartnerNetworkExecution, room: contract.PartnerNetworkRoom | undefined, locale: string) {
  const member = room?.members.find(actor => actor.id === job.actorId);
  const actor = room && member ? contract.partnerNetworkActorName(member, room) : undefined;
  return [actor, contract.partnerNetworkFailureMessage(job.failureCode, locale)].filter(Boolean).join(" · ");
}

function MobileNetworkFailure({ job, room, locale, colors }: {
  job: contract.PartnerNetworkFailureView; room?: contract.PartnerNetworkRoom; locale: string; colors: MobilePartnersColors;
}) {
  const details = contract.partnerNetworkFailureDetails(job, room, locale);
  return <View style={[styles.notice, { backgroundColor: colors.surface }]}>
    <Text accessibilityLiveRegion="polite" style={{ color: colors.negative }}>{failureNotice(job, room, locale)}</Text>
    {details && <MobileNetworkDiagnostic details={details} colors={colors} key={details.text} />}
  </View>;
}

function MobileNetworkDiagnostic({ details, colors }: {
  details: NonNullable<ReturnType<typeof contract.partnerNetworkFailureDetails>>; colors: MobilePartnersColors;
}) {
  const [open, setOpen] = useState(false), [status, setStatus] = useState("");
  const copy = async () => {
    try { setStatus(await Clipboard.setStringAsync(details.text) ? details.copied : details.failed); }
    catch { setStatus(details.failed); }
  };
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={details.label} accessibilityState={{ expanded: open }}
      onPress={() => setOpen(value => !value)} style={[styles.button, { borderColor: colors.border }]}>
      <Text style={{ color: colors.accent }}>{details.label}</Text>
    </Pressable>
    {open && <>
      <Text selectable style={{ color: colors.ink }}>{details.text}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={details.copy} onPress={() => { void copy(); }}
        style={[styles.button, { borderColor: colors.border }]}><Text style={{ color: colors.accent }}>{details.copy}</Text></Pressable>
      {!!status && <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{status}</Text>}
    </>}
  </>;
}

function MobileHiddenGroups({ api, colors, m, refresh, foreground }: {
  api: MobilePartnerNetworkApi; colors: MobilePartnersColors; m: ReturnType<typeof contract.partnerNetworkMessages>;
  refresh(): void; foreground: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [, update] = useState(0);
  const groups = useMemo(() => new contract.HiddenPartnerNetworkGroups(api, randomUUID, () => update(value => value + 1), refresh), [api.ownerKey]);
  useLayoutEffect(() => {
    if (open && foreground) return groups.start();
  }, [open, foreground, groups]);
  const action = (label: string, press: () => void, disabled = false, name = label) =>
    <Pressable accessibilityRole="button" accessibilityLabel={name} accessibilityState={{ disabled }} disabled={disabled}
      style={[styles.button, { borderColor: colors.border, opacity: disabled ? 0.45 : 1 }]} onPress={press}>
      <Text style={{ color: colors.ink }}>{label}</Text>
    </Pressable>;
  return <>
    {action(m.hiddenGroups, () => setOpen(true), !foreground)}
    <Modal visible={open && foreground} animationType="slide" onRequestClose={() => setOpen(false)}>
      <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}>
        <View style={styles.header}>
          <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{m.hiddenGroups}</Text>
          {action(m.refresh, () => void groups.run(), groups.busy)}
          {action(m.close, () => setOpen(false))}
        </View>
        {groups.error && <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{m[groups.error]}</Text>}
        {groups.busy && <ActivityIndicator accessibilityLabel={m.loading} color={colors.accent} />}
        <FlatList<contract.PartnerNetworkRoom> data={groups.rooms} keyExtractor={federatedPartnerNetworkPinId}
          ListEmptyComponent={!groups.busy && !groups.error ? <Text style={[styles.notice, { color: colors.muted }]}>{m.hiddenEmpty}</Text> : null}
          renderItem={({ item }) => <View style={[styles.row, styles.roomRow, { borderColor: colors.border }]}>
            <Text style={[styles.title, { color: colors.ink }]}>{item.name}</Text>
            {action(m.restoreList, () => void groups.run(item), groups.busy, m.restoreList + " · " + item.name)}
          </View>} />
      </SafeAreaView>
    </Modal>
  </>;
}

export function MobilePartnerNetworkScreen({ api, directory, colors, locale, foreground, storage,
  initialShareId, onShareOpened, incomingDraftStore, notification, onNotificationOpened, onBack, onOpenTask }: {
  onOpenTask?(sessionId: string, ownerKey: string, signal: AbortSignal): Promise<void>;
  initialShareId?: string; onShareOpened?(): void; incomingDraftStore?: GroupShareStore;
  notification?: import("./mobile-network-alerts").MobileNetworkNotice; onNotificationOpened?(): void;
  api?: MobilePartnerNetworkApi; colors: MobilePartnersColors; locale: MobileSupportedLocale; foreground: boolean;
  directory?: MobilePartnerDirectoryTransport; storage: contract.PartnerNetworkOutboxStorage; onBack(): void;
}) {
  const keyboard = useMobileKeyboardState();
  const { bottom } = useSafeAreaInsets();
  const m = contract.partnerNetworkMessages(locale), [rooms, setRooms] = useState<contract.PartnerNetworkRoom[]>(), [selected, setSelected] = useState<contract.PartnerNetworkRoom>();
  const [localTasks, setLocalTasks] = useState<contract.PartnerNetworkLocalTask[]>([]);
  const [snapshot, setSnapshot] = useState<contract.PartnerNetworkSnapshot>(), [messages, setMessages] = useState<contract.PartnerNetworkMessage[]>([]), [error, setError] = useState<string>(), [denied, setDenied] = useState(false), [busy, setBusy] = useState(false), [draft, setDraft] = useState(""), [mentions, setMentions] = useState<string[]>([]), [members, setMembers] = useState(false), [history, setHistory] = useState(false), [image, setImage] = useState<MobileComposerImageEditorSession>();
  const [retained, setRetained] = useState<readonly contract.PartnerNetworkOutboxEntry[]>([]), [journalReady, setJournalReady] = useState(false);
  const [address, setAddress] = useState("");
  const [owned, setOwned] = useState<readonly MobilePartnerDirectoryProfile[]>([]);
  const [inviteOwner, setInviteOwner] = useState<string>();
  useLayoutEffect(() => {
    if (!foreground || denied || selected || inviteOwner !== api?.ownerKey) setInviteOwner(undefined);
  }, [foreground, denied, selected, inviteOwner, api?.ownerKey]);
  const [quoteId, setQuoteId] = useState("");
  const [topicTitle, setTopicTitle] = useState("");
  const [alsoShare, setAlsoShare] = useState(false);
  const [thread, setThread] = useState(""), [threadList, setThreadList] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [failureList, setFailureList] = useState(false);
  const unreadEntry = useRef<string | undefined>(undefined);
  const entryTarget = useRef<{ id: string; attempts: number; offset?: number; mentionSequence?: bigint; local?: boolean; edge?: number } | undefined>(undefined);
  const returnToMain = useRef<MobileRoomPosition | undefined>(undefined);
  const openedRead = useRef<bigint | undefined>(undefined);
  const reading = useRef<contract.PartnerNetworkReadingWindow | undefined>(undefined);
  const followAttempt = useRef<{ id: string; following: boolean; through: bigint } | undefined>(undefined);
  const [nicknames, setNicknames] = useState<Record<string, string>>({});
  const pendingPlans = useRef(new Map<string, contract.PlanPartnerNetworkRequest>());
  const trackedMentions = useRef<contract.NetworkTrackedMention[]>([]);
  const mentionSelection = useRef<{ start: number; end: number } | undefined>(undefined);
  const editor = useRef<MobileComposerRichInputHandle>(null);
  const [composerHeight, setComposerHeight] = useState(44);
  const [conversationHeight, setConversationHeight] = useState(0);
  const [aboveMentions, setAboveMentions] = useState(12);
  const [actionHeight, setActionHeight] = useState(44);
  const [caret, setCaret] = useState<number>();
  const [selection, setSelection] = useState<MobileComposerSelection>({ start: 0, end: 0 });
  const [memberQuery, setMemberQuery] = useState("");
  const apiRef = useRef(api), following = useRef(true), list = useRef<FlatList<TimelineRow>>(null), request = useRef<{ body: string; id: string } | undefined>(undefined), lastRead = useRef(new Map<string, bigint>()), pages = useRef<bigint[]>([]), draftVersion = useRef(0);
  const activeRead = useRef<{ signal: AbortSignal } | undefined>(undefined);
  const [visit, setVisit] = useState(0);
  const lifetime = useMemo(() => new AbortController(), [visit, api?.ownerKey]);
  const roomSignal = lifetime.signal;
  const viewport = useMemo(() => new MobileNetworkViewport(), [roomSignal]);
  const mentionSample = useRef<() => void>(() => {});
  const revealMeasured = useRef<() => boolean>(() => false);
  const [mentionJump, setMentionJump] = useState(0);
  const [highlight, setHighlight] = useState<{ id: string; signal: AbortSignal }>();
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(undefined), 2000);
    return () => clearTimeout(timer);
  }, [highlight]);
  const Cell = useMemo<FlatListProps<TimelineRow>["CellRendererComponent"]>(() =>
    function RoomCell({ item, style, onLayout, onFocusCapture, children }) {
      useLayoutEffect(() => () => { viewport.cells.delete(item.id); mentionSample.current(); }, [item.id]);
      // VirtualizedList passes its native focus handler through the cell wrapper.
      const cellProps = { style, onFocusCapture };
      return <View {...cellProps} onLayout={event => {
        if (!("failure" in item)) { viewport.cells.set(item.id, event.nativeEvent.layout); revealMeasured.current(); mentionSample.current(); }
        onLayout?.(event);
      }}>{children}</View>;
    }, [viewport]);
  const failureReads = useMemo(() => new contract.PartnerFailureReads(), [roomSignal]);
  useLayoutEffect(() => {
    setBusy(false);
    return () => lifetime.abort();
  }, [lifetime]);
  const [failureFocus, setFailureFocus] = useState<contract.PartnerNetworkFailurePointer>();
  const [visibleNotices, setVisibleNotices] = useState<readonly string[]>([]);
  const focusRetries = useRef(0);
  const mediaRequest = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    if (mediaRequest.current) {
      mediaRequest.current.abort();
      mediaRequest.current = undefined;
      setBusy(false);
    }
  }, [foreground, roomSignal]);
  apiRef.current = api;
  const journal = useMemo(() => api ? new contract.PartnerNetworkSendJournal(storage, api.ownerKey.replace(/:\d+$/u, "")) : undefined, [api?.ownerKey]);
  const deletedThread = !!thread && messages.some(row => row.id === thread && row.deleted);
  const room = denied ? undefined : snapshot?.room ?? selected, self = room?.members.find(actor => actor.id === room.selfId), admin = self?.state === "joined" && ["owner", "admin"].includes(self.role), canSend = self?.state === "joined" && room?.state === "active" && !!snapshot && !deletedThread;
  const target = room ? { roomId: room.id, joinId: room.joinId } : undefined;
  const [textDraft, setTextDraft] = useState<contract.PartnerNetworkTextDraft>();
  const textEdit = !roomSignal.aborted ? contract.currentPartnerNetworkTextDraft(textDraft, room, messages) : undefined;
  useEffect(() => { if (textDraft && !textEdit) setTextDraft(undefined); }, [textDraft, textEdit]);
  const [topicEdit, setTopicEdit] = useState<contract.PartnerNetworkTopicRename>();
  const [failedNotification, setFailedNotification] = useState<string>();
  const [profileDraft, setProfileDraft] = useState<contract.PartnerNetworkProfileEdit>();
  const profileEdit = members ? contract.currentPartnerNetworkProfileEdit(profileDraft, room) : undefined;
  useEffect(() => { if (profileDraft && !profileEdit) setProfileDraft(undefined); }, [profileDraft, profileEdit]);
  const profileFields = profileEdit?.profile ?? room;
  const profileChanged = !!profileEdit && profileEdit.expectedRevision !== room?.revision;
  const canEditProfile = !!admin && !busy && !profileChanged && room?.availability === "available" && room.state !== "dissolved";
  const editProfile = (change: Partial<contract.PartnerNetworkProfileFields>) => {
    if (room && canEditProfile) setProfileDraft(contract.editPartnerNetworkProfile(room, profileEdit, change, randomUUID()));
  };
  const rename = foreground && !roomSignal.aborted ? contract.currentPartnerNetworkTopicRename(topicEdit, room, messages) : undefined;
  const renamedTitle = contract.partnerNetworkTopicTitle(rename?.draft ?? "");
  useEffect(() => { if (topicEdit && !rename) setTopicEdit(undefined); }, [topicEdit, rename]);
  useEffect(() => { setTopicEdit(undefined); setTextDraft(undefined); }, [roomSignal]);
  const [, refreshReactions] = useState(0), [reactionPicker, setReactionPicker] = useState("");
  const recentScope = api?.ownerKey.replace(/:\d+$/u, "");
  const pins = useMobileGroupPins(storage, recentScope);
  const recents = useMemo(() => recentScope ? new contract.PartnerReactionRecents(storage, recentScope, () => refreshReactions(value => value + 1)) : undefined, [storage, recentScope]);
  const [fullPicker, setFullPicker] = useState(false);
  useEffect(() => { setFullPicker(false); if (reactionPicker) void recents?.load(); }, [reactionPicker, recents]);
  const reactions = useMemo(() => new contract.PartnerNetworkReactions(room?.selfId ?? "", randomUUID, () => refreshReactions(value => value + 1), recents),
    [api?.ownerKey, room?.id, room?.joinId, room?.selfId, recents]);
  const reactionOwner = useRef({ api, foreground, canSend }); reactionOwner.current = { api, foreground, canSend };
  useEffect(() => reactions.reconcile(messages), [messages, reactions]);
  const denyAccess = () => {
    if (roomSignal.aborted) return;
    // Keep the original route and local draft for a verified retry. The
    // directory copy of this room must not stand in for the rejected detail.
    lifetime.abort();
    activeRead.current = undefined;
    pages.current = []; reading.current = undefined; unreadEntry.current = undefined; entryTarget.current = undefined;
    openedRead.current = undefined; returnToMain.current = undefined;
    lastRead.current.clear();
    setVisit(previous => previous + 1);
    setDenied(true); setError(m.denied); setRooms(undefined); setSnapshot(undefined); setMessages([]);
    setMembers(false); setOwned([]); setNicknames({}); setImage(undefined); setThreadList(false); setReactionPicker("");
    setFailureFocus(undefined); setVisibleNotices([]);
  };
  const failures = useMobilePartnerNetworkFailures(api, target, messages, foreground, denyAccess);
  const mentionMembers = room?.members.filter(actor => actor.state === "joined" && actor.id !== room.selfId).map(actor => ({ actorId: actor.id, name: contract.partnerNetworkActorName(actor, room), displayName: actor.name, nickname: actor.nickname })) ?? [];
  if (room?.assistantId) mentionMembers.unshift({ actorId: room.assistantId, name: "Joko", displayName: "Joko", nickname: "" });
  const mentionInput = { members: mentionMembers, allLabels: [m.everyone, "all", "everyone", "所有人"], allPartnerLabels: [m.allPartners, "All companions", "所有伙伴"], tracked: trackedMentions.current };
  const mentionQuery = caret === undefined ? null : contract.findNetworkMentionQuery(draft, caret, [
    ...mentionMembers, ...(room?.allowMentionAllPartners ? [{ name: m.allPartners }] : [])
  ]);
  const searchMentions = useMemo(() => room ? contract.createNetworkMentionSearch(pinyinSearch, {
    room, thread, messages, quoteId, executions: snapshot?.executions
  }, { everyone: m.everyone, allPartners: m.allPartners }) : undefined,
  [room, thread, messages, quoteId, snapshot?.executions, m.everyone, m.allPartners]);
  const mentionOptions = useMemo(() => searchMentions?.(mentionQuery?.query ?? "") ?? [], [searchMentions, mentionQuery?.query]);
  const firstMention = mentionQuery ? mentionOptions[0] : undefined;
  const firstMentionKey = firstMention?.kind === "member" ? "actor:" + firstMention.actorId : firstMention?.kind;
  const pickerLayout = mobileNetworkMentionLayout(conversationHeight, aboveMentions, actionHeight, composerHeight,
    keyboard.visible, mentionQuery ? mentionOptions.length : 0);
  const searchMembers = useMemo(() => createPartnerMemberSearch(pinyinSearch, room?.members.filter(actor => actor.state === "joined") ?? [],
    actor => contract.partnerNetworkActorName(actor, room!)), [room]);
  const visibleMembers = members && room ? contract.orderPartnerNetworkMembers(searchMembers(memberQuery), room.selfId) : [];
  // The keyed presentation survives a native picker while its RPC epoch rotates.
  const owner = useRef(recentScope);
  if (recentScope) owner.current = recentScope;
  const draftKey = selected && owner.current ? JSON.stringify([owner.current, selected.hostServerId, selected.id, selected.joinId, selected.selfId, thread]) : undefined;
  const [files, setFiles] = useState<MobileNetworkFile[]>([]);
  const [quotes, setQuotes] = useState<readonly contract.GroupQuote[]>([]);
  const outgoing = contract.formatGroupQuotes(quotes, draft);
  const activeDraftKey = useRef<string | undefined>(undefined);
  const activeDraft = useRef<MobileNetworkDraft>({ files: [], text: "", quoteId: "", mentions: [], tracked: [] });
  activeDraft.current = { quotes, alsoShare, topicTitle, files, text: draft, quoteId, mentions, tracked: trackedMentions.current };
  useLayoutEffect(() => {
    if (activeDraftKey.current === draftKey) return;
    const restored = draftKey ? mobileNetworkDrafts.get(draftKey) : undefined;
    if (draftKey) mobileNetworkDrafts.delete(draftKey);
    if (activeDraftKey.current) parkMobileNetworkDraft(activeDraftKey.current, activeDraft.current);
    activeDraftKey.current = draftKey;
    const end = restored?.text.length ?? 0;
    setSelection({ start: end, end }); setCaret(undefined); setComposerHeight(44);
    setQuotes(restored?.quotes ?? []);
    setAlsoShare(restored?.alsoShare ?? false);
    setTopicTitle(restored?.topicTitle ?? ""); setDraft(restored?.text ?? ""); setQuoteId(restored?.quoteId ?? "");
    setMentions(restored?.mentions ?? []); setFiles(restored?.files ?? []);
    trackedMentions.current = restored?.tracked ?? []; mentionSelection.current = undefined; request.current = undefined;
  }, [draftKey]);
  useLayoutEffect(() => () => { if (activeDraftKey.current) parkMobileNetworkDraft(activeDraftKey.current, activeDraft.current); }, []);
  const updateText = (value: string) => {
    draftVersion.current++;
    setDraft(value); setMentions(contract.resolveNetworkMentions(value, { ...mentionInput, tracked: trackedMentions.current }).actorIds);
  };
  const position = (next: MobileComposerSelection) => {
    mentionSelection.current = next;
    setSelection(next);
    setCaret(next.start === next.end ? next.end : undefined);
  };
  const editDraft = (value: string, next: MobileComposerSelection, selection = mentionSelection.current) => {
    trackedMentions.current = contract.retainNetworkTrackedMentions(draft, value, { ...mentionInput, tracked: trackedMentions.current,
      editStart: selection?.start, editEnd: selection?.end });
    position({ start: Math.min(value.length, next.start), end: Math.min(value.length, next.end) });
    updateText(value);
  };
  const applyMention = (next: ReturnType<typeof contract.pickNetworkMention>) => {
    if (next.text.length > 8000) return;
    trackedMentions.current = next.tracked; updateText(next.text);
    position({ start: next.caret, end: next.caret }); editor.current?.focus();
  };
  const pickMention = (actorId?: string, audience = m.everyone, append = false) => {
    const label = actorId ? mentionMembers.find(member => member.actorId === actorId)?.name : audience;
    if (!foreground || !canSend || busy || !label) return;
    const range = !append && mentionQuery && caret !== undefined ? { start: mentionQuery.start, end: caret } : undefined;
    applyMention(contract.pickNetworkMention(draft, range, label, actorId, { ...mentionInput, tracked: trackedMentions.current }));
  };
  const quoteMessage = (item: contract.PartnerNetworkMessage) => {
    if (!foreground || !canSend || busy || topic.blocked || topic.post || thread && !room?.supportsTopicReplyRules || item.deleted) return;
    const next = contract.quoteNetworkAuthor(draft, trackedMentions.current, mentionMembers.find(member => member.actorId === item.authorId));
    if (next && next.text.length > 8000) return;
    draftVersion.current++;
    setQuoteId(item.id);
    if (next) applyMention(next);
  };
  const failure = (reason: unknown) => reason instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(reason.code) ? m.denied : m.unavailable;
  const selectRoom = (next?: contract.PartnerNetworkRoom, rootId = "", focus?: contract.PartnerNetworkFailurePointer, replyId?: string, mentionSequence?: bigint) => {
    if (roomSignal.aborted) return;
    const owner = api && next ? roomPositionOwner(api.ownerKey, next) : undefined;
    const restore = thread && !rootId && owner && owner === returnToMain.current?.owner && !focus && !replyId
      ? returnToMain.current : undefined;
    if (rootId && !thread && owner && room && api && owner === roomPositionOwner(api.ownerKey, room)) {
      returnToMain.current = { owner, ...viewport.anchor(rootId), reading: reading.current, pages: [...pages.current],
        unread: unreadEntry.current, opened: openedRead.current };
    } else if (!rootId) returnToMain.current = undefined;
    lifetime.abort();
    setVisit(previous => previous + 1);
    activeRead.current = undefined;
    pages.current = []; reading.current = undefined; unreadEntry.current = undefined; entryTarget.current = undefined;
    openedRead.current = undefined; followAttempt.current = undefined; setThread(rootId); setThreadList(false); setFailureList(false);
    lastRead.current.clear();
    following.current = !focus && !replyId;
    if (replyId) entryTarget.current = { id: replyId, attempts: 0, mentionSequence };
    if (mentionSequence) reading.current = { after: [mentionSequence - 1n] };
    if (restore) {
      reading.current = restore.reading; pages.current = restore.pages;
      unreadEntry.current = restore.unread; openedRead.current = restore.opened;
      following.current = false;
      entryTarget.current = { id: restore.id, offset: restore.offset, attempts: 0 };
    }
    setVisibleNotices([]); setFailureFocus(focus); focusRetries.current = 0;
    setBusy(false); setError(undefined); setFailedNotification(undefined); setDenied(false); setMembers(false); setImage(undefined); setNicknames({}); setOwned([]);
    setCaret(undefined); setMemberQuery("");
    setReactionPicker("");
    setSnapshot(undefined); setMessages([]); setSelected(next); setLocalTasks([]); setTasksOpen(false);
  };
  const back = () => {
    if (thread && room) selectRoom(room);
    else if (selected) selectRoom();
    else onBack();
  };
  useEffect(() => {
    if (!foreground || !selected) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else back();
      return true;
    });
    return () => subscription.remove();
  }, [foreground, selected, thread, room, lifetime]);
  const load = async (older = false, signal = roomSignal, move: contract.PartnerNetworkReadingMove = "refresh") => {
    const current = apiRef.current; if (!current || signal.aborted || roomSignal.aborted) return;
    const flight = { signal };
    activeRead.current = flight;
    try {
      if (!selected) {
        const response = await current.listPartnerNetwork({}, { signal });
        if (!signal.aborted && activeRead.current === flight) {
          setRooms(response.rooms.map(contract.partnerNetworkDirectoryRoom)); setError(undefined); setDenied(false);
        }
        return;
      }
      const key = { roomId: selected.id, joinId: selected.joinId }, before = older ? messages.find(message => message.threadRootId === thread)?.sequence : undefined;
      const response = await contract.readPartnerNetworkWindow(page => current.getPartnerNetwork({ ...key, threadRootId: thread, ...page }, { signal }),
        reading.current, move, !thread && !failureFocus, before, thread);
      if (signal.aborted || activeRead.current !== flight || !response.snapshot?.room) return;
      if (response.snapshot.room.availability === "denied") return denyAccess();
      const startThread = thread && !older && !reading.current && move === "refresh" && !failureFocus && !entryTarget.current;
      const isCurrent = () => !signal.aborted && !roomSignal.aborted && activeRead.current === flight;
      const readBefore = (beforeSequence: bigint) => current.getPartnerNetwork({ ...key, beforeSequence, threadRootId: thread }, { signal });
      if ((thread || entryTarget.current?.offset !== undefined)
        && roomPositionOwner("", selected) !== roomPositionOwner("", response.snapshot.room)) return denyAccess();
      const entry = startThread ? await readThreadEntry(response.snapshot, thread, readBefore, isCurrent) : undefined;
      if (!isCurrent()) return;
      if (entry?.denied) return denyAccess();
      const prior = entry?.prior ?? (older || move === "latest" ? [] : await Promise.all(pages.current.map(readBefore)));
      if (signal.aborted || activeRead.current !== flight) return;
      if (prior.some(page => !page.snapshot?.room || page.snapshot.room.availability === "denied"
        || roomPositionOwner("", page.snapshot.room) !== roomPositionOwner("", response.snapshot!.room!))) return denyAccess();
      if (failureReads.supersedes(response.snapshot.room)) return;
      if (!reading.current && !thread && !failureFocus && !entryTarget.current) {
        unreadEntry.current = contract.partnerNetworkUnreadEntry(response.snapshot);
        if (unreadEntry.current) { following.current = false; entryTarget.current = { id: unreadEntry.current, attempts: 0 }; }
      }
      if (move === "latest") { entryTarget.current = undefined; viewport.held = false; pages.current = []; following.current = true; }
      if (!reading.current && response.window?.after.length || move === "next") following.current = false;
      reading.current = response.window;
      if (openedRead.current === undefined) openedRead.current = thread ? response.snapshot.threadReadSequence : response.snapshot.room.readSequence;
      if (before && !pages.current.includes(before)) pages.current.push(before);
      const rows = [...response.snapshot.messages, ...prior.flatMap(page => page.snapshot?.messages ?? [])];
      if (entry) {
        pages.current = entry.cursors;
        const first = firstUnreadReply([...rows].sort((a, b) => a.sequence < b.sequence ? -1 : 1),
          thread, response.snapshot.room.selfId, response.snapshot.threadReadSequence ?? 0n);
        if (first && response.snapshot.threadReadSequence !== undefined) {
          entryTarget.current = { id: first.id, attempts: 0 };
          following.current = false;
        }
      }
      if (entryTarget.current && !entryTarget.current.attempts) {
        viewport.held = true;
        const anchor = entryTarget.current;
        if (!thread && anchor.offset !== undefined && !rows.some(row => row.id === anchor.id)) entryTarget.current = undefined;
      }
      const plans = contract.mergePartnerNetworkPlans([
        ...(older ? snapshot?.plans ?? [] : []), ...response.snapshot.plans, ...prior.flatMap(page => page.snapshot?.plans ?? [])
      ]);
      setLocalTasks(response.localTasks ?? []);
      setSnapshot(create(contract.PartnerNetworkSnapshotSchema, { ...response.snapshot, plans, hasMore: prior.at(-1)?.snapshot?.hasMore ?? response.snapshot.hasMore }));
      setMessages(previous => [...new Map([...older ? previous : [], ...rows].map(row => [row.id, row])).values()].sort((a, b) => a.sequence < b.sequence ? -1 : 1));
      setError(undefined); setDenied(false); await journal?.displayed(new Set(rows.map(row => row.id)), key);
      if (!signal.aborted && !roomSignal.aborted && activeRead.current === flight) setRetained(journal?.list() ?? []);
    } catch (reason) {
      if (signal.aborted || activeRead.current !== flight) return;
      if (reason instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(reason.code)) denyAccess();
      else setError(failure(reason));
    }
    finally { if (activeRead.current === flight) activeRead.current = undefined; }
  };
  useEffect(() => { let active = true; setJournalReady(false); void journal?.initialize().then(entries => { if (active) { setRetained(entries); setJournalReady(true); } }).catch(() => { if (active) setError(m.unavailable); });
    return () => { active = false; }; }, [journal]);
  useEffect(() => { if (!members || !foreground || !directory) return; const scope = new AbortController();
    void directory.list(scope.signal).then(result => { if (!scope.signal.aborted) setOwned(result.partners); }).catch(() => { if (!scope.signal.aborted) setOwned([]); });
    return () => scope.abort(); }, [members, foreground, directory?.ownerKey]);
  const selectedPollingStopped = denied || !!selected && (
    room?.state === "dissolved"
    || room?.state === "archived"
    || (room?.state !== undefined && room.state !== "active")
    || (self?.state !== undefined && self.state !== "joined")
  );
  useEffect(() => {
    if (!foreground || !api) return;
    const scope = new AbortController();
    const refresh = () => { if (!activeRead.current || activeRead.current.signal.aborted) void load(false, scope.signal); };
    if (!selectedPollingStopped) {
      refresh();
      const timer = setInterval(refresh, selected ? 2_000 : 5_000);
      return () => { scope.abort(); clearInterval(timer); };
    }
    if (!snapshot && !denied) refresh();
    return () => scope.abort();
  }, [api?.ownerKey, roomSignal, foreground, Boolean(selected), selectedPollingStopped]);
  const action = async (command: string | contract.PartnerNetworkDeletion | contract.PartnerNetworkEditRequest, actorId = "", value = "", guestRequests?: Omit<contract.PartnerNetworkGuestRequests, "$typeName">,
    avatar?: { value: contract.PartnerGroupAvatarSelection["value"]; signal: AbortSignal }) => {
    if (!api || !target || !room || busy || roomSignal.aborted) return;
    const type = typeof command === "string" ? command : command.action;
    const preference = type === "notifications" ? contract.networkNotificationChange(room, value) : undefined;
    if (type === "notifications" && !preference) return;
    if (preference) setFailedNotification(undefined);
    const profileChange = type === "update-profile" ? profileEdit : undefined;
    if (type === "update-profile" && (!profileChange || !profileChange.profile.name.trim() || profileChange.expectedRevision !== room.revision)) return;
    const edit = type === "rename-topic" ? rename : undefined;
    if (type === "rename-topic" && (!edit || !renamedTitle || renamedTitle === edit.original)) return;
    setBusy(true);
    const signal = avatar ? AbortSignal.any([roomSignal, avatar.signal]) : roomSignal;
    try { const response = await api.managePartnerNetwork({ ...target, operationId: randomUUID(), expectedRevision: room.revision, action: type, actorId, value, guestRequests,
      ...preference, ...(typeof command !== "string" && command),
      ...(profileChange && { profile: profileChange.profile, expectedRevision: profileChange.expectedRevision, operationId: profileChange.operationId }),
      avatarSelection: avatar ? { value: avatar.value } : undefined, ...(["continue", "stop"].includes(type) ? { threadRootId: thread } : {}),
      ...(edit ? { threadRootId: edit.threadRootId, operationId: edit.operationId, expectedRevision: edit.expectedRevision, value: renamedTitle } : {}) }, { signal });
      if (preference && response.room?.notifications?.mode !== value) throw new Error();
      if (!roomSignal.aborted && response.room) {
        if (type === "edit-message") setTextDraft(current => current?.attempt === command ? undefined : current);
        if (profileChange) setProfileDraft(current => current === profileChange ? undefined : current);
        if (edit) setTopicEdit(undefined);
        if (["leave", "remove-list", "archive", "dissolve"].includes(type)) {
          void setMobileGroupPinned(storage, recentScope, federatedPartnerNetworkPinId(room), false).catch(() => undefined);
        }
        if (["leave", "remove-list", "archive"].includes(type)) selectRoom();
        else {
          const updated = response.room;
          setSelected(previous => previous && contract.olderPartnerRoom(updated, previous) ? previous : updated);
          setSnapshot(previous => previous?.room && !contract.olderPartnerRoom(updated, previous.room) ? { ...previous, room: updated } : previous);
          await load();
        }
      } }
    catch (reason) {
      if (avatar) throw reason;
      if (!signal.aborted) {
        if (preference) {
          await load();
          if (!signal.aborted) setFailedNotification(value);
          return;
        }
        if (edit && contract.partnerMutationWasRejected(reason)) setTopicEdit(undefined);
        if (type === "edit-message" && contract.partnerMutationWasRejected(reason)) await load();
        setError(failure(reason));
      }
    } finally { if (!roomSignal.aborted) setBusy(false); }
  };
  const confirm = (type: string, actorId = "", value = "", warning = m.destructive) => Alert.alert(m.settings, warning, [{ text: m.cancel, style: "cancel" }, { text: m.confirm, style: "destructive", onPress: () => { void action(type, actorId, value); } }]);
  const actPlan = async (action: string, plan: contract.PartnerNetworkPlan, position = 0, actorId = "") => {
    if (!api || !target || !draftKey || busy || !canSend || roomSignal.aborted) return;
    const original = pendingPlans.current.get(draftKey);
    if (original && (original.planId !== plan.id || original.action !== action || original.position !== position || original.actorId !== actorId)) return;
    const input = original ?? create(contract.PlanPartnerNetworkRequestSchema, { ...target, operationId: randomUUID(),
      action, planId: plan.id, expectedRevision: plan.revision, position, actorId });
    pendingPlans.current.set(draftKey, input);
    setBusy(true); setError(undefined);
    try { await api.planPartnerNetwork(input, { signal: roomSignal }); if (!roomSignal.aborted) { pendingPlans.current.delete(draftKey); await load(); } }
    catch (reason) { if (!roomSignal.aborted) { if (contract.partnerMutationWasRejected(reason)) pendingPlans.current.delete(draftKey); setError(failure(reason)); } } finally { if (!roomSignal.aborted) setBusy(false); }
  };
  const topic = contract.partnerNetworkTopicAccess(room, thread, messages.find(item => item.id === thread));
  const title = topic.post ? contract.partnerNetworkTopicTitle(topicTitle) : "";
  const [sendDelay, setSendDelay] = useState(0);
  useEffect(() => contract.observePartnerNetworkCooldown(topic.until, setSendDelay), [topic.until]);
  const picker = api?.attachmentPicker;
  useEffect(() => {
    if (!notification || !foreground || roomSignal.aborted) return;
    onNotificationOpened?.();
    if (notification.ownerKey !== api?.ownerKey) { setError(m.unavailable); return; }
    const { position, room: original } = notification;
    selectRoom(original, position.threadRootId, undefined, position.messageId, position.sequence);
  }, [notification, foreground, api?.ownerKey]);
  useEffect(() => {
    if (!initialShareId || !picker || !rooms || !foreground) return;
    onShareOpened?.();
    if (selected) return;
    const matches = rooms.filter(row => acceptsNetworkShare(row) && networkShareId(picker.shareOwner, row) === initialShareId);
    if (matches.length === 1) selectRoom(matches[0]);
    else setError(m.unavailable);
  }, [initialShareId, rooms, foreground, picker?.profileId, selected]);
  const [chooseSource, setChooseSource] = useState(false), [photos, setPhotos] = useState(false);
  const [picking, setPicking] = useState(false);
  const addQuote = draftKey && foreground && canSend && !topic.blocked && !busy && !picking ? (quote: contract.GroupQuote) => {
    if (activeDraftKey.current !== draftKey || roomSignal.aborted || !reactionOwner.current.canSend) return;
    draftVersion.current++;
    setQuotes(current => [...current, quote]);
  } : undefined;
  const [editing, setEditing] = useState<{ file: MobileNetworkFile; session: MobileComposerImageEditorSession }>();
  const { burnIn, host: burnHost } = useMobileAnnotationBurn();
  const pickLifetime = useMemo(() => new AbortController(), [visit, draftKey]);
  const pendingPick = useRef<AbortSignal | undefined>(undefined);
  const document = useMemo(() => plainTextMobileComposerDraft(draft), [draft, draftKey, visit]);
  const currentDocument = useRef(document); currentDocument.current = document;
  const paste = useRef<{ document: typeof document; count: number } | undefined>(undefined);
  const cancelPaste = (source: typeof document) => {
    if (paste.current?.document !== source) return;
    paste.current = undefined; setPicking(false);
  };
  useLayoutEffect(() => {
    pendingPick.current = undefined; paste.current = undefined;
    setPicking(false); setChooseSource(false); setPhotos(false); setEditing(undefined);
    return () => pickLifetime.abort();
  }, [pickLifetime]);
  useLayoutEffect(() => { setEditing(undefined); }, [roomSignal]);
  useLayoutEffect(() => {
    if (paste.current && (!canSend || !foreground || paste.current.document !== document)) cancelPaste(paste.current.document);
  }, [canSend, foreground, document]);
  const pick = async (source: MobileNetworkPick, assets?: readonly MobilePhotoLibraryAsset[]) => {
    const signal = pickLifetime.signal;
    if (!picker || !canSend || !foreground || busy || paste.current || pendingPick.current || signal.aborted || files.length >= MOBILE_MAXIMUM_ATTACHMENTS) return;
    pendingPick.current = signal;
    setPicking(true); setError(undefined);
    try {
      if (source === "photos" && !assets && await picker.photoLibrary.directlyBrowsable()) {
        if (!signal.aborted) setPhotos(true);
        return;
      }
      signal.throwIfAborted();
      const incoming = await picker.pick(source, files.map(file => file.source), signal, assets);
      if (signal.aborted || !reactionOwner.current.canSend || activeDraftKey.current !== draftKey
        || typeof source !== "string" && currentDocument.current !== document) {
        incoming.forEach(file => file.release()); return;
      }
      if (incoming.length) { draftVersion.current++; setFiles(current => [...current, ...incoming]); }
      setPhotos(false);
    } catch (reason) {
      if (!signal.aborted) setError(typeof source !== "string" || source === "paste" ? mobileMessage(locale, "composer.rich.imagePasteFailed") : failure(reason));
    } finally { if (pendingPick.current === signal) { pendingPick.current = undefined; setPicking(false); } }
  };
  const editImage = async (file: MobileNetworkFile) => {
    if (!foreground || !canSend || busy || picking || roomSignal.aborted) return;
    setBusy(true); setError(undefined);
    try {
      const session = await file.preview(roomSignal);
      if (!roomSignal.aborted) setEditing({ file, session });
    } catch (reason) { if (!roomSignal.aborted) setError(failure(reason)); }
    finally { if (!roomSignal.aborted) setBusy(false); }
  };
  const sendFlight = useRef<AbortSignal | undefined>(undefined);
  const shareGroupId = picker?.profileId && !thread && snapshot?.room && acceptsNetworkShare(snapshot.room)
    && selected && networkShareId(picker.shareOwner, selected) === networkShareId(picker.shareOwner, snapshot.room)
      ? networkShareId(picker.shareOwner, snapshot.room) : undefined;
  const shareNotice = useIncomingGroupDraft(incomingDraftStore, picker?.profileId, shareGroupId,
    foreground && canSend && !busy && !picking && !roomSignal.aborted, files.map(file => file.source), incoming => {
      if (!picker || roomSignal.aborted || activeDraftKey.current !== draftKey) throw new Error("Group owner changed.");
      const additions = incoming.files.map(file => picker.adopt(file, roomSignal));
      if (incoming.text) {
        const next = [draft, incoming.text].filter(Boolean).join("\n\n");
        updateText(next);
        position({ start: next.length, end: next.length });
      }
      if (additions.length) { draftVersion.current++; setFiles(current => [...current, ...additions]); }
    }, locale);
  const shareEnabled = !!thread && room?.chatMode !== "topic";
  const postShare = async (operationId: string, messageId: string, cancel = false) => {
    if (!api || !target || !foreground || !canSend || !journal || !journalReady || roomSignal.aborted) return;
    const entry = journal.list().find(row => row.request.operationId === operationId);
    if (!entry?.shareToMain || entry.messageId !== messageId || entry.request.roomId !== target.roomId
      || entry.request.joinId !== target.joinId || entry.request.threadRootId !== thread) return;
    if (!cancel) {
      if (!shareEnabled) throw new Error("Sharing is unavailable for this conversation.");
      await api.managePartnerNetwork({ ...target, operationId: `thread-share:${messageId}`, action: "share-thread",
        value: messageId }, { signal: roomSignal });
    }
    await journal.finishShare(operationId, messageId);
    if (!roomSignal.aborted) setRetained(journal.list());
  };
  const shareReply = async (messageId: string, operationId?: string, cancel = false) => {
    if (!api || !target || !foreground || !canSend || !journal || !journalReady || !thread || (!shareEnabled && !cancel)
      || busy || roomSignal.aborted || sendFlight.current === roomSignal) return;
    sendFlight.current = roomSignal;
    setBusy(true); setError(undefined);
    try {
      const id = operationId ?? await journal.prepareShare({ ...target, threadRootId: thread }, messageId);
      roomSignal.throwIfAborted();
      await postShare(id, messageId, cancel);
      if (!cancel && !roomSignal.aborted) await load();
    } catch (reason) {
      if (!roomSignal.aborted) { setRetained(journal.list()); setError(failure(reason)); }
    } finally {
      if (sendFlight.current === roomSignal) sendFlight.current = undefined;
      if (!roomSignal.aborted) setBusy(false);
    }
  };
  const send = async (previous?: contract.PartnerNetworkOutboxEntry) => {
    if (previous?.messageId) {
      if (previous.shareToMain) await shareReply(previous.messageId, previous.request.operationId);
      return;
    }
    if (!api || !foreground || !target || !canSend || !journal || !journalReady || busy || picking || paste.current || pendingPick.current
      || roomSignal.aborted || sendFlight.current === roomSignal || !previous && (outgoing.length > 8000 || topic.blocked || sendDelay > 0 || !outgoing.trim() && !files.length)) return;
    const { mentions: resolved, ambiguousLabels } = contract.inspectNetworkMentions(draft, mentionInput);
    const assistant = room ? contract.networkAssistantRequest(room, { mentions: resolved.actorIds, quoteId, threadRootId: thread,
      forcePlan: false, mentionAll: resolved.all, mentionAllPartners: resolved.allPartners }, messages) : {};
    const body = JSON.stringify([target, thread, outgoing, title, topic.post, resolved, quoteId, files.map(file => file.operationId), assistant]); if (request.current?.body !== body) request.current = { body, id: randomUUID() };
    const version = draftVersion.current;
    const matchesDraft = (input: contract.SendPartnerNetworkRequest) => input.roomId === target.roomId && input.joinId === target.joinId
      && input.topicTitle === title && (input.topicPost ?? false) === topic.post && input.threadRootId === thread && input.quoteId === quoteId && input.text === outgoing && input.mentionAll === resolved.all && input.mentionAllPartners === resolved.allPartners
      && JSON.stringify(input.mentions) === JSON.stringify(resolved.actorIds)
      && input.attachments.length === files.length && files.every((file, index) => file.uploaded?.id === input.attachments[index]?.id);
    const retainedEntry = previous ?? retained.find(entry => !entry.messageId && matchesDraft(entry.request));
    const retainedRequest = retainedEntry?.request;
    const share = retainedEntry ? retainedEntry.shareToMain : shareEnabled && alsoShare ? true : undefined;
    if (!previous && !retainedRequest && ambiguousLabels[0]) {
      setError(contract.partnerGroupMessages(locale).ambiguousMention.replace("{name}", () => ambiguousLabels[0]!)); return;
    }
    if (!previous && !retainedRequest && resolved.all && !contract.canMentionEveryoneInNetwork(room)) { setError(m.memberBroadcastDisabled); return; }
    if (!previous && !retainedRequest && resolved.allPartners && !room?.allowMentionAllPartners) { setError(m.partnerBroadcastDisabled); return; }
    const operationId = request.current.id;
    sendFlight.current = roomSignal;
    setBusy(true); setError(undefined);
    try {
      let input = previous?.request ?? retainedRequest;
      if (!input) {
        const attachments: contract.PartnerNetworkAttachment[] = [];
        for (const file of files) attachments.push(await file.upload(api, target, burnIn, roomSignal));
        roomSignal.throwIfAborted();
        input = create(contract.SendPartnerNetworkRequestSchema, { ...target, ...assistant, threadRootId: thread, quoteId, operationId, text: outgoing, attachments,
          ...(room?.chatMode ? { topicTitle: title, topicPost: topic.post } : {}),
          mentions: resolved.actorIds, mentionAll: resolved.all, mentionAllPartners: resolved.allPartners });
      }
      await journal.prepare(input, retainedEntry?.createdAt, share ? { shareToMain: true } : undefined);
      roomSignal.throwIfAborted(); setRetained(journal.list());
      const result = await api.sendPartnerNetwork(input, { signal: roomSignal }); roomSignal.throwIfAborted(); if (!result.message) throw new Error();
      if (share && (result.message.threadRootId !== thread || result.message.authorId !== room?.selfId)) throw new Error("Unexpected thread receipt.");
      await journal.acknowledge(input.operationId, result.message.id); roomSignal.throwIfAborted();
      setRetained(journal.list());
      if (request.current?.id === input.operationId) request.current = undefined;
      if (matchesDraft(input)) {
        files.forEach(file => file.release()); setFiles([]);
        if (draftVersion.current === version) { setQuotes([]); setAlsoShare(false); setTopicTitle(""); setQuoteId(""); setDraft(""); setMentions([]); trackedMentions.current = []; position({ start: 0, end: 0 }); }
      }
      if (share) await postShare(input.operationId, result.message.id);
      if (!roomSignal.aborted) {
        viewport.held = false; entryTarget.current = undefined; following.current = true;
        await load(false, roomSignal, "latest");
        if (!roomSignal.aborted && following.current) list.current?.scrollToEnd({ animated: false });
      }
    } catch (reason) {
      if (!roomSignal.aborted) {
        setRetained(journal.list());
        if (reason instanceof ConnectError && reason.code === Code.ResourceExhausted && reason.metadata.get("joko-group-slowmode") === "1") await load();
        else setError(failure(reason));
      }
    } finally {
      if (sendFlight.current === roomSignal) sendFlight.current = undefined;
      if (!roomSignal.aborted) setBusy(false);
    }
  };
  const media = async (attachment: contract.PartnerNetworkAttachment) => {
    if (!api || !target || !room || !foreground || busy || mediaRequest.current || roomSignal.aborted) return;
    const opening = new AbortController();
    mediaRequest.current = opening;
    const { signal } = opening;
    const endRead = () => opening.abort();
    const current = () => mediaRequest.current === opening && !roomSignal.aborted;
    roomSignal.addEventListener("abort", endRead, { once: true });
    setBusy(true);
    try {
      if (!attachment.mediaType.startsWith("image/")) {
        const response = await api.mediaPartnerNetwork({ ...target, action: "authorize", mediaId: attachment.id }, { signal }); signal.throwIfAborted();
        const url = new URL(response.downloadUrl); if (url.origin !== room.hostOrigin || !["https:", "http:"].includes(url.protocol) || url.username || url.password || !/^\/v1\/blobs\/download\/[^/]+\/[^/]+$/u.test(url.pathname) || url.search || url.hash) throw new Error();
        // The system can keep its chooser open. It only needs the signed URL.
        endRead();
        if (current()) await Linking.openURL(url.href);
        return;
      }
      if (attachment.sizeBytes > 20n * 1024n * 1024n) throw new Error();
      const bytes = new Uint8Array(Number(attachment.sizeBytes)); let offset = 0n;
      while (offset < attachment.sizeBytes) { const response = await api.mediaPartnerNetwork({ ...target, action: "read", mediaId: attachment.id, offset }, { signal }); signal.throwIfAborted();
        if (response.offset !== offset + BigInt(response.data.length) || !response.data.length || response.offset > attachment.sizeBytes) throw new Error(); bytes.set(response.data, Number(offset)); offset = response.offset; }
      const decoded = inspectMobileImageGalleryBytes(bytes, attachment.mediaType);
      setImage({ leaseId: randomUUID(), fileName: attachment.name, sourceBase64: encodeMobileBase64(bytes), sourceMediaType: attachment.mediaType, previewUri: mobileImageGalleryPreviewUri(bytes, decoded),
        initialStrokes: [], annotatable: false, expectedWidthPixels: decoded.width, expectedHeightPixels: decoded.height, animated: decoded.animated === true, maximumBytes: 20 * 1024 * 1024 });
    } catch (reason) { if (current()) setError(failure(reason)); }
    finally {
      roomSignal.removeEventListener("abort", endRead);
      if (current()) { mediaRequest.current = undefined; setBusy(false); }
      endRead();
    }
  };
  const react = async (item: contract.PartnerNetworkMessage, emoji: string) => {
    if (!foreground || !api || !target || !canSend || item.deleted || roomSignal.aborted) return;
    const active = api;
    try {
      const completed = await reactions.toggle(item, emoji, async request => {
        roomSignal.throwIfAborted();
        if (reactionOwner.current.api !== active || !reactionOwner.current.foreground || !reactionOwner.current.canSend) throw new Error("Connection changed");
        await active.reactPartnerNetwork({ ...target, ...request }, { signal: roomSignal });
      });
      if (completed && !roomSignal.aborted && apiRef.current === active) await load(false, roomSignal, reading.current?.after.length ? "latest" : "refresh");
    } catch (reason) { if (!roomSignal.aborted && apiRef.current === active) setError(failure(reason)); }
  };
  const followThread = async () => {
    if (!api || !target || !foreground || !canSend || !thread || !snapshot?.readerStateSupported || busy) return;
    const original = followAttempt.current ??= { id: randomUUID(), following: !snapshot.threadFollowing, through: snapshot.threadReadSequence };
    setBusy(true);
    try {
      await api.managePartnerNetwork({ ...target, operationId: original.id, action: "follow-thread", threadRootId: thread,
        following: original.following, throughSequence: original.through }, { signal: roomSignal });
      if (!roomSignal.aborted) { followAttempt.current = undefined; await load(); }
    } catch (reason) { if (!roomSignal.aborted) { if (contract.partnerMutationWasRejected(reason)) followAttempt.current = undefined; setError(failure(reason)); } }
    finally { if (!roomSignal.aborted) setBusy(false); }
  };
  const markVisible = (through: bigint | undefined) => {
    if (reading.current?.next !== undefined || !foreground || !following.current || !canSend || !room || !api || !target || !through
      || through <= (lastRead.current.get(thread) ?? 0n) || roomSignal.aborted) return;
    lastRead.current.set(thread, through);
    const operationId = randomUUID();
    const saved = api.recordViewedRoom?.(contract.viewedPartnerRoom(room, thread, through, operationId), roomSignal)
      ?? api.managePartnerNetwork({ ...target, operationId, action: "mark-read", threadRootId: thread, throughSequence: through }, { signal: roomSignal });
    void saved.catch(() => { if (!roomSignal.aborted && lastRead.current.get(thread) === through) lastRead.current.delete(thread); });
  };
  const [, updateReaders] = useState(0);
  const readers = useMemo(() => api && new contract.PartnerMessageReaders(api, roomSignal, () => updateReaders(n => n + 1)),
    [api?.ownerKey, roomSignal]);
  const receiptMessage = foreground ? readers?.current(room, messages) : undefined;
  useEffect(() => readers?.sync(room, receiptMessage), [readers, room, receiptMessage]);
  const [, updateMentions] = useState(0);
  const refreshMentions = useRef(load); refreshMentions.current = load;
  const inbox = useMemo(() => api && new contract.PartnerMentionInbox(api, roomSignal, randomUUID, () => updateMentions(n => n + 1),
    () => { void refreshMentions.current(); }), [api?.ownerKey, roomSignal]);
  const hintScope = api && room && !thread && foreground && !selectedPollingStopped ? roomPositionOwner(api.ownerKey, room) : "";
  const persistentHint = room?.chatMode === "topic";
  useLayoutEffect(() => {
    if (hintScope) return inbox?.enterHints(hintScope, persistentHint);
  }, [inbox, hintScope, persistentHint]);
  useLayoutEffect(() => {
    if (hintScope && room) void inbox?.syncHints(room, snapshot?.personalMentions);
  }, [inbox, hintScope, persistentHint, room, snapshot?.personalMentions]);
  const timelineAvailable = foreground && !selectedPollingStopped && !members && !image && !threadList && !inbox?.open && !receiptMessage;
  const alerts = timelineAvailable
    ? (snapshot?.room?.pendingFailures ?? []).filter(row => !thread || row.threadRootId === thread) : [];
  const failureListVisible = failureList && alerts.length > 0;
  useLayoutEffect(() => { if (!failureListVisible) setFailureList(false); }, [failureListVisible]);
  const exposed = timelineAvailable && !failureListVisible;
  const hint = hintScope && exposed ? inbox?.hint(hintScope) : undefined;
  useLayoutEffect(() => {
    if (!room || !inbox || !exposed || !messages.some(row => row.unreadMention && row.threadRootId === thread)) return;
    const exposure = new contract.PartnerMentionExposure();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sample = () => {
      clearTimeout(timer);
      if (roomSignal.aborted || AppState.currentState !== "active") return exposure.reset();
      const seen = exposure.sample(messages, row => {
        const cell = viewport.cells.get(row.id);
        return row.threadRootId === thread && !!cell && contract.readablePartnerMention(cell.y - viewport.offset, cell.height, viewport.height);
      }, performance.now());
      if (seen.length) void inbox.mark(room, seen);
      const delay = exposure.nextCheck(performance.now());
      if (delay !== undefined) timer = setTimeout(sample, delay);
    };
    mentionSample.current = sample;
    sample();
    const change = AppState.addEventListener("change", () => { exposure.reset(); sample(); });
    return () => { clearTimeout(timer); change.remove(); mentionSample.current = () => {}; };
  }, [roomSignal, inbox, viewport, room, messages, thread, exposed]);
  const failureSurface = useRef({ exposed, failureListVisible });
  failureSurface.current = { exposed, failureListVisible };
  // A message may be taller than the viewport. Each notice needs its own
  // native visibility and scroll target, including siblings on one message.
  const timeline = useMemo(() => {
    const rows: TimelineRow[] = [];
    for (const message of messages) {
      rows.push(message);
      if (message.deleted) continue;
      for (const failure of failures.bySource.get(message.id) ?? []) {
        rows.push({ id: failureRowId(failure.id, failure.lease, message.id, message.threadRootId),
          sequence: message.sequence, failure });
      }
    }
    return rows;
  }, [messages, failures.bySource]);
  useLayoutEffect(() => {
    if (!exposed) viewport.through = undefined;
  }, [viewport, exposed]);
  const confirmThreadTail = () => {
    if (!thread || roomSignal.aborted || !exposed || AppState.currentState !== "active" || !viewport.atEnd
      || !viewport.through || !snapshot || viewport.held && viewport.content > viewport.height) return;
    const tail = messages.findLast(row => row.threadRootId === thread && !row.deleted);
    if (tail?.sequence !== viewport.through) return;
    if (viewport.content <= viewport.height) { following.current = true; viewport.held = false; }
    markVisible(viewport.through);
  };
  const viewable = useMobileGroupVisibility(roomSignal, room?.id, exposed, timeline, rows => {
    if (roomSignal.aborted) return;
    setVisibleNotices(rows.filter(row => "failure" in row).map(row => row.id));
    viewport.firstVisible = rows.find(row => !("failure" in row))?.id;
    viewport.through = rows.reduce((latest, row) => !("failure" in row) && !row.deleted && row.threadRootId === thread
      && row.sequence > latest ? row.sequence : latest, 0n);
    if (thread) confirmThreadTail();
    else markVisible(viewport.through);
  });
  useLayoutEffect(() => { setVisibleNotices([]); }, [roomSignal, exposed]);
  const viewability = useRef({ itemVisiblePercentThreshold: 65, minimumViewTime: 250 }).current;
  const singleFailure = alerts.length === 1 ? alerts[0] : undefined;
  const singleEntry = singleFailure ? contract.partnerFailureEntry(singleFailure, room, locale, failures.bySource) : undefined;
  const failureLabel = contract.partnerFailureLabel(alerts.length, locale, singleEntry && {
    actor: singleEntry.actor, scope: singleFailure?.threadRootId ? singleEntry.scope : undefined
  });
  const markFailures = async (rows: contract.PartnerNetworkFailurePointer[], fromList = false) => {
    const surface = failureSurface.current;
    if (!(fromList ? surface.failureListVisible : surface.exposed) || AppState.currentState !== "active") return;
    if (!api || !target || !room || roomSignal.aborted) return;
    const { seenFailures, release } = failureReads.begin(rows);
    if (!seenFailures.length) return;
    try {
      const result = await api.managePartnerNetwork({ ...target, operationId: randomUUID(), action: "mark-failures-read", seenFailures }, { signal: roomSignal });
      if (roomSignal.aborted || apiRef.current?.ownerKey !== api.ownerKey || result.room?.id !== room.id
        || result.room.selfId !== room.selfId || result.room.joinId !== room.joinId) return;
      failureReads.confirm(result.room.revision);
      setSnapshot(previous => previous?.room && !contract.olderPartnerRoom(result.room!, previous.room)
        ? create(contract.PartnerNetworkSnapshotSchema, { ...previous, room: result.room }) : previous);
    } catch (reason) { if (!roomSignal.aborted) setError(failure(reason)); }
    finally { release(); }
  };
  const visibleFailures = contract.projectedPartnerFailures(!exposed || failures.error ? [] : alerts, thread, failures.bySource)
    .filter(row => visibleNotices.includes(alertRowId(row)));
  const visibleKey = JSON.stringify(visibleFailures.map(alertRowId));
  useEffect(() => {
    if (!visibleFailures.length) return;
    const timer = setTimeout(() => { if (!roomSignal.aborted) void markFailures(visibleFailures); }, 250);
    return () => clearTimeout(timer);
  }, [roomSignal, visibleKey, api?.ownerKey]);
  const jumpFailure = (row: contract.PartnerNetworkFailurePointer) => {
    if (row.threadRootId !== thread) { selectRoom(room, row.threadRootId, row); return; }
    following.current = false; entryTarget.current = undefined; focusRetries.current = 0; setFailureFocus(row);
  };
  useEffect(() => {
    if (!failureFocus || !foreground || !snapshot || roomSignal.aborted) return;
    if (!alerts.some(row => row.executionId === failureFocus.executionId && row.lease === failureFocus.lease)) {
      setFailureFocus(undefined); return;
    }
    if (!messages.some(row => row.id === failureFocus.sourceMessageId && row.threadRootId === thread)) {
      if (reading.current?.next !== undefined) {
        if (!activeRead.current) void load(false, roomSignal, "next");
        return;
      }
      const before = messages.find(row => row.threadRootId === thread)?.sequence;
      if (!snapshot.hasMore || !before || pages.current.includes(before)) { setFailureFocus(undefined); setError(m.sourceUnavailable); }
      else if (!activeRead.current) void load(true);
      return;
    }
    const noticeId = alertRowId(failureFocus);
    const index = timeline.findIndex(row => row.id === noticeId);
    if (index < 0) return;
    following.current = false;
    list.current?.scrollToIndex({ index, animated: false, viewPosition: 0.5 });
    if (visibleNotices.includes(noticeId)) setFailureFocus(undefined);
  }, [roomSignal, foreground, failureFocus, snapshot, messages, visibleNotices, timeline]);
  const locateMention = (item: contract.PartnerNetworkMention) => {
    if (!room || roomSignal.aborted) return;
    if (item.threadRootId !== thread || !messages.some(row => row.id === item.messageId && row.threadRootId === thread
      && row.sequence === item.sequence && !row.deleted)) {
      selectRoom(room, item.threadRootId, undefined, item.messageId, item.sequence);
      return;
    }
    const first = messages.find(row => row.id === viewport.firstVisible);
    setFailureFocus(undefined);
    entryTarget.current = { id: item.messageId, mentionSequence: item.sequence, attempts: 0, local: true,
      edge: first && first.sequence < item.sequence ? 1 : 0 };
    setMentionJump(n => n + 1);
  };
  revealMeasured.current = () => {
    const target = entryTarget.current;
    if (!target?.mentionSequence || roomSignal.aborted || !foreground || !list.current
      || (!target.local && snapshot?.readingAfterSequence !== target.mentionSequence - 1n)
      || !messages.some(row => row.id === target.id && row.sequence === target.mentionSequence
        && row.threadRootId === thread && !row.deleted)) return false;
    const cell = viewport.cells.get(target.id);
    if (!cell) return false;
    const delta = contract.partnerMentionRevealDelta(cell.y - viewport.offset, cell.height, viewport.height);
    if (delta === undefined) return false;
    entryTarget.current = undefined;
    if (delta) {
      following.current = false;
      viewport.held = true;
      list.current.scrollToOffset({ offset: Math.max(0, viewport.offset + delta), animated: false });
    }
    setHighlight({ id: target.id, signal: roomSignal });
    return true;
  };
  useEffect(() => {
    const target = entryTarget.current;
    if (!target || !foreground || roomSignal.aborted || failureFocus) return;
    const index = timeline.findIndex(row => row.id === target.id);
    if (target.mentionSequence && snapshot && ((!target.local && snapshot.readingAfterSequence !== target.mentionSequence - 1n)
      || !messages.some(row => row.id === target.id && row.threadRootId === thread && !row.deleted && row.sequence === target.mentionSequence))) {
      entryTarget.current = undefined; setError(m.sourceUnavailable); return;
    }
    if (target.attempts || revealMeasured.current()) return;
    if (index < 0 && thread && snapshot) {
      const before = messages.find(row => row.threadRootId === thread)?.sequence;
      if (!snapshot.hasMore || !before || pages.current.includes(before)) { entryTarget.current = undefined; setError(m.sourceUnavailable); }
      else if (!activeRead.current) void load(true);
      return;
    }
    if (index < 0 || !list.current) return;
    target.attempts++;
    if (target.mentionSequence) { following.current = false; viewport.held = true; }
    list.current.scrollToIndex({ index, animated: false, viewPosition: target.edge ?? 0, viewOffset: target.offset });
  }, [roomSignal, foreground, failureFocus, timeline, thread, snapshot, mentionJump]);
  const readingSurface = colors.canvas ? { backgroundColor: colors.surface } : undefined;
  const button = (label: string, onPress: () => void, disabled = false, accessibilityLabel?: string) =>
    label === m.continue && !snapshot?.canContinue ? null : <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={[styles.button, readingSurface, { borderColor: colors.border, opacity: disabled ? 0.45 : 1 }]}>
      <Text style={{ color: colors.ink }}>{label}</Text>
    </Pressable>;
  const firstReply = thread ? messages.findIndex(message => message.threadRootId === thread) : -1;
  const unreadReply = thread && openedRead.current !== undefined
    ? firstUnreadReply(messages, thread, room?.selfId ?? "", openedRead.current) : undefined;
  const unreadIndex = !thread ? messages.findIndex(message => !message.deleted && message.id === unreadEntry.current)
    : unreadReply ? messages.indexOf(unreadReply) : -1;
  const topicBadges = (topic?: contract.PartnerNetworkThread) => [
    topic?.mentioned ? m.mentionedYou : "", topic?.unreadCount ? m.newReplies.replace("{count}", String(topic.unreadCount)) : ""
  ].filter(Boolean);
  const review = async (item: contract.PartnerNetworkRoom) => {
    const current = apiRef.current, application = contract.partnerNetworkApplication(item);
    if (!current || !application || !foreground || busy || roomSignal.aborted) return;
    setBusy(true); setError(undefined);
    try {
      await current.managePartnerNetwork({ roomId: item.id, joinId: item.joinId, value: application.id,
        action: application.state === "pending" ? "withdraw-join" : "dismiss-join", operationId: randomUUID() }, { signal: roomSignal });
      if (!roomSignal.aborted) await load();
    } catch (reason) { if (!roomSignal.aborted) setError(failure(reason)); }
    finally { if (!roomSignal.aborted) setBusy(false); }
  };
  const applications = rooms?.filter(contract.partnerNetworkApplication);
  const visibleRooms = useMemo(() => {
    const filtered = rooms?.filter(item => !item.removedFromList && (history || item.state === "active"));
    return filtered ? orderMobilePinnedGroups(filtered, pins, federatedPartnerNetworkPinId) : undefined;
  }, [rooms, history, pins]);
  // The client recreates its API wrapper on each render. The visit signal
  // survives those renders and retires with the selected room or connection.
  const memberPhoto = (room: contract.PartnerNetworkRoom, id: string, size = 32) => {
    const actor = room.members.find(member => member.id === id && member.state === "joined");
    if (!api || !actor?.avatarSha256 || !room.supportsMemberAvatar || room.availability !== "available" || room.state === "dissolved") return null;
    return <MobilePartnerGroupAvatar owner={roomSignal} groupKey={contract.partnerMemberPhotoKey(room, actor)}
      digest={actor.avatarSha256} size={size} read={signal => contract.readPartnerMemberPhoto(roomSignal, room, actor, signal,
        async (request, readSignal) => (await api.readPartnerNetworkAvatar(request, { signal: readSignal })).jpeg)} />;
  };
  const picture = (room: contract.PartnerNetworkRoom, size?: number) => <MobilePartnerGroupAvatar owner={api && roomSignal} groupKey={federatedPartnerNetworkPinId(room)} size={size}
    digest={room.availability === "available" ? room.avatarSha256 : undefined}
    read={async signal => (await api!.readPartnerNetworkAvatar({ roomId: room.id, joinId: room.joinId, sha256: room.avatarSha256 }, { signal })).jpeg} />;
  const backLabel = thread && !denied ? m.back : mobileMessage(locale, "common.backTo", {
    label: selected ? m.title : mobileMessage(locale, "partnerDirectory.title")
  });
  if (denied || (selected && !snapshot)) return <View style={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}>
    <View style={[styles.header, readingSurface]}>
      {button(mobileMessage(locale, "common.back"), back, false, backLabel)}
      <Text style={[styles.title, { color: colors.ink }]}>{m.title}</Text>
      {button(m.refresh, () => { void load(); }, !foreground || !api)}
    </View>
    {error || !api ? <Text accessibilityRole="alert" style={[styles.notice, readingSurface, { color: colors.negative }]}>{error ?? m.unavailable}</Text>
      : <ActivityIndicator color={colors.accent} />}
  </View>;
  const readersView = room && readers && receiptMessage ?
      <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}>
        <View style={styles.header}>
          {button(m.close, () => readers.close())}
          <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{m.messageReaders}</Text>
          {(readers.failed || readers.result) && button(readers.failed ? m.retry : m.refresh, () => void readers.show(room, receiptMessage))}
        </View>
        <ScrollView contentContainerStyle={styles.timeline}>
          {readers.failed ? <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.unavailable}</Text>
            : !readers.result ? <ActivityIndicator accessibilityLabel={m.loading} />
            : !readers.result.listed ? <Text style={{ color: colors.muted }}>
              {m.readersTotal.replace("{read}", String(readers.result.readCount)).replace("{total}", String(readers.result.eligibleCount))}</Text>
            : !readers.result.readCount ? <Text style={{ color: colors.muted }}>{m.noReaders}</Text>
            : readers.result.readers.map(row => <View key={row.actorId} style={[styles.row, { borderColor: colors.border }]}>
              <Text style={{ color: colors.ink }}>{row.name}{row.formerMember && ` · ${m.formerReader}`}</Text>
              <Text style={{ color: colors.muted }}>{new Date(Number(row.readAtMs)).toLocaleString(locale)}</Text>
            </View>)}
        </ScrollView>
      </SafeAreaView> : undefined;
  const originalMention = typeof inbox?.original === "object" ? inbox.original : undefined;
  const mentionView = room && inbox?.open && foreground ?
      <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}>
        <View style={styles.header}>
          {inbox.original ? button(m.mentionHistory, () => inbox.backToList()) : button(m.close, () => inbox.close())}
          <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{m.personalMentions}</Text>
        </View>
        {inbox.original ? <ScrollView contentContainerStyle={styles.timeline}>
          {inbox.original === "loading" ? <ActivityIndicator /> : inbox.original === "unavailable"
            ? <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{m.sourceUnavailable}</Text>
            : inbox.original.deleted ? <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{m.messageDeleted}</Text>
            : <View style={[styles.row, { borderColor: colors.border }]}>
              <Text style={{ color: colors.ink, fontWeight: "600" }}>{inbox.original.authorName}</Text>
              <Text selectable style={{ color: colors.ink }}>{contract.groupMessageCopyText(inbox.original.text,
                room.members.some(member => member.id === originalMention?.authorId && member.kind === "human"))}</Text>
              {inbox.original.attachments.map(file => <Text key={file.id} style={{ color: colors.muted }}>{file.name}</Text>)}
            </View>}
        </ScrollView> : <>
        <View style={styles.actions}>
          {button(inbox.history ? m.unreadMentions : m.mentionHistory, () => void inbox.show(room, !inbox.history), inbox.loading)}
          {!inbox.history && inbox.items.length > 0 && button(m.markMentions, () => void inbox.mark(room, inbox.items), inbox.readFailed || inbox.saving)}
        </View>
        {inbox.readFailed && <View style={styles.actions}>
          <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.mentionReadFailed}</Text>
          {button(m.retry, () => void inbox.retry(room))}
        </View>}
        {inbox.loadFailed && <View style={styles.actions}>
          <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.unavailable}</Text>
          {button(m.retry, () => void inbox.show(room, inbox.history))}
        </View>}
        {inbox.loading && <ActivityIndicator />}
        <ScrollView contentContainerStyle={styles.timeline}>
          {!inbox.loading && !inbox.loadFailed && !inbox.items.length && <Text style={{ color: colors.muted }}>{m.noMentions}</Text>}
          {inbox.items.map(item => <Pressable key={item.messageId} accessibilityRole="button"
            style={[styles.row, { borderColor: colors.border }]} onPress={() => {
              if (inbox.history && (thread !== item.threadRootId || !messages.some(row => row.id === item.messageId))) {
                void inbox.loadOriginal(room, item);
              } else {
                inbox.close(); locateMention(item);
              }
            }}>
            <Text style={{ color: colors.ink }}>{[item.unread && m.unread, item.authorName, item.threadRootId && m.mentionInThread, item.text].filter(Boolean).join(" · ")}</Text>
          </Pressable>)}
          {inbox.before !== undefined && button(m.moreMentions, () => void inbox.show(room, true, inbox.before), inbox.loading)}
        </ScrollView>
        </>}
      </SafeAreaView> : undefined;
  return <MobileKeyboardAvoidingView style={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]} keyboard={keyboard} consumedBottomInset={bottom} enabled={!members} behavior="padding"><View style={[styles.header, readingSurface]}>
    {button(mobileMessage(locale, "common.back"), back, false, backLabel)}
    {room?.avatarSha256 && picture(room, 32)}<Text accessibilityRole="header" testID={room && !room.joinId && !thread ? "partnerNetwork.hostedTitle." + room.id : undefined}
      style={[styles.title, { color: colors.ink }]}>{thread ? m.replies : room?.name ?? m.title}</Text>
    {!thread && snapshot?.personalMentions && room && inbox && button("@" + (snapshot.personalMentions.unreadCount || ""),
      () => void inbox.show(room), false, m.personalMentions)}
    {selected ? button(m.settings, () => { setProfileDraft(undefined); setAddress(room?.publicAddress ?? ""); setMembers(true); }, !room) : button(m.refresh, () => { void load(); }, !api)}</View>
    {error && <Text accessibilityRole="alert" style={[styles.notice, readingSurface, { color: colors.negative }]}>{error}</Text>}
    {room && inbox?.readFailed && !inbox.open && <View style={styles.actions}>
      <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.mentionReadFailed}</Text>
      {button(m.retry, () => void inbox.retry(room))}
    </View>}
    {failures.error && !error && <Text style={[styles.notice, readingSurface, { color: colors.muted }]}>{m.unavailable}</Text>}
    {!api && <Text style={[styles.notice, readingSurface, { color: colors.muted }]}>{m.unavailable}</Text>}
    {!selected ? <><View style={[styles.header, styles.actions, readingSurface]}>{button(m.showArchived, () => setHistory(value => !value))}
      {api && rooms !== undefined && <MobileHiddenGroups key={api.ownerKey} api={api} colors={colors} m={m} foreground={foreground} refresh={() => void load()} />}
      {api && rooms !== undefined && button(m.join, () => setInviteOwner(api.ownerKey), !foreground)}
    </View>
    {api && rooms !== undefined && foreground && inviteOwner === api.ownerKey && <MobilePartnerNetworkInvite api={api} storage={storage}
      colors={colors} locale={locale} close={() => setInviteOwner(undefined)} open={room => { setInviteOwner(undefined); if (contract.partnerNetworkApplication(room)) void load(); else selectRoom(room); }} />}
    <FlatList<contract.PartnerNetworkRoom> data={visibleRooms} keyExtractor={federatedPartnerNetworkPinId}
      ListHeaderComponent={applications?.length ? <>{applications.map(item => {
        const application = contract.partnerNetworkApplication(item)!;
        return <View style={[styles.notice, readingSurface]} key={federatedPartnerNetworkPinId(item)}>
          <Text style={{ color: colors.ink }}>{item.name} · {contract.networkJoinStatus(application.state, m)}</Text>
          {!!application.note && <Text style={{ color: colors.muted }}>{application.note}</Text>}
          {button(application.state === "pending" ? m.withdrawJoin : m.dismissJoin, () => { void review(item); }, busy || !foreground || !api)}
        </View>;
      })}</> : null}
      ListEmptyComponent={applications?.length ? null : !rooms && api ? <ActivityIndicator color={colors.accent} /> : <Text style={[readingSurface, { color: colors.muted }]}>{m.empty}</Text>}
      renderItem={({ item }) => {
        const pinId = federatedPartnerNetworkPinId(item);
        const pinned = pins.has(pinId);
        return <View style={[styles.row, styles.roomRow, readingSurface, { borderColor: colors.border }]}>
          <Pressable accessibilityRole="button" testID={item.joinId ? undefined : `partnerNetwork.hosted.${item.id}`}
            onPress={() => selectRoom(item)} style={styles.roomRowMain}>
            {item.avatarSha256 && picture(item)}<View style={styles.roomRowText}>
            <Text style={[styles.title, { color: colors.ink }]}>{item.name}{pinned ? ` · ${mobileMessage(locale, "common.pinned")}` : ""}{contract.partnerNetworkAttention(item) ? ` · ${m.unread}` : ""}</Text>
            <Text style={{ color: colors.muted }}>{item.availability === "denied" ? m.denied : item.state === "archived" ? m.archived : item.state === "dissolved" ? m.dissolved : item.members.filter(actor => actor.state === "joined").map(actor => contract.partnerNetworkActorName(actor, item)).join(" · ")}</Text></View>
          </Pressable>
          {(item.state === "active" || pinned) && button(mobileMessage(locale, pinned ? "common.unpin" : "common.pin"), () => {
            void setMobileGroupPinned(storage, recentScope, pinId, !pinned).catch(() => setError(m.unavailable));
          }, !recentScope)}
        </View>;
      }} /></>
      : <>{thread ? !deletedThread && snapshot?.readerStateSupported && button(snapshot.threadFollowing ? m.following : m.follow, () => { void followThread(); }, !canSend || busy)
          : !!snapshot?.threads.length && button(m.threadList, () => setThreadList(value => !value))}
        {threadList && !thread && <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 220 }}>{snapshot?.threads.map(topic => <View key={topic.rootId}>
          {button([contract.groupOwnWords(topic.rootText) || m.replies, ...topicBadges(topic)].filter(Boolean).join(" · "),
            () => selectRoom(room, topic.rootId))}</View>)}</ScrollView>}
        {alerts.length > 0 && <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center" }}>
          {button(failureLabel.locate, () => { if (singleFailure) jumpFailure(singleFailure); else setFailureList(true); })}
          {button(failureLabel.dismiss, () => void markFailures(alerts))}
        </View>}
        <View style={styles.screen} onLayout={event => setConversationHeight(event.nativeEvent.layout.height)}>
        <View style={styles.screen}>
        <FlatList key={JSON.stringify([selected.id, selected.joinId, thread])} ref={list} data={timeline} keyExtractor={item => item.id} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.timeline}
        CellRendererComponent={Cell}
        onLayout={({ nativeEvent }) => {
          viewport.height = nativeEvent.layout.height;
          revealMeasured.current(); mentionSample.current(); confirmThreadTail();
        }}
        onScrollBeginDrag={() => {
          if (roomSignal.aborted) return;
          viewport.held = false;
          entryTarget.current = undefined;
        }}
        onScroll={event => {
          if (roomSignal.aborted) return;
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          viewport.offset = contentOffset.y; viewport.content = contentSize.height; viewport.height = layoutMeasurement.height;
          mentionSample.current();
          if (viewport.held) return;
          following.current = viewport.atEnd;
          confirmThreadTail();
          if (following.current && contentOffset.y > 0 && reading.current?.next !== undefined && !activeRead.current) void load(false, roomSignal, "next");
        }}
        onScrollToIndexFailed={({ index, averageItemLength }) => {
          const target = entryTarget.current;
          if (!roomSignal.aborted && !failureFocus && target && target.id === timeline[index]?.id && target.attempts < 4) {
            target.attempts++;
            list.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
            setTimeout(() => {
              if (!roomSignal.aborted && entryTarget.current === target) list.current?.scrollToIndex({ index, animated: false, viewPosition: target.edge ?? 0, viewOffset: target.offset });
            }, 100);
            return;
          }
          if (!roomSignal.aborted && target?.mentionSequence && target.id === timeline[index]?.id) {
            entryTarget.current = undefined; setError(m.sourceUnavailable); return;
          }
          if (roomSignal.aborted || !failureFocus || timeline[index]?.id !== alertRowId(failureFocus)) return;
          if (++focusRetries.current > 3) { setFailureFocus(undefined); setError(m.sourceUnavailable); return; }
          list.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
          setTimeout(() => { if (!roomSignal.aborted) setFailureFocus(current => current === failureFocus
            ? create(contract.PartnerNetworkFailurePointerSchema, { ...current }) : current); }, 100);
        }}
        onContentSizeChange={(_width, height) => {
          if (roomSignal.aborted) return;
          viewport.content = height;
          if (following.current && !viewport.held) list.current?.scrollToEnd({ animated: false });
          confirmThreadTail();
        }} onViewableItemsChanged={viewable} viewabilityConfig={viewability}
        ListHeaderComponent={snapshot?.hasMore ? button(m.older, () => { following.current = false; void load(true); }) : undefined}
        ListFooterComponent={<>{reading.current?.next !== undefined && <>
          {button(m.newer, () => { void load(false, roomSignal, "next"); })}
          {button(m.jumpLatest, () => { void load(false, roomSignal, "latest"); })}
        </>}
        {retained.filter(entry => entry.request.roomId === selected.id && entry.request.joinId === selected.joinId
          && entry.request.threadRootId === thread && (!entry.messageId || entry.shareToMain)).map(entry =>
          <View key={entry.request.operationId} style={[styles.row, readingSurface]}>
            <MobileGroupQuotes quotes={contract.parseGroupQuotes(entry.request.text).quotes} colors={colors} locale={locale} />
            {!!entry.request.text && <Text style={{ color: colors.ink }}>{contract.parseGroupQuotes(entry.request.text).body}</Text>}
            {entry.request.attachments.map(item => <Text key={item.id} style={{ color: colors.ink }}>{item.name}</Text>)}
            <Text style={{ color: colors.negative }}>{entry.messageId ? m.sharePending : m.failed}</Text>
            {entry.messageId ? <View style={styles.actions}>
              {shareEnabled && button(m.retryShare, () => { void send(entry); }, busy || !canSend || sendDelay > 0)}
              {button(m.cancelShare, () => { void shareReply(entry.messageId!, entry.request.operationId, true); }, busy || !canSend)}
            </View> : button(m.retry, () => { void send(entry); }, busy || !canSend)}
          </View>)}
        {snapshot?.executions.filter(job => ["queued", "running"].includes(job.status)).map(job => <Text key={job.id} style={[readingSurface, { color: colors.muted }]}>{room?.assistantId === job.actorId ? "Joko" : room?.members.find(actor => actor.id === job.actorId)?.name} · {job.status === "queued" ? m.waiting : m.replying}</Text>)}</>}
        renderItem={({ item }) => "failure" in item
          ? <MobileNetworkFailure job={item.failure} room={room} locale={locale} colors={colors} />
          : item.deleted ? <View style={[styles.row, readingSurface, { borderColor: colors.border }]}>
            <Text style={{ color: colors.muted }}>{m.messageDeleted}</Text>
            {!thread && item.threadPreview && button(item.threadPreview.replyCount + " " + m.replies, () => selectRoom(room, item.id))}
          </View>
          : <View style={[styles.row, readingSurface,
            highlight?.signal === roomSignal && highlight.id === item.id && { backgroundColor: colors.surface,
              boxShadow: [{ offsetX: 0, offsetY: 0, spreadDistance: 4, blurRadius: 4, color: colors.border }] },
            { borderColor: colors.border, alignSelf: item.kind === "plan" ? "stretch" : item.authorId === room?.selfId ? "flex-end" : "flex-start" }]}>{item === messages[unreadIndex] && (!thread || unreadIndex > firstReply) && <Text accessibilityRole="header" style={{ color: colors.muted }}>{thread ? m.newRepliesDivider : m.newMessagesDivider}</Text>}{room && item.kind !== "plan" && memberPhoto(room, item.authorId, 24)}
            {!(item.kind === "plan" && snapshot?.plans.some(plan => plan.id === item.planId && plan.kind === "talk")) && (canSend && !busy && foreground && room?.members.some(actor => actor.id === item.authorId && actor.state === "joined" && actor.kind === "partner")
          ? <Pressable accessibilityRole="button" accessibilityLabel={`@${item.authorName}`} style={styles.touchTarget} onLongPress={() => pickMention(item.authorId, m.everyone, true)}
              accessibilityActions={[{ name: "activate", label: `@${item.authorName}` }]} onAccessibilityAction={event => { if (event.nativeEvent.actionName === "activate") pickMention(item.authorId, m.everyone, true); }}>
              <Text style={[styles.author, { color: colors.muted }]}>{item.authorName}</Text></Pressable> : <Text style={[styles.author, { color: colors.muted }]}>{item.authorName}</Text>)}
          {(item.revision > 1 || (item.sharedReply?.revision ?? 0) > 1) && <Text style={{ color: colors.muted }}>{m.edited}</Text>}
          {room && foreground && canSend && textEdit?.draft.id === item.id && <>
            <TextInput autoFocus multiline accessibilityLabel={m.editMessage} value={textEdit.draft.text} editable={!busy} maxLength={8000}
              onChangeText={text => setTextDraft({ ...textEdit.draft, text, attempt: undefined })}
              style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
            {textEdit.conflict && <Text accessibilityRole="alert" style={{ color: colors.ink }}>{m.editConflict}{"\n"}{textEdit.latest}</Text>}
            {!!item.editWork && <Text style={{ color: colors.muted }}>{item.editWork === "restart" ? m.editRestart : m.editStop}</Text>}
            <View style={styles.actions}>
              {textEdit.conflict && button(m.reloadMessage, () => setTextDraft(contract.startPartnerNetworkTextDraft(room, item)), busy)}
              {button(textEdit.conflict ? m.overwriteMessage : m.save, () => {
                const attempt = contract.submitPartnerNetworkTextDraft(room, item, textEdit.draft, randomUUID());
                if (attempt) { setTextDraft({ ...textEdit.draft, attempt }); void action(attempt); }
              }, busy || !textEdit.canSave)}
              {button(m.cancel, () => setTextDraft(undefined), busy)}
            </View>
          </>}
          {!!item.topicTitle && <Text style={{ color: colors.ink, fontWeight: "600" }}>{item.topicTitle}</Text>}
          {item.locked && <Text style={{ color: colors.muted }}>{m.topicLocked}</Text>}
          {room && contract.canLockPartnerNetworkTopic(room, item) && button(item.locked ? m.unlockTopic : m.lockTopic,
            () => { void action(item.locked ? "unlock-topic" : "lock-topic", "", item.id); }, busy)}
          {room && canSend && foreground && item.canRenameTopic && (rename?.threadRootId === item.id ? <>
            <TextInput autoFocus accessibilityLabel={m.newTitle} value={rename.draft} editable={!busy}
              onChangeText={value => setTopicEdit({ ...rename, draft: contract.editPartnerNetworkTopicTitle(rename.draft, value), operationId: randomUUID() })}
              style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
            <View style={styles.actions}>
              {button(m.save, () => { void action("rename-topic"); }, busy || !renamedTitle || renamedTitle === rename.original)}
              {button(m.cancel, () => setTopicEdit(undefined), busy)}
            </View>
          </> : button(m.renameTopic, () => setTopicEdit(contract.startPartnerNetworkTopicRename(room, item, randomUUID())), busy || !!rename))}
          {item.kind === "member-joined" ? <Text style={{ color: colors.muted }}>{room?.members.find(actor => actor.id === item.eventActorId)?.name ?? item.authorName} {m.joinedEvent}</Text>
            : item.kind === "plan" ? <MobileNetworkPlan plan={snapshot?.plans.find(plan => plan.id === item.planId)} colors={colors} locale={locale} room={room!} busy={busy || !canSend} action={(...args) => { void actPlan(...args); }} />
            : item.kind === "thread-share" ? item.sharedReply && !item.sharedReply.deleted
              && item.sharedReply.id === item.threadShareId && item.sharedReply.threadRootId
              ? <View>
                <Text style={{ color: colors.muted }}>{item.sharedReply.authorName}</Text>
                <NetworkText key={JSON.stringify([draftKey, item.id, item.sharedReply.id])} message={item.sharedReply} onQuote={addQuote}
                  human={!!room?.members.some(actor => actor.id === item.sharedReply!.authorId && actor.kind === "human")} resolveGroupAttachment={href => {
                  const attachment = contract.partnerNetworkInlineAttachment(item.sharedReply!, href);
                  return attachment && canSend ? () => { void media(attachment); } : undefined;
                }} colors={colors} locale={locale} ownerKey={JSON.stringify([api?.ownerKey, room?.id, item.id, item.sharedReply.id])}
                  messageId={item.sharedReply.id} answerStateKey={JSON.stringify([api?.ownerKey, room?.id, item.sharedReply.id])} />
                {item.sharedReply.attachments.map(file => <View key={file.id}>{button(file.name, () => { void media(file); }, busy || !canSend)}</View>)}
                {button(m.replies, () => selectRoom(room, item.sharedReply!.threadRootId, undefined, item.sharedReply!.id))}
              </View> : <Text style={{ color: colors.muted }}>{m.sourceUnavailable}</Text>
            : <NetworkText key={JSON.stringify([draftKey, item.id])} message={item} onQuote={addQuote}
              human={!!room?.members.some(actor => actor.id === item.authorId && actor.kind === "human")} resolveGroupAttachment={href => {
              const attachment = contract.partnerNetworkInlineAttachment(item, href);
              return attachment && canSend ? () => { void media(attachment); } : undefined;
            }} colors={colors} locale={locale} ownerKey={JSON.stringify([api?.ownerKey, room?.id, item.id])} messageId={item.id} answerStateKey={JSON.stringify([api?.ownerKey, room?.id, item.id])} />}
          {item.task && <View><Text style={{ color: colors.ink }}>{item.task.title}</Text><Text style={{ color: colors.muted }}>{contract.partnerNetworkTaskStatus(item.task.status, locale)}</Text>{!!item.task.question && <Text style={{ color: colors.muted }}>{item.task.question}</Text>}</View>}
          {item.quoteId && <Text style={{ color: colors.muted }}>{contract.groupOwnWords(messages.find(message => message.id === item.quoteId && !message.deleted)?.text ?? "").slice(0, 240) || m.sourceUnavailable}</Text>}
          {item.attachments.map(attachment => <View key={attachment.id}>{button(attachment.name, () => { void media(attachment); }, busy)}</View>)}
          {shareEnabled && canSend && !item.deleted && item.threadRootId === thread && (!item.kind || item.kind === "message")
            && !retained.some(entry => entry.shareToMain && entry.messageId === item.id && entry.request.roomId === room?.id && entry.request.joinId === room?.joinId)
            && button(m.shareToMain, () => { void shareReply(item.id); }, busy || !journalReady || sendDelay > 0)}
          {!thread && !item.deleted && (!item.kind || item.kind === "message") && button([item.threadPreview
            ? `${item.threadPreview.replyCount} ${m.replies} · ${contract.groupOwnWords(item.threadPreview.text)}` : m.thread,
            ...topicBadges(snapshot?.threads.find(row => row.rootId === item.id))].join(" · "), () => selectRoom(room, item.id))}
          {!item.deleted && item.kind !== "member-joined" && item.kind !== "capability-notice" && <View>
            <View style={styles.actions}>{reactions.view(item).map(row => <Pressable key={row.emoji} accessibilityRole="button"
              accessibilityLabel={row.emoji + " " + row.actorIds.length} accessibilityState={{ selected: row.actorIds.includes(room!.selfId), disabled: !canSend }}
              disabled={!canSend} onPress={() => { void react(item, row.emoji); }} style={[styles.button, { borderColor: colors.border }]}>
              <Text style={{ color: colors.ink }}>{row.emoji} {row.actorIds.length}</Text></Pressable>)}
              {room && foreground && readers && contract.canViewPartnerReaders(room, item)
                && button(item.readByOthers ? m.readReceipt : m.sentReceipt, () => void readers.show(room, item))}
              {room && foreground && canSend && item.canEdit && !textEdit && button(m.editMessage,
                () => setTextDraft(contract.startPartnerNetworkTextDraft(room, item)), busy)}
              {room && foreground && canSend && item.canDelete && button(m.deleteMessage, () => {
                const request = contract.partnerNetworkDeletion(room, item);
                if (request) Alert.alert(m.deleteMessage, item.threadPreview || item.topicRoot ? m.deleteTopicQuestion : m.deleteQuestion,
                  [{ text: m.cancel, style: "cancel" }, { text: m.deleteMessage, style: "destructive", onPress: () => { void action(request); } }]);
              }, busy)}
              {room && foreground && <MobileCopyGroupMessage text={contract.partnerNetworkMessageCopyText(room, item)} colors={colors} locale={locale} />}
              {!topic.post && (!thread || room?.supportsTopicReplyRules) && canSend && button(m.quote, () => quoteMessage(item), busy || topic.blocked)}
              {canSend && button(m.reaction, () => setReactionPicker(open => open === item.id ? "" : item.id))}</View>
            {canSend && reactionPicker === item.id && <View style={styles.actions}>{(fullPicker ? contract.partnerNetworkReactionChoices : recents?.choices ?? contract.partnerNetworkReactionChoices.slice(0, 6)).map(emoji =>
              <Pressable key={emoji} accessibilityRole="button" onPress={() => { setReactionPicker(""); void react(item, emoji); }}
                style={[styles.button, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{emoji}</Text></Pressable>)}{!fullPicker && button(m.moreReactions, () => setFullPicker(true))}</View>}
          </View>}
        </View>} />
        {hint && room && inbox && <View style={[styles.mentionHint, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <Pressable accessibilityRole="button" style={styles.mentionTarget} onPress={() =>
            locateMention(hint.target)}>
            <Text numberOfLines={1} style={{ color: colors.ink }}>{m.mentionHint} · {hint.count}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={m.dismissMentionHint}
            style={styles.mentionDismiss} onPress={() => inbox.dismissHint()}>
            <Text style={{ color: colors.ink }}>×</Text>
          </Pressable>
        </View>}
        </View>
        <View style={[styles.composer, readingSurface, { borderColor: colors.border }]}>
          {deletedThread ? <Text style={{ color: colors.muted }}>{m.deletedThread}</Text> : topic.blocked ? <Text style={{ color: colors.muted }}>{topic.locked ? m.topicLocked : m.topicRestricted}</Text>
            : topic.post && <TextInput accessibilityLabel={m.topicTitle} placeholder={m.topicTitle} value={topicTitle} editable={canSend && !busy}
              onChangeText={value => { draftVersion.current++; setTopicTitle(previous => contract.editPartnerNetworkTopicTitle(previous, value)); }}
              style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />}
          {shareEnabled && <Pressable accessibilityRole="checkbox" accessibilityLabel={m.alsoShare}
            accessibilityState={{ checked: alsoShare, disabled: busy || !canSend }} disabled={busy || !canSend}
            style={styles.touchTarget} onPress={() => { draftVersion.current++; setAlsoShare(value => !value); }}>
            <Text style={{ color: alsoShare ? colors.accent : colors.ink }}>{alsoShare ? "☑" : "☐"} {m.alsoShare}</Text>
          </Pressable>}
          {shareNotice && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{shareNotice}</Text>}
          <MobileGroupQuotes quotes={quotes} colors={colors} locale={locale} disabled={!addQuote} remove={index => {
            draftVersion.current++;
            setQuotes(current => current.filter((_, i) => i !== index));
          }} />
          {outgoing.length > 8000 && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{outgoing.length} / 8000</Text>}
          {sendDelay > 0 && <Text style={{ color: colors.muted }}>{m.slowmodeWait.replace("{seconds}", String(sendDelay))}</Text>}
          {!!quoteId && <View><Text style={{ color: colors.muted }}>{contract.groupOwnWords(messages.find(row => row.id === quoteId && !row.deleted)?.text ?? "").slice(0, 120) || m.quote}</Text>
            {button(m.clearQuote, () => { draftVersion.current++; setQuoteId(""); }, busy)}</View>}
          {files.length > 0 && <ScrollView horizontal keyboardShouldPersistTaps="handled">
            {files.map(file => <View key={file.source.attachmentId} style={styles.actions}>
              {file.source.kind === "image" ? button(file.source.fileName + (file.marked ? " ✎" : ""), () => { void editImage(file); }, busy || picking || !canSend)
                : <Text style={{ color: colors.ink }} numberOfLines={1}>{file.source.fileName}</Text>}
              {button("×", () => {
                draftVersion.current++; setFiles(current => current.filter(item => item !== file)); file.release();
              }, busy || picking, mobileMessage(locale, "attachments.remove", { name: file.source.fileName }))}
            </View>)}
          </ScrollView>}
          {(!mentionQuery || mentionOptions.length > 0) && <ScrollView
            key={JSON.stringify([draftKey, mentionQuery?.query, firstMentionKey, pickerLayout.horizontal])}
            horizontal={pickerLayout.horizontal} keyboardShouldPersistTaps={mentionQuery ? "always" : "handled"}
            onLayout={event => setAboveMentions(event.nativeEvent.layout.y)}
            style={{ height: pickerLayout.height, flexGrow: 0, flexShrink: 0 }}>
            {!mentionQuery && picker && button(m.upload, () => setChooseSource(true), busy || picking || !canSend || files.length >= MOBILE_MAXIMUM_ATTACHMENTS)}
            {mentionOptions.map(option => {
              const active = option.kind === "member" && mentions.includes(option.actorId);
              const tag = option.kind === "member" ? option.hint : option.kind;
              const hint = tag && m.mentionHints[tag];
              const memberHint = mentionQuery && option.kind === "member" ? hint : undefined;
              return <Pressable key={option.kind === "member" ? "actor:" + option.actorId : option.kind}
                accessibilityRole="button" accessibilityLabel={memberHint ? `@${option.label}, ${memberHint}` : "@" + option.label}
                accessibilityHint={memberHint ? undefined : hint}
                accessibilityState={{ selected: active }} disabled={!canSend || busy}
                onPress={() => option.kind === "member" ? pickMention(option.actorId) : pickMention(undefined, option.label)}
                style={[styles.button, { flexDirection: "row", alignItems: "center", gap: 8, justifyContent: "flex-start", borderColor: active ? colors.accent : colors.border }]}>
                {mentionQuery && option.kind === "member" && room && memberPhoto(room, option.actorId, 24)}
                <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.ink }}>@{option.label}</Text>
                {mentionQuery && hint && <Text numberOfLines={1} style={{ color: colors.muted }}>{hint}</Text>}
              </Pressable>;
            })}
          </ScrollView>}
          <MobileComposerRichInput key={draftKey} ref={editor} ownerKey={draftKey ?? ""} draft={document}
            selection={selection} editable={canSend && !picking} locale={locale} accessibilityLabel={m.message} placeholder={m.message}
            height={Math.min(composerHeight, pickerLayout.inputMax)} maxHeight={pickerLayout.inputMax} onHeightChange={setComposerHeight} onError={setError}
            theme={{ background: colors.surface, border: colors.border, chip: colors.brandBackground, focus: colors.accent,
              placeholder: colors.muted, text: colors.ink, textSecondary: colors.muted }}
            onEdit={(result, source) => {
              if (source !== currentDocument.current || !canSend || picking || pickLifetime.signal.aborted) return;
              editDraft(result.draft.text.slice(0, Math.max(8000, draft.length)), result.selection);
            }}
            onSelectionChange={(next, source) => { if (source === currentDocument.current) position(next); }}
            onPasteText={request => {
              const signal = pickLifetime.signal;
              const version = draftVersion.current;
              void (async () => {
                const text = request.text ?? await Clipboard.getStringAsync();
                if (signal.aborted || !reactionOwner.current.canSend || request.draft !== currentDocument.current ||
                  version !== draftVersion.current || pendingPick.current || paste.current) return;
                const { start, end } = request.selection;
                const result = replaceMobileComposerRange(request.draft, request.selection, text.slice(0, Math.max(0, 8000 - draft.length) + end - start));
                editDraft(result.draft.text, result.selection, request.selection);
              })().catch(reason => { if (!signal.aborted) setError(failure(reason)); });
            }}
            onPasteImagesStart={request => {
              if (!picker || !foreground || !canSend || busy || picking || pendingPick.current || paste.current || pickLifetime.signal.aborted
                || request.draft !== currentDocument.current || request.count < 1 || files.length + request.count > MOBILE_MAXIMUM_ATTACHMENTS) return false;
              paste.current = { document: request.draft, count: request.count };
              setPicking(true); setError(undefined);
              return true;
            }}
            onPasteImagesCancel={cancelPaste}
            onPasteImages={request => {
              const pending = paste.current;
              if (pending?.document !== request.draft) return;
              cancelPaste(request.draft);
              if (request.draft !== currentDocument.current || pending.count !== request.images.length || request.count !== pending.count) {
                setError(mobileMessage(locale, "composer.rich.imagePasteFailed")); return;
              }
              void pick({ images: request.images });
            }} /><View style={styles.actions} onLayout={event => setActionHeight(event.nativeEvent.layout.height)}>{snapshot?.canContinue && button(m.continue, () => { void action("continue", "", thread); }, !canSend || busy)}{button(m.stop, () => { void action("stop"); }, !canSend || busy)}{button(topic.post ? m.newTopic : m.send, () => { void send(); }, !canSend || outgoing.length > 8000 || topic.blocked || sendDelay > 0 || !journalReady || busy || picking || !outgoing.trim() && !files.length)}</View></View></View></>}
    <Modal visible={failureListVisible} animationType="slide" onRequestClose={() => setFailureList(false)}>
      <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}>
        <View style={styles.header}>
          {button(m.close, () => setFailureList(false))}
          <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{failureLabel.title}</Text>
          {button(failureLabel.dismiss, () => { void markFailures(alerts, true); setFailureList(false); })}
        </View>
        <ScrollView contentContainerStyle={styles.timeline}>
          {alerts.map(row => {
            const entry = contract.partnerFailureEntry(row, room, locale, failures.bySource);
            return <Pressable key={`${row.executionId}:${row.lease}`} accessibilityRole="button"
              accessibilityLabel={[entry.actor, entry.scope, entry.summary].filter(Boolean).join(" · ")}
              style={[styles.row, { borderColor: colors.border }]}
              onPress={() => { setFailureList(false); jumpFailure(row); }}>
              <Text style={{ color: colors.ink }}>{[entry.actor, entry.scope].filter(Boolean).join(" · ")}</Text>
              <Text style={{ color: colors.muted }}>{entry.summary}</Text>
            </Pressable>;
          })}
        </ScrollView>
      </SafeAreaView>
    </Modal>
    <Modal visible={members && !!room || !!mentionView || !!readersView} animationType="slide" onRequestClose={() => {
      if (readers?.open) readers.close();
      else if (inbox?.original) inbox.backToList();
      else if (inbox?.open) inbox.close();
      else setMembers(false);
    }}>{readersView ?? mentionView ?? <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}><MobileKeyboardAvoidingView style={styles.screen} keyboard={keyboard} consumedBottomInset={bottom} behavior="padding"><View style={styles.header}>{button(m.back, () => setMembers(false))}<Text style={[styles.title, { color: colors.ink }]}>{m.settings}</Text></View><ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.timeline}>
      {members && room && inbox && snapshot?.personalMentions && button(m.mentionHistory, () => { setMembers(false); void inbox.show(room, true); })}
      {members && admin && !denied && room?.state === "active" && room.supportsGroupAvatar && <MobilePartnerGroupAvatarSettings key={JSON.stringify([federatedPartnerNetworkPinId(room), room.selfId])}
        m={contract.partnerGroupMessages(locale)} colors={colors} busy={busy || !foreground || !api} revision={room.revision} avatar={room.avatarSha256} picture={picture(room)}
        update={(value, signal) => action("group-avatar", "", "", undefined, { value, signal })} />}
      {members && api && foreground && room && (admin || room.allowMemberInvites || room.publicAddress) && room.joinVerification !== "closed" && snapshot?.room && contract.isJoinedPartnerNetworkGroup(room) &&
        <MobilePartnerNetworkInviteSettings key={JSON.stringify([api.ownerKey, federatedPartnerNetworkPinId(room), room.selfId, room.publicAddress])}
          api={api} room={room} colors={colors} locale={locale} busy={busy} refresh={() => { void load(); }} />}
      {profileFields && <>
        <Text style={{ color: colors.ink }}>{m.name}</Text>
        <TextInput accessibilityLabel={m.name} value={profileFields.name} maxLength={40} editable={canEditProfile}
          onChangeText={value => editProfile({ name: value })} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
        <Text style={{ color: colors.ink }}>{m.groupTopic}</Text>
        <TextInput accessibilityLabel={m.groupTopic} value={profileFields.topic} maxLength={250} editable={canEditProfile}
          onChangeText={value => editProfile({ topic: value })} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
        <Text style={{ color: colors.ink }}>{m.groupBackground}</Text>
        <TextInput accessibilityLabel={m.groupBackground} value={profileFields.description} maxLength={2000} editable={canEditProfile}
          multiline onChangeText={value => editProfile({ description: value })} style={[styles.input, { minHeight: 88, textAlignVertical: "top", color: colors.ink, borderColor: colors.border }]} />
        {admin && <Text style={{ color: colors.ink }}>{profileFields.description.length}/2000</Text>}
        {profileChanged && <Text accessibilityRole="alert" style={{ color: colors.ink }}>{m.profileChanged}</Text>}
        {profileEdit && button(profileChanged ? m.reloadProfile : m.cancel, () => setProfileDraft(undefined), busy)}
        {admin && button(m.save, () => { void action("update-profile"); }, !canEditProfile || !profileEdit || !profileFields.name.trim())}
      </>}
      {self?.state === "joined" && room?.notifications && <>
        <Text style={{ color: colors.ink, fontWeight: "600" }}>{m.groupNotifications}</Text>
        <Text style={{ color: colors.muted }}>{contract.networkNotificationLabel(room.notifications.mode, m)}
          {room.notifications.inherited && ` · ${m.notifyInherited}`}</Text>
        <View style={styles.actions}>{contract.networkNotificationModes.map(mode => {
          const selected = !room.notifications!.inherited && mode === room.notifications!.mode;
          const disabled = busy || selected || !foreground || room.state !== "active" || room.availability !== "available";
          return <Pressable key={mode} accessibilityRole="button" disabled={disabled} accessibilityState={{ selected, disabled }}
            style={[styles.button, { borderColor: selected ? colors.accent : colors.border }]} onPress={() => void action("notifications", "", mode)}>
            <Text style={{ color: colors.ink }}>{contract.networkNotificationLabel(mode, m)}</Text>
          </Pressable>;
        })}</View>
        <Text style={{ color: colors.muted }}>{contract.networkNotificationHint(room.notifications.mode, m)}</Text>
        {failedNotification && (room.notifications.inherited || room.notifications.mode !== failedNotification)
          && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.notifyFailed}</Text>}
      </>}
      {admin && room?.state === "active" && !!room.chatMode && <>
        <Text style={{ color: colors.ink }}>{m.chatMode}</Text>
        <View style={styles.actions}>{button(m.standardMode, () => { void action("chat-mode", "", "standard"); }, busy || room.chatMode === "standard")}
          {button(m.topicMode, () => {
            if (room.supportsTopicReplyRules && room.replyMode === "all") confirm("chat-mode", "", "topic", m.switchToTopics);
            else void action("chat-mode", "", "topic");
          }, busy || room.chatMode === "topic")}</View>
        {room.chatMode === "topic" && <>
          <Text style={{ color: colors.ink }}>{m.postPermission}</Text>
          <View style={styles.actions}>{button(m.allMembers, () => { void action("topic-post-permission", "", "all"); }, busy || room.topicPostPermission === "all")}
            {button(m.managersOnly, () => { void action("topic-post-permission", "", "managers"); }, busy || room.topicPostPermission === "managers")}</View>
        </>}
      </>}
      {admin && room?.state === "active" && room.slowmodeSeconds !== undefined && ([
        ["slowmode", room.chatMode === "topic" ? m.replyInterval : m.slowmode, room.slowmodeSeconds],
        ["topic-slowmode", m.topicInterval, room.chatMode === "topic" ? room.topicPostSlowmodeSeconds : undefined]
      ] as const).map(([field, caption, interval]) => interval === undefined ? null : <View key={field}>
        <Text style={{ color: colors.ink }}>{caption}</Text>
        <View style={styles.actions}>{contract.partnerNetworkSlowmodeChoices(interval).map(seconds => {
          const label = seconds ? m.slowmodeSeconds.replace("{seconds}", String(seconds)) : m.slowmodeOff;
          return <Pressable key={seconds} accessibilityRole="radio" accessibilityLabel={caption + " " + label} disabled={busy || interval === seconds}
            accessibilityState={{ checked: interval === seconds, disabled: busy }}
            style={[styles.button, { borderColor: interval === seconds ? colors.accent : colors.border }]}
            onPress={() => { void action(field, "", String(seconds)); }}><Text style={{ color: colors.ink }}>{label}</Text></Pressable>;
        })}</View>
      </View>)}
      {admin && self?.role === "owner" && room?.state === "active" && room.publicAddress !== undefined && <>
        <Text style={{ color: colors.ink }}>{m.groupAddress}</Text>
        <TextInput accessibilityLabel={m.groupAddress} value={address} onChangeText={setAddress} maxLength={24} autoCapitalize="none"
          autoCorrect={false} editable={!busy && room.joinVerification !== "closed"} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
        <Text style={{ color: colors.muted }}>{m.addressHelp}</Text>
        {button(m.publishGroupAddress, () => confirm("public-address", "", address, m.addressHelp),
          busy || room.joinVerification === "closed" || address === room.publicAddress || !contract.validPartnerGroupAddress(address))}
        {!!room.publicAddress && button(m.disableGroupAddress, () => confirm("public-address"), busy)}
      </>}
      {admin && room?.state === "active" && !!room.joinVerification && <>
        <Text style={{ color: colors.ink }}>{m.joinVerification}</Text>
        {([["open", m.joinOpen], ["approval", m.joinApproval], ["closed", m.joinClosed]] as const).map(([value, label]) =>
          <Pressable key={value} accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked: room.joinVerification === value, disabled: busy }}
            style={[styles.button, { borderColor: room.joinVerification === value ? colors.accent : colors.border }]}
            disabled={busy || room.joinVerification === value} onPress={() => { void action("join-verification", "", value); }}>
            <Text style={{ color: colors.ink }}>{label}</Text>
          </Pressable>)}
        {!!snapshot?.pendingApplicationCount && <Text style={{ color: colors.ink }}>{m.joinRequests} ({snapshot.pendingApplicationCount})</Text>}
        {snapshot && snapshot.pendingApplicationCount > snapshot.pendingApplications.length && <Text style={{ color: colors.muted }}>{m.reviewJoin}</Text>}
        {snapshot?.pendingApplications.map(application => <View key={application.id}>
          <Text style={{ color: colors.ink }}>{application.displayName}</Text>
          {!!application.publicAddress && <Text style={{ color: colors.muted }}>{m.groupAddress} · {application.publicAddress}</Text>}
          {!!application.inviterName && <Text style={{ color: colors.muted }}>{m.invitedBy} · {application.inviterName}</Text>}
          {!!application.note && <Text style={{ color: colors.ink }}>{application.note}</Text>}
          <View style={styles.actions}>
            {button(m.approveJoin, () => { void action("approve-join", "", application.id); }, busy)}
            {button(m.rejectJoin, () => { void action("reject-join", "", application.id); }, busy)}
          </View>
        </View>)}
      </>}
      {members && api && foreground && room && contract.isJoinedPartnerNetworkGroup(room) && onOpenTask && localTasks.length > 0 && <>
        {button(m.assistantTasks, () => setTasksOpen(value => !value), busy)}
        {tasksOpen && localTasks.map(task => <View key={task.sessionId}>
          {button((task.archived ? m.archived : task.current ? m.currentTask : m.previousTask) + " · " + task.title, () => {
            if (roomSignal.aborted) return;
            setMembers(false);
            void onOpenTask(task.sessionId, api.ownerKey, roomSignal).catch(() => { if (!roomSignal.aborted) setError(m.unavailable); });
          }, busy)}
        </View>)}
      </>}
      {room?.assistantId && <Text style={{ color: colors.muted }}>{m.assistantHint}</Text>}
      {admin && room?.state === "active" && ([
        ["assistant", room.assistantRevision ? !!room.assistantId : undefined, m.assistant],
        ["member-broadcast", room.allowMemberMentionAll, m.memberBroadcast],
        ["reply-in-thread", room.chatMode === "topic" ? undefined : room.replyInThread, m.replyInThread],
        ["member-invites", room.allowMemberInvites, m.memberInvites], ["member-partners", room.allowMemberPartners, m.memberPartners]
      ] as const).map(([name, checked, label]) => checked === undefined ? null :
        <Pressable key={name} accessibilityRole="switch" accessibilityLabel={label} accessibilityState={{ checked, disabled: busy }} disabled={busy}
          style={[styles.button, { borderColor: checked ? colors.accent : colors.border }]}
          onPress={() => { void action(name, "", String(!checked)); }}><Text style={{ color: colors.ink }}>{label}</Text></Pressable>)}
      {self?.role === "owner" && self.state === "joined" && room?.state === "active" && contract.supportsNetworkMentionAudiences(room) && <Pressable accessibilityRole="switch" accessibilityState={{ checked: room.allowMentionAllPartners, disabled: busy }} disabled={busy}
        style={[styles.button, { borderColor: room.allowMentionAllPartners ? colors.accent : colors.border }]}
        onPress={() => { void action("partner-broadcast", "", String(!room.allowMentionAllPartners)); }}><Text style={{ color: colors.ink }}>{m.allowMentionAllPartners}</Text></Pressable>}
      {admin && room?.state === "active" && (!room.singleSpeaker || room.supportsTopicReplyRules) && <><Text style={{ color: colors.muted }}>{m.replyMode}</Text><View style={styles.actions}>{button(m.all, () => { void action("reply-mode", "", "all"); }, busy || room?.replyMode === "all")}{button(m.mentioned, () => { void action("reply-mode", "", "mentioned"); }, busy || room?.replyMode === "mentioned")}</View>
        {room.supportsTopicReplyRules && room.chatMode === "topic" && room.replyMode === "all" && <Text style={{ color: colors.muted }}>{m.topicReplies}</Text>}</>}
      {admin && !room?.singleSpeaker && room?.state !== "dissolved" && <><Text style={{ color: colors.muted }}>{m.speakingMode}</Text><View style={styles.actions}>{button(m.auto, () => { void action("speaking-mode", "", "auto"); }, busy || room?.speakingMode === "auto")}{button(m.sequential, () => { void action("speaking-mode", "", "sequential"); }, busy || room?.speakingMode === "sequential")}</View></>}
      <TextInput accessibilityLabel={m.searchMembers} placeholder={m.searchMembers} placeholderTextColor={colors.muted} value={memberQuery} onChangeText={setMemberQuery} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
      {visibleMembers.length === 0 && <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{m.noMatchingMembers}</Text>}
      {room && visibleMembers.map(actor => {
        const name = contract.partnerNetworkActorName(actor, room);
        const role = actor.role === "owner" ? m.owner : actor.role === "admin" ? m.admin : m.member;
        const access = actor.kind !== "partner" ? undefined : actor.guestAccess === "tools" ? m.accessTools
          : actor.guestAccess === "auto" ? m.accessAuto : actor.guestAccess === "read-only-project" ? m.accessReadOnlyProject
            : actor.guestAccess === "chat" ? m.accessChat : actor.guestAccess === "none" ? m.accessNone : undefined;
        const hint = mobileGroupAccessHint(room, actor, locale);
        return <View style={[styles.row, { borderColor: colors.border }]} key={actor.id}>
          <View accessible accessibilityLabel={[name, role, access].filter(Boolean).join(", ")} accessibilityHint={hint} style={styles.memberInfo}>
            <Text style={{ color: colors.ink }}>{name}</Text>
            <Text style={{ color: colors.muted }}>{role}</Text>
            {access && <Text style={{ color: colors.muted }}>{access}</Text>}
            {hint && <Text style={{ color: colors.muted }}>{hint}</Text>}
          </View>
          {members && contract.canChangePartnerMemberPhoto(room, actor)
            ? <MobilePartnerGroupAvatarSettings key={contract.partnerMemberPhotoKey(room, actor)}
              m={contract.partnerMemberPhotoMessages(locale, actor.name)} colors={colors} busy={busy || !foreground || !api}
              revision={room.revision} avatar={actor.avatarSha256} picture={memberPhoto(room, actor.id)}
              update={(value, signal) => action("member-avatar", actor.id, "", undefined, { value, signal })} />
            : memberPhoto(room, actor.id)}
          {(actor.id === room.selfId || actor.ownerId === room.selfId) && <><TextInput accessibilityLabel={`${m.nickname}: ${actor.name}`} maxLength={128} value={nicknames[actor.id] ?? actor.nickname} onChangeText={value => setNicknames(previous => ({ ...previous, [actor.id]: value }))} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />{button(m.save, () => { void action("nickname", actor.id, nicknames[actor.id] ?? actor.nickname); }, busy || (nicknames[actor.id] ?? actor.nickname) === actor.nickname)}</>}
          {actor.kind === "partner" && actor.ownerId === room.selfId && <>{button(m.accessNone, () => { void action("set-access", actor.id, "none"); }, busy)}{button(m.accessChat, () => { void action("set-access", actor.id, "chat"); }, busy)}{button(m.accessReadOnlyProject, () => confirm("set-access", actor.id, "read-only-project", m.accessReadOnlyProjectWarning), busy)}{(room.supportsAutoGuestAccess || actor.guestAccess === "auto") && button(m.accessAuto, () => confirm("set-access", actor.id, "auto", m.accessAutoWarning), busy)}{button(m.accessTools, () => confirm("set-access", actor.id, "tools", m.accessWarning), busy)}</>}
          {api && foreground && contract.localCompanionKey(room, actor) && <MobileNetworkCompanion key={contract.localCompanionKey(room, actor)}
            api={api} room={room} actor={actor} busy={busy} locale={locale} colors={colors} labels={m} />}
          {room.supportsGuestRequests && room.state === "active" && actor.kind === "partner" && actor.state === "joined" && actor.ownerId === room.selfId
            && <MobileGuestRequestSettings room={room} actor={actor} busy={busy} colors={colors} labels={m}
              save={policy => { void action("set-guest-requests", actor.id, "", policy); }}
              resume={() => { void action("resume-idle-guest-replies", actor.id); }} />}
          {room.joinId && room.state === "active" && actor.ownerId === room.selfId && actor.homeAuthorizationRequired && <>
            <Text style={{ color: colors.muted }}>{m.reviewHomeNotice}</Text>
            {button(m.reviewHomeAccess, () => Alert.alert(m.reviewHomeAccess, m.reviewHomePrompt, [
              { text: m.cancel, style: "cancel" }, { text: m.confirm, onPress: () => { void action("confirm-home-access", actor.id, actor.guestAccess, actor.guestRequests); } }
            ]), busy)}
          </>}
          {actor.kind === "partner" && actor.ownerId === room.selfId && button(m.removePartner, () => confirm("remove-partner", actor.id), busy)}
          {actor.kind === "human" && actor.id !== room.selfId && self?.role === "owner" && <>{button(m.transfer, () => confirm("set-role", actor.id, "owner"), busy)}{button(actor.role === "admin" ? m.member : m.admin, () => { void action("set-role", actor.id, actor.role === "admin" ? "member" : "admin"); }, busy)}</>}
          {actor.kind === "human" && actor.id !== room.selfId && admin && actor.role !== "owner" && button(m.remove, () => confirm("remove-member", actor.id), busy)}
        </View>;
      })}
      {self?.state === "joined" && room?.state === "active" && (admin || room.allowMemberPartners !== false) && <><Text style={{ color: colors.muted }}>{m.addPartner}</Text>{owned.filter(partner => partner.lifecycle === "active" && partner.initializationState === "ready" && !room.members.some(actor => actor.state === "joined" && actor.ownerId === room.selfId && actor.partnerId === partner.partnerId)).map(partner => <View key={partner.partnerId}>{button(`${m.addPartner}: ${partner.displayName}`, () => { void action("add-partner", partner.partnerId); }, busy)}</View>)}</>}
      {admin && room?.state !== "dissolved" && button(room?.state === "archived" ? m.restore : m.archive, () => confirm(room?.state === "archived" ? "restore" : "archive"), busy)}{self?.role === "owner" && room?.state !== "dissolved" && button(m.dissolve, () => confirm("dissolve"), busy)}{self?.state === "joined" && (self.role !== "owner" || room!.members.filter(actor => actor.kind === "human" && actor.role === "owner" && actor.state === "joined").length > 1 || room!.state === "dissolved") && button(m.leave, () => confirm("leave"), busy)}{button(m.removeList, () => confirm("remove-list", "", "", m.removeListNote), busy)}
    </ScrollView></MobileKeyboardAvoidingView></SafeAreaView>}</Modal>
    {burnHost}
    {picker && <MobileActionSheet<MobileNetworkSource> visible={chooseSource && foreground && canSend} colors={colors} locale={locale}
      items={[
        { id: "files", label: mobileMessage(locale, "attachments.source.filePicker") },
        { id: "photos", label: mobileMessage(locale, "attachments.source.photos") },
        { id: "camera", label: mobileMessage(locale, "composer.takePhoto") },
        { id: "paste", label: locale === "zh-CN" ? "粘贴图片" : "Paste image" }
      ]} onClose={() => setChooseSource(false)} onAction={source => { void pick(source); }} />}
    {photos && picker && <MobilePhotoLibrarySheet visible ownerKey={draftKey} maximumSelection={MOBILE_MAXIMUM_ATTACHMENTS - files.length}
      colors={colors} locale={locale} library={picker.photoLibrary} onAdd={assets => pick("photos", assets)} onClose={() => setPhotos(false)} />}
    {editing && foreground && canSend && <MobileImageLightbox session={editing.session} locale={locale} onClose={() => setEditing(undefined)}
      onSave={async () => {}} onSaveDrawing={async (strokes, decoded, signal) => {
        signal.throwIfAborted(); roomSignal.throwIfAborted();
        if (!activeDraft.current.files.includes(editing.file)) throw new Error(m.unavailable);
        editing.file.saveDrawing(strokes, decoded); draftVersion.current++; setEditing(undefined);
      }} />}
    {image && foreground && <MobileImageLightbox session={image} locale={locale} onClose={() => setImage(undefined)} onSave={async () => {}} />}
  </MobileKeyboardAvoidingView>;
}
function MobileNetworkCompanion({ api, room, actor, busy, locale, colors, labels }: {
  api: MobilePartnerNetworkApi; room: contract.PartnerNetworkRoom; actor: contract.PartnerNetworkActor;
  busy: boolean; locale: MobileSupportedLocale; colors: MobilePartnersColors; labels: ReturnType<typeof contract.partnerNetworkMessages>
}) {
  const [open, setOpen] = useState(false), [models, setModels] = useState(false), [projects, setProjects] = useState(false), [, update] = useState(0);
  const editor = useMemo(() => new contract.NetworkCompanionEditor(api, room, actor, randomUUID, () => update(n => n + 1)), [api.ownerKey]);
  useEffect(() => { if (open) void editor.load(); return () => editor.close(); }, [editor, open]);
  const c = contract.companionLabels(locale), disabled = busy || editor.busy;
  const modelOptions = editor.modelOptions(c);
  const projectOptions = editor.projectOptions(c);
  const project = projectOptions.find(row => row.id === (editor.selectedProject || "follow"));
  const action = (label: string, press: () => void, off = false, selected?: boolean) => <Pressable key={label}
    accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected, disabled: disabled || off }}
    disabled={disabled || off} onPress={press} style={[styles.button, { borderColor: selected ? colors.accent : colors.border }]}>
    <Text style={{ color: disabled || off ? colors.muted : selected ? colors.accent : colors.ink }}>{label}</Text>
  </Pressable>;
  return <>
    {action(c.open, () => setOpen(value => !value), false, open)}
    {open && <>
      <Text style={{ color: colors.muted }}>{c.hint}</Text>
      {editor.busy && <ActivityIndicator />}
      {editor.failed && <><Text accessibilityRole="alert" style={{ color: colors.negative }}>{c.failed}</Text>
        {action(labels.refresh, () => void editor.load())}</>}
      {editor.draft && <>
        {action(c.project + " · " + (project?.label ?? c.missingProject), () => setProjects(true))}
        <MobileActionSheet visible={projects && !disabled} colors={colors} locale={locale} onClose={() => setProjects(false)}
          items={projectOptions} onAction={id => editor.setProject(id)} />
        {action(c.model + " · " + (modelOptions.find(item => item.id === editor.selectedRoute)?.label ?? c.missing), () => setModels(true))}
        <MobileActionSheet visible={models && !disabled} colors={colors} locale={locale} onClose={() => setModels(false)}
          items={modelOptions} onAction={id => editor.setRoute(id)} />
        {!!editor.choice?.efforts.length && <><Text style={{ color: colors.muted }}>{c.effort}</Text>
          <View style={styles.actions}>{editor.choice.efforts.map(effort => action(effort, () => editor.setEffort(effort), false, editor.selection?.effortId === effort))}</View></>}
        {editor.speeds.length > 1 && <><Text style={{ color: colors.muted }}>{c.speed}</Text>
          <View style={styles.actions}>{editor.speeds.map(speed => action(speed === "ultrafast" ? c.ultra : speed ? c.fast : c.standard,
            () => editor.setSpeed(speed), false, editor.speed === speed))}</View></>}
        <Text style={{ color: colors.muted }}>{c.prompt} · {editor.draft.systemPrompt.length} / 8000</Text>
        <TextInput accessibilityLabel={c.prompt} editable={!disabled} multiline maxLength={8000} value={editor.draft.systemPrompt}
          onChangeText={value => editor.setPrompt(value)} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
        <View style={styles.actions}>{action(c.reset, () => editor.reset())}
          {action(c.save, () => void editor.save(), !editor.dirty || editor.missing || editor.missingProject)}</View>
        {editor.saved && <Text style={{ color: colors.muted }}>{c.saved}</Text>}
      </>}
    </>}
  </>;
}

function MobileGuestRequestSettings({ room, actor, busy, colors, labels, save, resume }: { room: contract.PartnerNetworkRoom; actor: contract.PartnerNetworkActor;
  busy: boolean; colors: MobilePartnersColors; labels: ReturnType<typeof contract.partnerNetworkMessages>;
  save(policy: Omit<contract.PartnerNetworkGuestRequests, "$typeName">): void; resume(): void }) {
  const { members, trusted, trustedOnly, allowGuestMemory } = contract.partnerNetworkGuestChoices(room, actor);
  const limitEnabled = actor.guestRequests?.idleReplyLimitEnabled === true;
  const cap = actor.guestRequests?.idleReplyLimit ?? contract.DEFAULT_IDLE_GUEST_REPLY_LIMIT;
  const [capDraft, setCapDraft] = useState<{ value: string; original: number }>();
  const capText = capDraft?.original === cap ? capDraft.value : String(cap);
  const nextCap = contract.parseIdleGuestReplyLimit(capText);
  const setPolicy = (patch: Partial<Omit<contract.PartnerNetworkGuestRequests, "$typeName">>) => save({ trustedOnly, trustedMemberIds: trusted, ...patch });
  return <>
    <Pressable accessibilityRole="switch" accessibilityState={{ checked: trustedOnly, disabled: busy }} disabled={busy}
      style={[styles.button, { borderColor: trustedOnly ? colors.accent : colors.border }]} onPress={() => setPolicy({ trustedOnly: !trustedOnly })}>
      <Text style={{ color: colors.ink }}>{labels.trustedGuestRequests}</Text>
    </Pressable>
    {trustedOnly && members.map(member => {
      const selected = trusted.includes(member.id);
      return <Pressable key={member.id} accessibilityRole="checkbox" accessibilityState={{ checked: selected, disabled: busy }} disabled={busy}
        style={[styles.button, { borderColor: selected ? colors.accent : colors.border }]}
        onPress={() => setPolicy({ trustedMemberIds: selected ? trusted.filter(id => id !== member.id) : [...trusted, member.id] })}>
        <Text style={{ color: colors.ink }}>{contract.partnerNetworkActorName(member, room)}</Text>
      </Pressable>;
    })}
    {room.supportsGuestMemory && actor.guestAccess !== "none" && <Pressable
      accessibilityRole="switch" accessibilityState={{ checked: allowGuestMemory, disabled: busy }} disabled={busy}
      style={[styles.button, { borderColor: allowGuestMemory ? colors.accent : colors.border }]}
      onPress={() => setPolicy({ allowGuestMemory: !allowGuestMemory })}><Text style={{ color: colors.ink }}>{labels.guestMemory}</Text></Pressable>}
    {room.supportsIdleGuestReplyLimit && <>
      <Pressable accessibilityRole="switch" accessibilityState={{ checked: limitEnabled, disabled: busy }} disabled={busy}
        style={[styles.button, { borderColor: limitEnabled ? colors.accent : colors.border }]}
        onPress={() => { setCapDraft(undefined); setPolicy({ idleReplyLimitEnabled: !limitEnabled }); }}>
        <Text style={{ color: colors.ink }}>{labels.limitIdleGuestReplies}</Text>
      </Pressable>
      {limitEnabled && <><Text style={{ color: colors.muted }}>{labels.idleGuestReplyLimit}</Text>
        <TextInput accessibilityLabel={labels.idleGuestReplyLimit} keyboardType="number-pad" maxLength={2} editable={!busy} value={capText}
          onChangeText={value => setCapDraft({ value, original: cap })} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
        <Pressable accessibilityRole="button" disabled={busy || nextCap === undefined || nextCap === cap}
          style={[styles.button, { borderColor: colors.border }]} onPress={() => { if (nextCap !== undefined && nextCap !== cap) setPolicy({ idleReplyLimit: nextCap }); }}>
          <Text style={{ color: colors.ink }}>{labels.saveIdleGuestReplyLimit}</Text>
        </Pressable></>}
      {actor.idleGuestRepliesPaused && <><Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{labels.idleGuestRepliesPaused}</Text>
        <Pressable accessibilityRole="button" disabled={busy} style={[styles.button, { borderColor: colors.border }]} onPress={resume}>
          <Text style={{ color: colors.ink }}>{labels.resumeIdleGuestReplies}</Text>
        </Pressable></>}
    </>}
  </>;
}
function MobileNetworkPlan({ plan, room, colors, locale, busy, action }: { plan?: contract.PartnerNetworkPlan; room: contract.PartnerNetworkRoom; colors: MobilePartnersColors; locale: string; busy: boolean; action(action: string, plan: contract.PartnerNetworkPlan, position?: number, actorId?: string): void }) {
  const [expanded, setExpanded] = useState(false), n = contract.partnerNetworkMessages(locale), talk = plan?.kind === "talk";
  const m = contract.partnerGroupMessages(locale), status = (value: string) => ({ pending: m.pending, running: m.running, completed: m.done, failed: m.failed, proposed: m.proposed, waiting: m.waiting, stopped: m.stopped, dismissed: m.dismissed, superseded: m.superseded } as Record<string, string>)[value] ?? m.memberUnavailable;
  const window = contract.partnerNetworkQueueWindow(plan?.steps ?? []), fold = talk && !expanded && window.end - window.start < (plan?.steps.length ?? 0), shown = fold ? plan!.steps.slice(window.start, window.end) : plan?.steps;
  const manager = plan && (plan.requesterId === room.selfId || room.members.some(actor => actor.id === room.selfId && actor.state === "joined" && ["owner", "admin"].includes(actor.role)));
  const control = (label: string, actionName: string) => <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={() => plan && action(actionName, plan)} style={[styles.button, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{label}</Text></Pressable>;
  const edit = (step: contract.PartnerNetworkPlanStep) => {
    if (!plan || talk || !manager || !["proposed", "waiting"].includes(plan.status) || step.status === "completed") return;
    const candidates = contract.partnerNetworkPlanMembers(room, plan.requesterId);
    Alert.alert(m.reassign, "", [{ text: n.cancel, style: "cancel" }, ...candidates.map(actor => ({ text: contract.partnerNetworkActorName(actor, room), onPress: () => action("reassign", plan, step.position, actor.id) })),
      ...plan.status === "proposed" && plan.steps.length > 1 ? [{ text: m.remove, style: "destructive" as const, onPress: () => action("remove-step", plan, step.position) }] : []]);
  };
  return <View accessibilityLabel={talk ? n.queue : m.plan}><Text style={{ color: colors.ink }}>{talk ? n.queue : m.plan}{plan ? ` · ${status(plan.status)}` : ` · ${m.memberUnavailable}`}</Text>{shown?.map(step => <Pressable disabled={busy || talk || !manager} accessibilityRole="button" onPress={() => edit(step)} key={step.position} style={styles.touchTarget}><Text style={{ color: colors.ink }}>{step.position + 1}. {room.members.find(actor => actor.id === step.actorId)?.name ?? m.memberUnavailable} · {step.task || (talk ? n.talkTurn : "")}</Text><Text style={{ color: colors.muted }}>{talk && step.status === "running" ? n.speaking : talk && step.status === "completed" ? n.spoken : status(step.status)}</Text></Pressable>)}
    {talk && window.end - window.start < plan!.steps.length && <Pressable accessibilityRole="button" style={styles.touchTarget} onPress={() => setExpanded(value => !value)}><Text style={{ color: colors.accent }}>{expanded ? n.collapse : n.queueCount.replace("{count}", String(plan!.steps.length))}</Text></Pressable>}
    {manager && plan && <View style={styles.actions}>{plan.status === "proposed" && <>{control(m.start, "start")}{control(m.dismiss, "dismiss")}</>}{plan.status === "waiting" && <>{control(plan.steps[plan.currentStep]?.status === "failed" ? m.retry : talk ? n.nextSpeaker : m.next, plan.steps[plan.currentStep]?.status === "failed" ? "retry" : "continue")}{control(talk ? n.endQueue : m.stop, "stop")}</>}</View>}
  </View>;
}
const styles = StyleSheet.create({
  mentionHint: { position: "absolute", bottom: 12, right: 16, maxWidth: "90%", flexDirection: "row",
    alignItems: "center", borderWidth: 1, borderRadius: mobileRadius.control },
  mentionDismiss: { alignItems: "center", justifyContent: "center", width: 44, height: 44 },
  mentionTarget: { flexShrink: 1, minHeight: 44, paddingLeft: 12, justifyContent: "center" },
  screen: { flex: 1 }, header: { minHeight: 54, padding: 12, gap: 12, flexDirection: "row", alignItems: "center" }, actions: { gap: 12, flexDirection: "row", flexWrap: "wrap" }, title: { flex: 1, fontWeight: "600", fontSize: 16 }, author: { fontSize: 12 }, button: { minHeight: 44, justifyContent: "center", borderWidth: 1, borderRadius: mobileRadius.control, paddingVertical: 9, paddingHorizontal: 12 }, touchTarget: { minHeight: 44, justifyContent: "center" }, memberInfo: { gap: 8 }, row: { padding: 16, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, maxWidth: "100%" }, roomRow: { flexDirection: "row", alignItems: "center" }, roomRowMain: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 12 }, roomRowText: { flex: 1, minWidth: 0, gap: 4 }, notice: { padding: 16 }, timeline: { padding: 16, gap: 12 }, composer: { padding: 12, gap: 12, borderTopWidth: StyleSheet.hairlineWidth }, input: { padding: 12, borderWidth: 1, borderRadius: mobileRadius.control, minHeight: 52, maxHeight: 160 } });
