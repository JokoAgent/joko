import { createContext, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type Ref, type SetStateAction } from "react";
import { ActivityIndicator, Alert, FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type FlatListProps, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { AppState } from "./mobile-app-state";
import { useMobileGroupTail, useMobileGroupVisibility } from "./use-mobile-group-visibility";
import { MobileGroupViewport, mobileGroupViewability } from "./mobile-network-reading";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import * as wire from "@joko/contracts";
import { MobileGroupCount, groupCountLabel, ordinaryGroupCount } from "./MobileGroupCount";
import { createPartnerMemberSearch } from "@joko/contracts";
import * as pinyinSearch from "pinyin-pro";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobilePartnerDirectoryProfile } from "./mobile-partner-directory";
import type { MobileGroupAttachmentTransport } from "./mobile-partner-groups";
import type { MobileLocalComposerAttachment } from "./mobile-attachments";
import { MobilePartnerAvatar } from "./MobilePartnerAvatar";
import { MobilePartnerGroupAvatar, MobilePartnerGroupAvatarSettings } from "./MobilePartnerGroupAvatar";
import { MobileMarkdownMessage } from "./MobileMarkdownMessage";
import { MobileInteractionSheet } from "./MobileInteractionSheet";
import { createMobileInteractionResolution } from "./mobile-interactions";
import { MobileKeyboardAvoidingView, useMobileKeyboardState } from "./MobileKeyboardAvoidingView";
import { mobileMessage } from "./mobile-messages";
import { MobilePhotoLibrarySheet } from "./MobilePhotoLibrarySheet";
import type { MobilePhotoLibraryAsset } from "./mobile-photo-library";
import type { MobileComposerImageEditorSession } from "./mobile-composer-image-editor";
import { MobileImageLightbox } from "./MobileImageLightbox";
import { MobileGroupAttachments } from "./MobileGroupAttachments";
import { MobileComposerRichInput, type MobileComposerRichInputHandle } from "./MobileComposerRichInput";
import { MobileCopyGroupMessage, MobileGroupQuoteAction, MobileGroupQuotes } from "./MobileGroupQuotes";
import { plainTextMobileComposerDraft, replaceMobileComposerRange, type MobileComposerSelection } from "./mobile-composer-document";
import type { GroupShareStore } from "./use-incoming-group-draft";
import { useIncomingGroupDraft } from "./use-incoming-group-draft";
import { MobileActionSheet } from "./MobileActionSheet";
import { MobileGroupIcon } from "./MobileGroupIcon";
import { mobileRadius } from "./mobile-surface-style";

type GroupView = wire.PartnerGroupViewController;
const offline: wire.PartnerGroupViewState = { status: "offline", busy: false, refreshing: false };
const subscribeOffline = () => () => undefined;
export function useMobilePartnerGroups(api: wire.PartnerGroupApi | undefined, scope: string | undefined, selectedId?: string) {
  const previous = useRef<{ scope: string; api: wire.PartnerGroupApi } | undefined>(undefined);
  if (scope && api) previous.current = { scope, api }; else if (previous.current?.scope !== scope) previous.current = undefined;
  const retained = previous.current?.api;
  const view = useMemo(() => retained ? new wire.PartnerGroupViewController(retained) : undefined, [retained?.ownerKey]);
  const state = useSyncExternalStore(view?.subscribe ?? subscribeOffline, () => view?.state ?? offline);
  useEffect(() => {
    if (!view) return;
    const resume = (foreground: boolean) => view.setActive(!!api && foreground && !api.connectionSignal?.aborted, api);
    const retire = () => view.setActive(false);
    resume(AppState.currentState === "active");
    api?.connectionSignal?.addEventListener("abort", retire);
    const subscription = AppState.addEventListener("change", value => resume(value === "active"));
    return () => { subscription.remove(); api?.connectionSignal?.removeEventListener("abort", retire); retire(); };
  }, [view, api?.ownerKey, api?.connectionSignal]);
  useEffect(() => { view?.select(selectedId); }, [view, selectedId]);
  return { view, state };
}
export function MobileGroupAction({ label, colors, onPress, disabled = false, selected = false, compact = false, primary = false, testID }: {
  label: string; colors: MobilePartnersColors; onPress(): void; disabled?: boolean; selected?: boolean; compact?: boolean; primary?: boolean; testID?: string;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, selected }} disabled={disabled} onPress={onPress} testID={testID}
    style={[styles.action, compact && styles.compactAction, { borderColor: primary ? colors.accent : colors.border, backgroundColor: primary || selected ? colors.brandBackground : colors.surface }, disabled && styles.disabled]}><Text style={[styles.actionText, { color: primary ? colors.accent : colors.ink }]}>{label}</Text></Pressable>;
}
function GroupIconAction({ label, name, colors, onPress, disabled = false, primary = false }: { label: string; name: Parameters<typeof MobileGroupIcon>[0]["name"]; colors: MobilePartnersColors; onPress(): void; disabled?: boolean; primary?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} hitSlop={4} onPress={onPress}
    style={[styles.iconAction, { borderColor: primary ? colors.accent : colors.border, backgroundColor: primary ? colors.brandBackground : colors.surface }, disabled && styles.disabled]}><MobileGroupIcon name={name} color={primary ? colors.accent : colors.ink} size={18} /></Pressable>;
}
function GroupAvatars({ group, partners, colors, api }: { group: wire.PartnerGroupSummary; partners: readonly MobilePartnerDirectoryProfile[]; colors: MobilePartnersColors; api?: wire.PartnerGroupApi }) {
  const fallback = <View style={styles.avatars}>{group.members.slice(0, 4).map(member => {
    const partner = partners.find(item => item.partnerId === member.partnerId);
    return <View key={member.partnerId} style={styles.avatar}><MobilePartnerAvatar closeUp preset={partner?.avatar} fallbackName={member.name} partner={partner} colors={colors} size={26} /></View>;
  })}</View>;
  return <MobilePartnerGroupAvatar owner={api} groupKey={group.id} digest={group.avatarSha256}
    read={signal => api!.readAvatar(group.id, group.avatarSha256!, signal)} fallback={fallback} />;
}
export function MobilePartnerGroupRow({ group, partners, colors, locale, api, onOpen, disabled, pinned = false, onTogglePin }: {
  group: wire.PartnerGroupSummary; partners: readonly MobilePartnerDirectoryProfile[]; colors: MobilePartnersColors; locale: MobileSupportedLocale; api?: wire.PartnerGroupApi; onOpen(): void; disabled: boolean; pinned?: boolean; onTogglePin?(): void;
}) {
  const m = wire.partnerGroupMessages(locale);
  const indicator = ordinaryGroupCount(group.unreadCount);
  const pinLabel = mobileMessage(locale, pinned ? "common.unpin" : "common.pin");
  return <View style={[styles.directoryRow, { backgroundColor: colors.surface, borderColor: colors.border }]}>
    <Pressable accessibilityRole="button" accessibilityLabel={`${group.name} · ${m.groups}${pinned ? ` · ${mobileMessage(locale, "common.pinned")}` : ""}${indicator ? ` · ${m.unread}` : ""}`} accessibilityHint={groupCountLabel(indicator, locale)} disabled={disabled} accessibilityState={{ disabled }} onPress={onOpen}
      testID={`partnerGroups.item.${group.id}`} style={[styles.directoryRowMain, styles.grow]}>
      <GroupAvatars group={group} partners={partners} colors={colors} api={api} /><View style={styles.grow}><Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>{group.name}</Text>
        <Text style={{ color: colors.muted }} numberOfLines={1}>{group.speakers.length ? m.replying : group.openPlan ? m.plan : group.lastMessage?.content || group.members.map(member => member.name).join(" · ")}</Text></View>
      {pinned && <Text style={[styles.caption, { color: colors.accent }]}>{mobileMessage(locale, "common.pinned")}</Text>}
      <MobileGroupCount indicator={indicator} colors={colors} locale={locale} />
    </Pressable>
    {onTogglePin && <MobileGroupAction label={pinLabel} compact colors={colors} selected={pinned} onPress={onTogglePin} testID={`partnerGroups.pin.${group.id}`} />}
  </View>;
}
export function MobilePartnerGroupCreateSheet({ view, partners, colors, locale, storage, receiptScope, onClose, onCreated }: {
  view: GroupView; partners: readonly MobilePartnerDirectoryProfile[]; colors: MobilePartnersColors; locale: MobileSupportedLocale;
  storage?: wire.RoutineReceiptStorage; receiptScope?: string; onClose(): void; onCreated(id: string): void;
}) {
  const state = useSyncExternalStore(view.subscribe, () => view.state), m = wire.partnerGroupMessages(locale);
  const [name, setName] = useState(""), [ids, setIds] = useState<string[]>([]), [receipt, setReceipt] = useState<string>(), [ready, setReady] = useState(false), [error, setError] = useState<string>();
  const key = receiptScope ? `joko.group-creation.v1:${receiptScope}` : undefined;
  const keyboard = useMobileKeyboardState(), insets = useSafeAreaInsets();
  useEffect(() => { let active = true; if (!key || !storage) { setError(m.pendingCreate); return; }
    void Promise.resolve(storage.getItem(key)).then(value => { if (!active) return; if (value && !/^[A-Za-z0-9_-]{16,100}$/u.test(value)) throw new Error(m.pendingCreate); setReceipt(value ?? undefined); setReady(true); })
      .catch(reason => { if (active) setError(String(reason)); }); return () => { active = false; };
  }, [key, storage]);
  const clear = async () => { await storage!.removeItem(key!); setReceipt(undefined); };
  const act = (label: string, run: (signal: AbortSignal) => Promise<unknown>, disabled = false) => <MobileGroupAction label={label} colors={colors} disabled={state.busy || state.status !== "ready" || !ready || disabled} onPress={() => void view.action(run)} />;
  return <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose} allowSwipeDismissal={false}>
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}><MobileKeyboardAvoidingView style={styles.screen} keyboard={keyboard} consumedBottomInset={insets.bottom}>
      <View style={styles.header}><MobileGroupAction label={m.cancel} colors={colors} onPress={onClose} disabled={state.busy} /><Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{m.create}</Text></View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}><Text style={{ color: colors.ink }}>{m.name}</Text>
        <TextInput accessibilityLabel={m.name} maxLength={40} value={name} onChangeText={setName} editable={ready && !state.busy && !receipt} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
        <Text style={{ color: colors.muted }}>{m.membersHint}</Text><View style={styles.choices}>{partners.filter(item => item.lifecycle !== "archived").map(partner => <MobileGroupAction key={partner.partnerId} label={partner.displayName} colors={colors} selected={ids.includes(partner.partnerId)}
          disabled={!ready || state.busy || !!receipt || ids.length >= 6 && !ids.includes(partner.partnerId)} onPress={() => setIds(current => current.includes(partner.partnerId) ? current.filter(id => id !== partner.partnerId) : [...current, partner.partnerId])} />)}</View>
        {(error || state.error) && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{error || (state.unsupported ? m.unsupported : state.error)}</Text>}
        {receipt ? <View style={styles.content}><Text style={{ color: colors.muted }}>{m.pendingCreate}</Text>{act(m.checkCreate, async signal => { const result = await view.api.lookup(receipt, signal); if (result.group) { await clear(); onCreated(result.group.id); } else if (result.retired) await clear(); })}
          {act(m.retireCreate, async signal => { const result = await view.api.retire(receipt, signal); if (result.retired) await clear(); else if (result.group) { await clear(); onCreated(result.group.id); } })}</View>
          : act(m.create, async signal => { const id = view.api.newRequestId(); await storage!.setItem(key!, id); if (await storage!.getItem(key!) !== id) throw new Error(m.pendingCreate); setReceipt(id);
            const group = await view.api.create(state.catalog!.revision!.value, name.trim(), ids, id, signal); await clear(); onCreated(group.id); }, !name.trim() || ids.length < 2 || ids.length > 6 || !state.catalog?.revision)}
      </ScrollView></MobileKeyboardAvoidingView></SafeAreaView>
  </Modal>;
}
const GroupOverlays = createContext<Dispatch<SetStateAction<number>> | undefined>(undefined);
function useGroupOverlay(visible: boolean) {
  const update = useContext(GroupOverlays);
  useLayoutEffect(() => {
    if (!visible || !update) return;
    update(count => count + 1);
    return () => update(count => count - 1);
  }, [visible, update]);
}

export function MobilePartnerGroupChat({ view, partners, colors, locale, attachments, incomingDraftStore, onBack, onDeleted }: {
  view: GroupView; partners: readonly MobilePartnerDirectoryProfile[]; colors: MobilePartnersColors; locale: MobileSupportedLocale; attachments?: MobileGroupAttachmentTransport; incomingDraftStore?: GroupShareStore; onBack(): void; onDeleted?(groupId: string): void;
}) {
  const state = useSyncExternalStore(view.subscribe, () => view.state), m = wire.partnerGroupMessages(locale), group = state.detail?.detail?.group, detail = state.detail?.detail;
  const timeGroups = useMemo(() => wire.collectPartnerGroupMessageTimeGroups(detail?.messages ?? []), [detail?.messages]);
  const retainedGroup = useRef(group), retainedProfile = useRef(attachments?.profileId);
  if (group) retainedGroup.current = group; if (attachments?.profileId) retainedProfile.current = attachments.profileId;
  const composerGroup = group ?? retainedGroup.current;
  const composer = useRef<{ mentionPartner(id: string): void; quote(excerpt: wire.GroupQuote): void }>(null);
  const [settings, setSettings] = useState(false), [decision, setDecision] = useState<string>(), [localError, setLocalError] = useState<string>();
  const keyboard = useMobileKeyboardState(), insets = useSafeAreaInsets(), list = useRef<FlatList<wire.PartnerGroupMessage>>(null), following = useRef(true);
  const viewport = useMemo(() => new MobileGroupViewport(), [view, group?.id]);
  const userScrolling = useRef(false), returning = useRef(false);
  const [awayAt, setAwayAt] = useState<bigint>();
  const latestSequence = detail?.messages.at(-1)?.sequence ?? 0n;
  const setFollowing = (next: boolean) => {
    if (following.current === next) return;
    following.current = next;
    setAwayAt(next ? undefined : latestSequence);
  };
  const returnToLatest = (animated: boolean) => {
    returning.current = animated;
    setFollowing(true);
    list.current?.scrollToEnd({ animated });
  };
  const [overlays, setOverlays] = useState(0);
  const readingSurface = colors.canvas ? { backgroundColor: colors.surface } : undefined;
  const readingPill = colors.canvas ? { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 8, paddingVertical: 2 } : undefined;
  const interactions = state.detail?.interactions.flatMap(context => context.interactions) ?? [];
  const deciding = !!decision && interactions.length > 0;
  const exposed = state.status === "ready" && !settings && !deciding && !overlays;
  useLayoutEffect(() => () => { viewport.through = undefined; }, [viewport, exposed, latestSequence]);
  const confirmTail = useMobileGroupTail(viewport, detail?.messages.at(-1), exposed, tail => {
    if (following.current && !returning.current) view.markVisible(tail.sequence);
  });
  const sample = useRef(confirmTail);
  sample.current = confirmTail;
  const Cell = useMemo<FlatListProps<wire.PartnerGroupMessage>["CellRendererComponent"]>(() =>
    function GroupCell({ item, style, onLayout, onFocusCapture, children }) {
      useLayoutEffect(() => () => {
        if (viewport.through === item.sequence) viewport.through = undefined;
        viewport.cells.delete(item.id); sample.current();
      }, [item.id, item.sequence]);
      const cellProps = { style, onFocusCapture };
      return <View {...cellProps} onLayout={event => {
        viewport.cells.set(item.id, event.nativeEvent.layout);
        sample.current();
        onLayout?.(event);
      }}>{children}</View>;
    }, [viewport]);
  const observeScroll = ({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }: NativeSyntheticEvent<NativeScrollEvent>) => {
    viewport.content = contentSize.height;
    viewport.offset = contentOffset.y;
    viewport.height = layoutMeasurement.height;
    if (layoutMeasurement.height <= 0) return;
    if (viewport.atEnd) returning.current = false;
    if (!returning.current) setFollowing(viewport.atEnd);
    confirmTail();
  };
  const endScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    returning.current = false;
    observeScroll(event);
    userScrolling.current = false;
  };
  const followLatest = () => {
    if (following.current && !returning.current && !userScrolling.current && !settings && !deciding && !overlays && AppState.currentState === "active") {
      list.current?.scrollToEnd({ animated: false });
    }
  };
  const visible = useMobileGroupVisibility(view, group?.id, exposed, detail?.messages, rows => {
    viewport.through = rows.find(row => row.sequence === latestSequence)?.sequence;
    confirmTail();
  });
  const act = (label: string, run: (signal: AbortSignal) => Promise<unknown>) => <MobileGroupAction label={label} colors={colors} disabled={state.busy || state.status !== "ready"} onPress={() => void view.action(run)} />;
  return <GroupOverlays.Provider value={setOverlays}><SafeAreaView edges={["bottom"]} style={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}><MobileKeyboardAvoidingView style={styles.screen} keyboard={keyboard} consumedBottomInset={insets.bottom} enabled={!settings}>
    <View style={[styles.header, readingSurface, { borderColor: colors.border }]}><GroupIconAction name="back" label={m.back} colors={colors} onPress={onBack} />
      {group?.avatarSha256 && <MobilePartnerGroupAvatar owner={view.api} groupKey={group.id} digest={group.avatarSha256} size={32} read={signal => view.api.readAvatar(group.id, group.avatarSha256!, signal)} />}
      <View style={styles.grow}><Text accessibilityRole="header" testID={group ? "partnerGroups.title." + group.id : undefined} style={[styles.chatTitle, { color: colors.ink }]}>{group?.name ?? m.groups}</Text><Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>{group?.members.map(member => member.name).join(" · ")}</Text></View>
      <GroupIconAction name="settings" label={m.settings} colors={colors} disabled={!group || state.busy} onPress={() => setSettings(true)} /></View>
    {(state.error || localError) && <View style={[styles.notice, readingSurface]}><Text accessibilityRole="alert" style={{ color: colors.negative }}>{state.unsupported ? m.unsupported : state.error || localError}</Text><MobileGroupAction label={m.refresh} colors={colors} onPress={() => { setLocalError(undefined); view.setActive(true); }} /></View>}
    {!detail ? <View style={styles.center}>{state.status === "loading" && <ActivityIndicator color={colors.accent} />}<Text style={[readingPill, { color: colors.muted }]}>{state.status === "loading" ? m.loading : m.unavailable}</Text></View>
      : <><FlatList ref={list} data={detail.messages} keyExtractor={message => message.id} testID="partnerGroups.messages" keyboardShouldPersistTaps="handled"
        CellRendererComponent={Cell} onViewableItemsChanged={visible} viewabilityConfig={mobileGroupViewability} maintainVisibleContentPosition={{ minIndexForVisible: 0 }} contentContainerStyle={styles.timeline}
        onScroll={observeScroll}
        onScrollBeginDrag={() => { userScrolling.current = true; returning.current = false; }} onScrollEndDrag={endScroll}
        onMomentumScrollBegin={() => { userScrolling.current = true; }} onMomentumScrollEnd={endScroll}
        onLayout={({ nativeEvent: { layout } }) => {
          viewport.height = layout.height;
          if (layout.height > 0 && viewport.content > layout.height) followLatest();
          confirmTail();
        }}
        onContentSizeChange={(_width, height) => { viewport.content = height; followLatest(); confirmTail(); }}
        ListHeaderComponent={detail.hasMoreBefore ? <MobileGroupAction label={m.older} colors={colors} disabled={state.busy || state.status !== "ready"} onPress={() => { setFollowing(false); void view.older(); }} /> : undefined}
        ListEmptyComponent={<Text style={[readingPill, { color: colors.muted }]}>{m.empty}</Text>}
        ListFooterComponent={<View style={styles.timelineFooter}>{group!.speakers.map(speaker => { const partner = partners.find(item => item.partnerId === speaker.partnerId); return <View key={speaker.partnerId} style={styles.partnerMessage}>
          <MobilePartnerAvatar closeUp preset={partner?.avatar} fallbackName={group!.members.find(member => member.partnerId === speaker.partnerId)?.name} partner={partner} colors={colors} size={28} /><View style={[styles.partnerBody, colors.canvas && { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 10, paddingVertical: 6 }]}><Text style={[styles.authorName, { color: colors.ink }]}>{group!.members.find(member => member.partnerId === speaker.partnerId)?.name}</Text>
            <Text style={[styles.body, { color: colors.muted }]}>{speaker.activity === wire.PartnerGroupSpeakerActivity.PLANNING ? m.planning : speaker.activity === wire.PartnerGroupSpeakerActivity.STEP ? m.running : m.replying}</Text></View></View>; })}
          {detail.plans.filter(plan => plan.status === wire.PartnerGroupPlanStatus.WAITING && plan.id === (group!.openPlan?.id ?? detail.plans.at(-1)?.id)).map(plan => <View key={plan.id} style={styles.indented}><MobileGroupPlanFollowUp plan={plan} view={view} group={group!} partners={partners} colors={colors} locale={locale} /></View>)}
          {detail.canContinue && <View style={styles.dividerRow}><View style={[styles.dividerLine, { backgroundColor: colors.border }]} /><Text style={[styles.caption, readingPill, { color: colors.muted }]}>{m.roundEnd}</Text>{act(m.continue, signal => view.api.continue(group!.id, signal))}<View style={[styles.dividerLine, { backgroundColor: colors.border }]} /></View>}
        </View>}
        renderItem={({ item, index }) => { const previous = detail.messages[index - 1], continued = !timeGroups.has(item.id) && item.kind === wire.PartnerGroupMessageKind.MESSAGE && item.authorKind === wire.PartnerGroupAuthorKind.PARTNER && previous?.kind === wire.PartnerGroupMessageKind.MESSAGE && previous.authorKind === wire.PartnerGroupAuthorKind.PARTNER && previous.authorPartnerId === item.authorPartnerId;
          return <View style={styles.timelineItem}>{timeGroups.has(item.id) && <Text style={[styles.time, readingPill, { alignSelf: "center", color: colors.muted }]}>{wire.formatPartnerGroupMessageTime(timeGroups.get(item.id)!, locale)}</Text>}
            {!(detail.canContinue && item.id === detail.messages.at(-1)?.id && item.kind === wire.PartnerGroupMessageKind.ROUND_END) && <MobileGroupMessage message={item} plans={detail.plans} view={view} group={group!} partners={partners} colors={colors} locale={locale} attachments={attachments}
              onQuote={state.status === "ready" && !state.busy && !group?.deleting && !settings && !decision ? quote => composer.current?.quote(quote) : undefined}
              onMention={state.status === "ready" && !settings && !decision ? id => composer.current?.mentionPartner(id) : undefined} continued={continued} />}
          </View>; }} />
        {awayAt !== undefined && state.status === "ready" && !settings && !deciding && !overlays && <View style={{ alignSelf: "center" }} accessibilityLiveRegion="polite">
          <MobileGroupAction testID="partnerGroups.latest" compact colors={colors} onPress={() => returnToLatest(true)}
            label={(latestSequence > awayAt ? `${m.unread} · ` : "") + mobileMessage(locale, "task.returnLatest")} />
        </View>}
        {interactions.length > 0 && <MobileGroupAction label={`${m.decision} · ${interactions.length}`} colors={colors} onPress={() => setDecision(interactions[0]!.interactionId)} />}
      </>}
    {composerGroup && <MobileGroupComposer key={composerGroup.id} composerRef={composer} view={view} group={composerGroup} colors={colors} locale={locale} transport={group ? attachments : undefined}
      incomingDraftStore={incomingDraftStore}
      running={detail?.roundRunning ?? false}
      onSent={() => returnToLatest(false)} />}
    {settings && group && <Modal visible animationType="slide" presentationStyle="pageSheet" allowSwipeDismissal={false} onRequestClose={() => setSettings(false)}>
      <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}><MobileKeyboardAvoidingView style={styles.screen} keyboard={keyboard} consumedBottomInset={insets.bottom} behavior="height">
        <MobilePartnerGroupSettings view={view} group={group} partners={partners} colors={colors} locale={locale} onBack={() => setSettings(false)} onDeleted={() => { onDeleted?.(group.id); onBack(); }} />
      </MobileKeyboardAvoidingView></SafeAreaView></Modal>}
    <MobileInteractionSheet visible={deciding} profileId={retainedProfile.current} interactions={interactions} selectedId={decision} busy={state.busy || state.status !== "ready"} colors={colors} locale={locale}
      onSelect={setDecision} onMinimize={() => setDecision(undefined)} onError={setLocalError}
      onResolve={async (interaction, submission) => !!await view.action(async signal => { const resolution = createMobileInteractionResolution(interaction, submission, view.api.ownerKey); if (!resolution.decision.case) throw new Error(m.decision);
        await view.api.respond(group!.id, interaction, resolution.decision, signal); return true; })}
      onDismiss={async interaction => !!await view.action(async signal => { await view.api.respond(group!.id, interaction, { case: "dismissal", value: { reason: "" } }, signal); return true; })} />
  </MobileKeyboardAvoidingView></SafeAreaView></GroupOverlays.Provider>;
}
function MobileGroupMessage({ message, plans, view, group, partners, colors, locale, attachments, onMention, onQuote, continued = false }: {
  message: wire.PartnerGroupMessage; plans: wire.PartnerGroupPlan[]; view: GroupView; group: wire.PartnerGroupSummary; partners: readonly MobilePartnerDirectoryProfile[]; colors: MobilePartnersColors; locale: MobileSupportedLocale;
  attachments?: MobileGroupAttachmentTransport;
  continued?: boolean;
  onMention?: (id: string) => void;
  onQuote?: (quote: wire.GroupQuote) => void;
}) {
  const m = wire.partnerGroupMessages(locale), plan = plans.find(item => item.id === message.planId), isPlan = message.kind === wire.PartnerGroupMessageKind.PLAN && !!plan;
  const authorId = isPlan ? plan!.organizerPartnerId : message.authorPartnerId;
  const author = partners.find(item => item.partnerId === authorId);
  const member = group.members.find(item => item.partnerId === authorId);
  const notices = ["", m.memberFailed, m.memberTimeout, m.memberUnavailable, m.planFailed, m.planStopped, m.workdirUnavailable];
  const readingPill = colors.canvas ? { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 8, paddingVertical: 2 } : undefined;
  if (!isPlan && (message.kind === wire.PartnerGroupMessageKind.ROUND_END || message.kind === wire.PartnerGroupMessageKind.PLAN_END))
    return <View style={styles.dividerRow}><View style={[styles.dividerLine, { backgroundColor: colors.border }]} /><Text style={[styles.caption, readingPill, { color: colors.muted }]}>{message.kind === wire.PartnerGroupMessageKind.ROUND_END ? m.roundEnd : m.planEnd}</Text><View style={[styles.dividerLine, { backgroundColor: colors.border }]} /></View>;
  if (!isPlan && (message.kind === wire.PartnerGroupMessageKind.NOTICE || message.authorKind === wire.PartnerGroupAuthorKind.SYSTEM)) return <Text style={[styles.groupNotice, readingPill, { alignSelf: "center", color: colors.muted }]}>{notices[message.noticeCode] || message.content}</Text>;
  const user = message.authorKind === wire.PartnerGroupAuthorKind.USER;
  const { body, quotes } = user ? wire.parseGroupQuotes(message.content) : { body: message.content, quotes: [] };
  const quoteAction = onQuote && !isPlan && <MobileGroupQuoteAction key={JSON.stringify([view.api.ownerKey, group.id, message.id])}
    onQuote={onQuote} text={body} author={message.authorName || wire.groupQuoteCopy(locale).me} locale={locale} colors={colors} />;
  if (user) return <View style={styles.userMessage}><View style={styles.userColumn}>
    {message.attachments.length > 0 && <MobileGroupAttachments key={view.api.ownerKey} group={group} message={message} transport={attachments} colors={colors} locale={locale} />}
    <MobileGroupQuotes quotes={quotes} colors={colors} locale={locale} />
    {!!body && <View style={[styles.userBubble, { borderColor: colors.border, backgroundColor: colors.wallpaper?.raisedSurface ?? colors.surface }]}><Text selectable style={[styles.body, { color: colors.ink }]}>{wire.splitPartnerGroupMentionSegments(body, ["all", "所有人", ...group.members.map(member => member.name)]).map((segment, index) => segment.mention ? <Text key={index} style={{ backgroundColor: colors.wallpaper?.raisedBrand ?? colors.brandBackground, fontWeight: "500" }}>{segment.text}</Text> : segment.text)}</Text></View>}
    <View style={styles.choices}>{quoteAction}<MobileCopyGroupMessage text={wire.groupMessageCopyText(message.content, true)} colors={colors} locale={locale} /></View>
  </View></View>;
  const avatar = <MobilePartnerAvatar closeUp preset={author?.avatar} fallbackName={member?.name} partner={author} colors={colors} size={28} />;
  const mention = member && onMention ? () => onMention(member.partnerId) : undefined;
  return <View style={[styles.partnerMessage, continued && styles.partnerContinued]}>{continued ? <View style={styles.avatarSpacer} /> : mention ? <Pressable accessibilityRole="button" accessibilityLabel={`@${member!.name}`} hitSlop={8}
      accessibilityActions={[{ name: "activate", label: `@${member!.name}` }]} onLongPress={mention}
      onAccessibilityAction={event => { if (event.nativeEvent.actionName === "activate") mention(); }}>{avatar}</Pressable> : avatar}<View style={[styles.partnerBody, !isPlan && colors.canvas && { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 10, paddingVertical: 6 }]}>
    {!continued && <View style={styles.authorRow}><Text style={[styles.authorName, { color: colors.ink }]}>{isPlan ? plan!.organizerName : message.authorName}</Text>{isPlan && <View style={[styles.organizerBadge, { backgroundColor: colors.brandBackground }]}><Text style={[styles.organizerText, { color: colors.muted }]}>{m.organizer}</Text></View>}</View>}
    {isPlan ? <MobileGroupPlan plan={plan!} view={view} group={group} partners={partners} colors={colors} locale={locale} /> : !!message.content && <MobileMarkdownMessage text={message.content} colors={colors} locale={locale} ownerKey={`${view.api.ownerKey}:${group.id}`} messageId={message.id} answerStateKey={`${view.api.ownerKey}:${group.id}:${message.id}`} />}
    {message.attachments.length > 0 && <MobileGroupAttachments key={view.api.ownerKey} group={group} message={message} transport={attachments} colors={colors} locale={locale} />}
    <View style={styles.choices}>{quoteAction}{!isPlan && <MobileCopyGroupMessage text={message.content} colors={colors} locale={locale} />}</View>
    {message.files.length > 0 && <View style={styles.choices}>{message.files.map(path => <Pressable key={path} accessibilityRole="button" accessibilityLabel={path} onPress={() => Alert.alert(path, m.readOnlyFiles)} style={[styles.fileChip, { borderColor: colors.border, backgroundColor: colors.wallpaper?.raisedBackground ?? colors.surface }]}><MobileGroupIcon name="file" color={colors.muted} size={13} /><Text numberOfLines={1} style={[styles.caption, { color: colors.ink }]}>{path.split(/[\\/]/u).at(-1)}</Text></Pressable>)}</View>}
    </View>
  </View>;
}
function MobileGroupPlan({ plan, view, group, partners, colors, locale }: { plan: wire.PartnerGroupPlan; view: GroupView; group: wire.PartnerGroupSummary; partners: readonly MobilePartnerDirectoryProfile[]; colors: MobilePartnersColors; locale: MobileSupportedLocale }) {
  const state = useSyncExternalStore(view.subscribe, () => view.state), m = wire.partnerGroupMessages(locale), [editing, setEditing] = useState<number>();
  useGroupOverlay(editing !== undefined && state.status === "ready");
  const selected = useRef<wire.PartnerGroupPlanStep | undefined>(undefined);
  const proposed = plan.status === wire.PartnerGroupPlanStatus.PROPOSED, waiting = plan.status === wire.PartnerGroupPlanStatus.WAITING;
  const muted = plan.status === wire.PartnerGroupPlanStatus.SUPERSEDED || plan.status === wire.PartnerGroupPlanStatus.DISMISSED, locked = state.busy || state.status !== "ready";
  const statuses = ["", m.pending, m.running, m.done, m.failed], done = plan.steps.filter(step => step.status === wire.PartnerGroupStepStatus.DONE).length;
  const progress = proposed ? m.proposed : plan.status === wire.PartnerGroupPlanStatus.DONE ? m.done : `${done} / ${plan.steps.length}`;
  return <View style={[styles.planCard, { borderColor: colors.border, backgroundColor: colors.surface }, muted && styles.disabled]}><View style={styles.planEyebrow}><Text style={[styles.planEyebrowText, { color: colors.muted }]}>{m.plan}</Text><Text style={[styles.caption, { color: colors.muted }]}>{progress}</Text></View>
    <Text style={[styles.planTitle, { color: colors.ink }]}>{m.planIntro.replace("{count}", String(plan.steps.length))}</Text>
    <View>{plan.steps.map(step => { const partner = partners.find(item => item.partnerId === step.partnerId), editable = proposed || waiting && (step.status === wire.PartnerGroupStepStatus.PENDING || step.status === wire.PartnerGroupStepStatus.FAILED);
      const content = <><View style={styles.stepLead}>{proposed || muted ? <Text style={[styles.caption, { color: colors.muted }]}>{step.position + 1}</Text> : step.status === wire.PartnerGroupStepStatus.RUNNING ? <View style={[styles.runningDot, { backgroundColor: colors.accent }]} /> : <MobileGroupIcon name={step.status === wire.PartnerGroupStepStatus.DONE ? "check" : step.status === wire.PartnerGroupStepStatus.FAILED ? "failed" : "pending"} color={step.status === wire.PartnerGroupStepStatus.FAILED ? colors.negative : colors.muted} />}</View>
        <MobilePartnerAvatar closeUp preset={partner?.avatar} fallbackName={step.partnerName} partner={partner} colors={colors} size={24} /><Text numberOfLines={1} style={[styles.stepText, { color: colors.muted }]}><Text style={[styles.stepName, { color: colors.ink }]}>{step.partnerName}</Text>{" "}{step.task}</Text>
        {!proposed && !muted && step.status !== wire.PartnerGroupStepStatus.PENDING && <Text style={[styles.caption, { color: colors.muted }]}>{statuses[step.status]}</Text>}</>;
      return editable ? <Pressable key={step.position} accessibilityRole="button" accessibilityLabel={`${m.reassign} ${step.position + 1}`} accessibilityHint={`${step.partnerName} ${step.task}`} accessibilityState={{ disabled: locked }} disabled={locked} style={styles.stepRow} onPress={() => { selected.current = step; setEditing(step.position); }}>{content}</Pressable> : <View key={step.position} style={styles.stepRow}>{content}</View>;
    })}</View>
    {proposed && <><View style={styles.planActions}><View style={styles.grow}><MobileGroupAction label={m.dismiss} compact colors={colors} disabled={locked} onPress={() => void view.action(signal => view.api.planAction(group.id, plan, wire.PartnerGroupPlanAction.DISMISS, signal))} /></View><View style={styles.grow}><MobileGroupAction label={m.start} compact primary colors={colors} disabled={locked} onPress={() => void view.action(signal => view.api.planAction(group.id, plan, wire.PartnerGroupPlanAction.START, signal))} /></View></View><Text style={[styles.groupNotice, { color: colors.muted }]}>{m.pauseNote}</Text></>}
    {(muted || plan.status === wire.PartnerGroupPlanStatus.STOPPED) && <Text style={[styles.caption, { color: colors.muted }]}>{["", m.proposed, m.running, m.waiting, m.done, m.stopped, m.dismissed, m.superseded][plan.status]}</Text>}
    <MobileActionSheet visible={editing !== undefined && state.status === "ready"} items={[...group.members.filter(member => member.status === wire.PartnerGroupMemberStatus.ACTIVE).map(member => ({ id: `member:${member.partnerId}`, label: member.name, disabled: locked })), ...(proposed ? [{ id: "remove-step", label: m.remove, destructive: true, separatorBefore: true, disabled: locked || plan.steps.length <= 1 }] : [])]} colors={colors} locale={locale} onClose={() => setEditing(undefined)} onAction={id => { const step = selected.current; if (!step) return; const partnerId = id === "remove-step" ? undefined : id.slice("member:".length);
      if (partnerId === step.partnerId) return; void view.action(signal => view.api.planEdit(group.id, plan, step.position, id === "remove-step" ? wire.PartnerGroupPlanEditAction.REMOVE : wire.PartnerGroupPlanEditAction.REASSIGN, partnerId, signal)); }} />
  </View>;
}
function MobileGroupPlanFollowUp({ plan, view, group, partners, colors, locale }: { plan: wire.PartnerGroupPlan; view: GroupView; group: wire.PartnerGroupSummary; partners: readonly MobilePartnerDirectoryProfile[]; colors: MobilePartnersColors; locale: MobileSupportedLocale }) {
  const state = useSyncExternalStore(view.subscribe, () => view.state), m = wire.partnerGroupMessages(locale), current = plan.currentStep === undefined ? undefined : plan.steps[plan.currentStep];
  const failed = current?.status === wire.PartnerGroupStepStatus.FAILED, step = failed ? current : plan.steps[(plan.currentStep ?? -1) + 1];
  if (!step || !failed && current?.status !== wire.PartnerGroupStepStatus.DONE) return null;
  const partner = partners.find(item => item.partnerId === step.partnerId), locked = state.busy || state.status !== "ready", act = (action: wire.PartnerGroupPlanAction) => void view.action(signal => view.api.planAction(group.id, plan, action, signal));
  return <View style={[styles.planCard, { borderColor: colors.border, backgroundColor: colors.surface }]}><View style={styles.planEyebrow}><Text style={[styles.planEyebrowText, { color: colors.muted }]}>{failed ? m.failed : m.nextStep}</Text><Text style={[styles.caption, { color: colors.muted }]}>{step.position + 1} / {plan.steps.length}</Text></View>
    <View style={styles.followUpWho}><MobilePartnerAvatar closeUp preset={partner?.avatar} fallbackName={step.partnerName} partner={partner} colors={colors} size={24} /><Text numberOfLines={2} style={[styles.planTitle, styles.grow, { color: colors.ink }]}><Text style={{ fontWeight: "500" }}>{step.partnerName}</Text>{" "}{step.task}</Text></View>
    <View style={styles.planActions}><View style={styles.grow}><MobileGroupAction label={m.stop} compact colors={colors} disabled={locked} onPress={() => act(wire.PartnerGroupPlanAction.DISMISS)} /></View><View style={styles.grow}><MobileGroupAction label={failed ? m.retry : m.next} compact primary colors={colors} disabled={locked} onPress={() => act(failed ? wire.PartnerGroupPlanAction.RETRY : wire.PartnerGroupPlanAction.CONTINUE)} /></View></View>
  </View>;
}
function MobileGroupComposer({ view, group, colors, locale, transport, incomingDraftStore, running, composerRef, onSent }: { view: GroupView; group: wire.PartnerGroupSummary; colors: MobilePartnersColors; locale: MobileSupportedLocale; transport?: MobileGroupAttachmentTransport; incomingDraftStore?: GroupShareStore; running: boolean; composerRef: Ref<{ mentionPartner(id: string): void; quote(excerpt: wire.GroupQuote): void }>; onSent(): void }) {
  const state = useSyncExternalStore(view.subscribe, () => view.state), m = wire.partnerGroupMessages(locale);
  const [text, setText] = useState(""), [selection, setSelection] = useState<MobileComposerSelection>({ start: 0, end: 0 }), [files, setFiles] = useState<readonly MobileLocalComposerAttachment[]>([]), [division, setDivision] = useState(false);
  const [quotes, setQuotes] = useState<readonly wire.GroupQuote[]>([]);
  const outgoing = wire.formatGroupQuotes(quotes, text);
  const [picking, setPicking] = useState(false), [pickError, setPickError] = useState<string>(), [photos, setPhotos] = useState(false), [browsable, setBrowsable] = useState(false);
  const [more, setMore] = useState(false);
  const [image, setImage] = useState<{ session: MobileComposerImageEditorSession; attachment: MobileLocalComposerAttachment; transport: MobileGroupAttachmentTransport }>();
  useGroupOverlay(picking || photos || !!image || (more && state.status === "ready"));
  const input = useRef<MobileComposerRichInputHandle>(null), staged = useRef(files); staged.current = files;
  const draft = useMemo(() => plainTextMobileComposerDraft(text), [text]), draftRef = useRef(draft); draftRef.current = draft;
  const [inputHeight, setInputHeight] = useState(44), caret = selection.start;
  const paste = useRef<{ draft: typeof draft; count: number; transport: MobileGroupAttachmentTransport; abort: AbortController } | undefined>(undefined);
  const fileOwner = useRef(transport), nativePick = useRef<AbortController | undefined>(undefined); if (transport) fileOwner.current = transport;
  const uploads = useRef(new Map<string, wire.PartnerGroupAttachment>()), attempt = useRef<{ id: string; signature: string } | undefined>(undefined);
  const tracked = useRef<wire.PartnerGroupTrackedMention[]>([]);
  const searchMembers = useMemo(() => createPartnerMemberSearch(pinyinSearch,
    group.members.filter(member => member.status === wire.PartnerGroupMemberStatus.ACTIVE)), [group.members, view.api.ownerKey]);
  const hasDetail = state.detail?.detail?.group?.id === group.id;
  const disabled = picking || state.busy || state.status !== "ready" || !hasDetail || group.deleting, query = wire.findPartnerGroupMentionQuery(text, caret, group.members);
  const divisionBlocked = !!group.openPlan && group.openPlan.status !== wire.PartnerGroupPlanStatus.PROPOSED, showStop = running && !outgoing.trim() && !files.length;
  useEffect(() => () => { nativePick.current?.abort(); if (fileOwner.current) for (const file of staged.current) void fileOwner.current.remove(file).catch(() => undefined); }, []);
  useEffect(() => { if (state.status !== "ready" || paste.current && paste.current.transport.ownerKey !== transport?.ownerKey) {
    nativePick.current?.abort(); nativePick.current = undefined; paste.current = undefined; setPicking(false);
  } }, [state.status, transport?.ownerKey]);
  useEffect(() => { let active = true; if (transport) void transport.photoLibrary.directlyBrowsable().then(value => { if (active) setBrowsable(value); }).catch(() => undefined); return () => { active = false; }; }, [transport?.ownerKey]);
  const shareNotice = useIncomingGroupDraft(incomingDraftStore, transport?.profileId, group.id, !disabled, files, incoming => {
    if (incoming.text) {
      const next = [text, incoming.text].filter(Boolean).join("\n\n");
      setText(next); setSelection({ start: next.length, end: next.length });
    }
    if (incoming.files.length) setFiles(current => [...current, ...incoming.files]);
  }, locale);
  const pick = async (source: "files" | "photos" | "camera", assets?: readonly MobilePhotoLibraryAsset[]) => {
    if (disabled || !transport) return; const abort = nativePick.current = new AbortController(); setPicking(true); setPickError(undefined);
    try { const incoming = await transport.pick(group, files, abort.signal, source, assets); abort.signal.throwIfAborted(); setFiles(current => [...current, ...incoming]); setPhotos(false); }
    catch (error) { if (!abort.signal.aborted) { setPickError(String(error)); throw error; } }
    finally { if (nativePick.current === abort && !abort.signal.aborted) { nativePick.current = undefined; setPicking(false); } }
  };
  const send = () => void view.action(async signal => {
    const { mentions, ambiguousLabels } = wire.inspectPartnerGroupMentions(text, { members: group.members, tracked: tracked.current });
    const ambiguous = ambiguousLabels[0];
    if (ambiguous) throw new Error(m.ambiguousMention.replace("{name}", () => ambiguous));
    const signature = JSON.stringify([outgoing, division, files.map(file => [file.attachmentId, file.sha256Hex]), mentions]); if (attempt.current?.signature !== signature) attempt.current = { id: view.api.newRequestId(), signature };
    const attachments: wire.PartnerGroupAttachment[] = [];
    for (const file of files) { let uploaded = uploads.current.get(file.attachmentId); if (!uploaded) { if (!transport) throw new Error(m.unavailable); uploaded = await transport.upload(file, signal); uploads.current.set(file.attachmentId, uploaded); } attachments.push(uploaded); }
    await view.api.send(view.group() ?? group, { text: outgoing, attachments, division, mentions }, attempt.current.id, signal); setQuotes([]); setText(""); setSelection({ start: 0, end: 0 }); setFiles([]); setDivision(false); uploads.current.clear(); attempt.current = undefined; tracked.current = [];
    if (transport) await Promise.all(files.map(file => transport.remove(file))); onSent();
  });
  const editText = (next: string, range: MobileComposerSelection) => {
    tracked.current = wire.retainPartnerGroupTrackedMentions(text, next, tracked.current, range);
    setText(next);
  };
  const insertMention = (base: string, range: { start: number; end: number }, name: string, partnerId?: string) => {
    const result = wire.insertPartnerGroupMention(base, range, name, tracked.current, partnerId);
    if (result.text.length > 8000) return;
    tracked.current = result.tracked;
    setText(result.text); setSelection({ start: result.caret, end: result.caret }); input.current?.focus();
  };
  const mention = (name: string, partnerId?: string) => {
    if (query && !disabled) insertMention(text, { start: query.start, end: caret }, name, partnerId);
  };
  useImperativeHandle(composerRef, () => ({
    quote(excerpt) {
      if (disabled || AppState.currentState !== "active" || view.group()?.id !== group.id) return;
      setQuotes(current => [...current, excerpt]);
      input.current?.focus();
    },
    mentionPartner(id) {
      if (disabled || AppState.currentState !== "active" || view.group()?.id !== group.id) return;
      const member = group.members.find(item => item.partnerId === id);
      if (!member?.name.trim()) return;
      const base = text && !/\s$/u.test(text) ? text + " " : text;
      insertMention(base, { start: base.length, end: base.length }, member.name.trim(), id);
    }
  }));
  // Preserve the draft for this group without exposing an unavailable group's input or recipients.
  if (!hasDetail) return null;
  return <View style={[styles.composer, { backgroundColor: colors.canvas ?? colors.background }]}>
    <MobileGroupQuotes quotes={quotes} colors={colors} locale={locale} disabled={disabled}
      remove={index => setQuotes(current => current.filter((_, i) => i !== index))} />
    {division && <View style={styles.divisionTagRow}><View style={[styles.divisionTag, { backgroundColor: colors.brandBackground }]}><Text style={[styles.caption, { color: colors.ink }]}>{m.divisionTag}</Text><GroupIconAction label={m.removeDivision} name="close" colors={colors} disabled={disabled} onPress={() => { setDivision(false); input.current?.focus(); }} /></View></View>}
    {files.length > 0 && <ScrollView horizontal keyboardShouldPersistTaps="handled"><View style={styles.choices}>{files.map(file => <View key={file.attachmentId} style={styles.choices}>
      {file.kind === "image" && transport && <MobileGroupAction label={file.fileName} colors={colors} disabled={disabled} onPress={() => void view.action(async signal => { const session = await transport.prepareImage(group, file, signal); setImage({ session, attachment: file, transport }); }, false)} />}
      <MobileGroupAction label={`${file.fileName} ×`} colors={colors} disabled={disabled} onPress={() => { setFiles(current => current.filter(item => item.attachmentId !== file.attachmentId)); uploads.current.delete(file.attachmentId); if (transport) void transport.remove(file).catch(() => undefined); }} />
    </View>)}</View></ScrollView>}
    {query && <ScrollView style={styles.mentionPicker} keyboardShouldPersistTaps="handled"><MobileGroupAction label="@all" colors={colors} onPress={() => mention("all")} />{searchMembers(query.query).map(member => <MobileGroupAction key={member.partnerId} label={member.name} colors={colors} onPress={() => mention(member.name, member.partnerId)} />)}</ScrollView>}
    <View style={[styles.composerRow, { backgroundColor: colors.surface, borderColor: colors.border }]}><GroupIconAction label={m.more} name="plus" colors={colors} disabled={disabled} onPress={() => setMore(true)} /><View testID="partnerGroups.composer" style={styles.grow}><MobileComposerRichInput ref={input} draft={draft} selection={selection} locale={locale} editable={!disabled} ownerKey={`${view.api.ownerKey}:${group.id}:composer`}
      accessibilityLabel={m.placeholder} placeholder={m.placeholder} height={inputHeight} maxHeight={180} onHeightChange={setInputHeight} onError={setPickError}
      theme={{ background: colors.surface, border: colors.border, chip: colors.brandBackground, focus: colors.accent, placeholder: colors.muted, text: colors.ink, textSecondary: colors.muted }}
      onEdit={(result, source) => { if (disabled || draftRef.current !== source) return; const next = result.draft.text.slice(0, Math.max(text.length, 8000));
        editText(next, { start: Math.min(selection.start, result.selection.start), end: selection.end });
        setSelection({ start: Math.min(next.length, result.selection.start), end: Math.min(next.length, result.selection.end) }); }}
      onSelectionChange={(next, source) => { if (draftRef.current === source) setSelection(next); }}
      onPasteText={request => { void (async () => { const value = request.text ?? await (await import("expo-clipboard")).getStringAsync();
        if (disabled || draftRef.current !== request.draft) return; const result = replaceMobileComposerRange(request.draft, request.selection, value.slice(0, Math.max(0, 8000 - request.draft.text.length + request.selection.end - request.selection.start))); editText(result.draft.text, request.selection); setSelection(result.selection);
      })().catch(error => setPickError(String(error))); }}
      onPasteImagesStart={request => { if (disabled || !transport || paste.current || request.draft !== draftRef.current || request.count < 1 || files.length + request.count > 20) return false;
        const abort = nativePick.current = new AbortController(); paste.current = { draft: request.draft, count: request.count, transport, abort }; setPicking(true); setPickError(undefined); return true; }}
      onPasteImagesCancel={source => { const pending = paste.current; if (pending?.draft !== source) return; paste.current = undefined; pending.abort.abort(); if (nativePick.current === pending.abort) nativePick.current = undefined; setPicking(false); }}
      onPasteImages={request => { const pending = paste.current; if (!pending || request.draft !== pending.draft || request.images.length !== pending.count) return;
        void pending.transport.paste(group, staged.current, request.images, pending.abort.signal).then(async incoming => {
          if (pending.abort.signal.aborted || paste.current !== pending || draftRef.current !== pending.draft) { await Promise.all(incoming.map(item => pending.transport.remove(item))); return; }
          setFiles(current => [...current, ...incoming]);
        }).catch(error => { if (!pending.abort.signal.aborted) setPickError(String(error)); }).finally(() => {
          if (paste.current === pending) { paste.current = undefined; if (nativePick.current === pending.abort) nativePick.current = undefined; setPicking(false); }
        }); }} /></View><GroupIconAction label={showStop ? m.stop : m.send} name={showStop ? "stop" : "send"} primary colors={colors} disabled={disabled || outgoing.length > 8000 || !showStop && (!outgoing.trim() && !files.length || division && divisionBlocked)} onPress={() => showStop ? void view.action(signal => view.api.stop(group.id, signal)) : send()} /></View>
    {shareNotice && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{shareNotice}</Text>}
    {outgoing.length > 8000 && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{outgoing.length} / 8000</Text>}
    {pickError && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{pickError}</Text>}
    <MobileActionSheet visible={more && state.status === "ready"} items={[...(transport ? [
      { id: "files", label: m.attach, disabled: disabled || files.length >= 20 }, { id: "camera", label: mobileMessage(locale, "composer.takePhoto"), disabled: disabled || files.length >= 20 },
      { id: "photos", label: mobileMessage(locale, "attachments.source.photos"), disabled: disabled || files.length >= 20 }
    ] : []), { id: "division", label: m.divide, disabled: disabled || divisionBlocked, separatorBefore: !!transport }]} colors={colors} locale={locale} onClose={() => setMore(false)} onAction={action => {
      if (disabled) return; if (action === "division") { setDivision(true); input.current?.focus(); } else if (action === "photos" && browsable) setPhotos(true); else if (action === "photos" || action === "camera" || action === "files") void pick(action).catch(() => undefined);
    }} />
    {photos && fileOwner.current && <MobilePhotoLibrarySheet visible ownerKey={fileOwner.current.ownerKey} maximumSelection={20 - files.length} colors={colors} locale={locale} library={fileOwner.current.photoLibrary} onAdd={assets => pick("photos", assets)} onClose={() => setPhotos(false)} />}
    {image && <MobileImageLightbox session={image.session} locale={locale} onClose={() => { image.transport.cancelImage(image.session.leaseId); setImage(undefined); }} onSave={async (strokes, burned, signal) => {
      await view.action(async ownedSignal => { signal.throwIfAborted(); const replacement = await image.transport.commitImage(group, image.session.leaseId, image.attachment, strokes, burned, ownedSignal); signal.throwIfAborted();
        setFiles(current => current.map(file => file.attachmentId === image.attachment.attachmentId ? replacement : file)); uploads.current.delete(image.attachment.attachmentId);
        await image.transport.removeReplacedImage(image.attachment, replacement); setImage(undefined); }, false, true);
    }} />}
  </View>;
}
function MobilePartnerGroupSettings({ view, group, partners, colors, locale, onBack, onDeleted }: { view: GroupView; group: wire.PartnerGroupSummary; partners: readonly MobilePartnerDirectoryProfile[]; colors: MobilePartnersColors; locale: MobileSupportedLocale; onBack(): void; onDeleted(): void }) {
  const state = useSyncExternalStore(view.subscribe, () => view.state), m = wire.partnerGroupMessages(locale), [name, setName] = useState(group.name), [ids, setIds] = useState(group.members.map(member => member.partnerId));
  const locked = state.busy || state.status !== "ready", current = () => view.group() ?? group;
  const update = (patch: wire.PartnerGroupSettingsPatch) => void view.action(signal => view.api.update(current(), patch, signal));
  return <View style={[styles.screen, { backgroundColor: colors.background }]}><View style={styles.header}><MobileGroupAction label={m.back} colors={colors} onPress={onBack} /><Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{m.settings}</Text></View>
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {group.supportsGroupAvatar && <MobilePartnerGroupAvatarSettings key={JSON.stringify([view.api.ownerKey, group.id])} m={m} colors={colors} busy={locked} refreshing={state.refreshing}
        revision={group.revision?.value} avatar={group.avatarSha256}
        picture={<GroupAvatars group={group} partners={partners} colors={colors} api={view.api} />}
        update={async (value, signal) => { await view.action(actionSignal => view.api.update(group, { avatarSelection: { value } }, AbortSignal.any([actionSignal, signal])), true, true); }} />}
      <Text style={{ color: colors.ink }}>{m.name}</Text><TextInput accessibilityLabel={m.name} value={name} onChangeText={setName} maxLength={40} editable={!locked} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
      <MobileGroupAction label={m.save} colors={colors} disabled={locked || !name.trim()} onPress={() => update({ name: name.trim() })} />
      <Text style={{ color: colors.ink }}>{m.replyMode}</Text><View style={styles.choices}>{[[wire.PartnerGroupReplyMode.ALL, m.all], [wire.PartnerGroupReplyMode.MENTIONED, m.mentioned]].map(([value, label]) => <MobileGroupAction key={value} label={String(label)} colors={colors} disabled={locked} selected={group.replyMode === value} onPress={() => update({ replyMode: Number(value) })} />)}</View>
      <Text style={{ color: colors.ink }}>{m.speaking}</Text><View style={styles.choices}>{[[wire.PartnerGroupSpeakingMode.AUTO, m.auto], [wire.PartnerGroupSpeakingMode.SEQUENTIAL, m.sequential]].map(([value, label]) => <MobileGroupAction key={value} label={String(label)} colors={colors} disabled={locked} selected={group.speakingMode === value} onPress={() => update({ speakingMode: Number(value) })} />)}</View>
      <Text style={{ color: colors.ink }}>{m.organizer}</Text><View style={styles.choices}><MobileGroupAction label={m.automatic} colors={colors} disabled={locked} selected={!group.organizerPartnerId} onPress={() => update({ organizerSelection: { case: "clearOrganizer", value: true } })} />
        {group.members.map(member => <MobileGroupAction key={member.partnerId} label={member.name} colors={colors} disabled={locked} selected={member.partnerId === group.organizerPartnerId} onPress={() => update({ organizerSelection: { case: "organizerPartnerId", value: member.partnerId } })} />)}</View>
      <Text style={{ color: colors.ink }}>{m.membersHint}</Text><View style={styles.choices}>{partners.filter(partner => partner.lifecycle !== "archived").map(partner => <MobileGroupAction key={partner.partnerId} label={partner.displayName} colors={colors} disabled={locked || ids.length >= 6 && !ids.includes(partner.partnerId)} selected={ids.includes(partner.partnerId)} onPress={() => setIds(current => current.includes(partner.partnerId) ? current.filter(id => id !== partner.partnerId) : [...current, partner.partnerId])} />)}</View>
      <MobileGroupAction label={m.save} colors={colors} disabled={locked || ids.length < 2 || ids.length > 6} onPress={() => void view.action(signal => view.api.members(current(), ids, signal))} />
      {group.projectDirName && <Text style={{ color: colors.muted }}>{m.project} · {group.projectDirName}</Text>}
      {state.error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{state.unsupported ? m.unsupported : state.error}</Text>}<Text style={{ color: colors.muted }}>{m.deleteHint}</Text>
      <MobileGroupAction label={m.delete} colors={colors} disabled={locked} onPress={() => Alert.alert(m.confirmDelete, m.deleteHint, [{ text: m.cancel, style: "cancel" }, { text: m.delete, style: "destructive", onPress: () => void view.action(async signal => { await view.api.remove(current(), signal); onDeleted(); }) }])} />
    </ScrollView></View>;
}
const styles = StyleSheet.create({
  screen: { flex: 1 }, header: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth }, title: { fontSize: 18, lineHeight: 26, fontWeight: "600" }, grow: { flex: 1, minWidth: 0 }, content: { padding: 16, gap: 12 },
  action: { borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control, paddingHorizontal: 12, paddingVertical: 10, minHeight: 44, justifyContent: "center" }, actionText: { fontSize: 15, lineHeight: 20 }, compactAction: { minHeight: 44, paddingVertical: 8, borderRadius: mobileRadius.control, alignItems: "center" }, iconAction: { width: 44, height: 44, borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" }, disabled: { opacity: .45 }, choices: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control, minHeight: 44, padding: 12, fontSize: 16 }, composerInput: { maxHeight: 180 }, directoryRow: { flexDirection: "row", alignItems: "center", gap: 12, padding: 16, borderBottomWidth: StyleSheet.hairlineWidth }, directoryRowMain: { flexDirection: "row", alignItems: "center", gap: 12 },
  avatars: { width: 60, height: 56, flexDirection: "row", flexWrap: "wrap" }, avatar: { width: 30, height: 28 },
  field: { gap: 8 }, notice: { padding: 12, gap: 8 }, center: { flex: 1, justifyContent: "center", alignItems: "center", gap: 12 },
  chatTitle: { fontSize: 16, lineHeight: 22, fontWeight: "500" }, caption: { fontSize: 12, lineHeight: 18 }, body: { fontSize: 17, lineHeight: 26 },
  timeline: { flexGrow: 1, justifyContent: "flex-end", gap: 16, paddingHorizontal: 16, paddingVertical: 12 }, timelineFooter: { gap: 16 }, timelineItem: { gap: 16 }, time: { fontSize: 12, lineHeight: 18, textAlign: "center" }, partnerContinued: { marginTop: -8 }, avatarSpacer: { width: 28 },
  partnerMessage: { flexDirection: "row", alignItems: "flex-start", gap: 10 }, partnerBody: { flex: 1, minWidth: 0, gap: 4 }, authorRow: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28 }, authorName: { fontSize: 15, lineHeight: 28, fontWeight: "500" },
  organizerBadge: { borderRadius: 0, paddingHorizontal: 8 }, organizerText: { fontSize: 11, lineHeight: 16, fontWeight: "600" },
  userMessage: { flexDirection: "row", justifyContent: "flex-end" }, userColumn: { flex: 1, minWidth: 0, alignItems: "flex-end", gap: 4 }, userBubble: { maxWidth: "86%", borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control, paddingHorizontal: 12, paddingVertical: 8 },
  groupNotice: { fontSize: 13, lineHeight: 18, textAlign: "center" }, dividerRow: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 }, dividerLine: { flex: 1, minWidth: 16, height: StyleSheet.hairlineWidth },
  planCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.panel, padding: 16, gap: 4, overflow: "hidden" }, planEyebrow: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 18 }, planEyebrowText: { flex: 1, fontSize: 13, lineHeight: 18, fontWeight: "500" }, planTitle: { fontSize: 16, lineHeight: 22, marginTop: 2 },
  stepRow: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }, stepLead: { width: 16, alignItems: "center", justifyContent: "center" }, stepText: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 20 }, stepName: { fontWeight: "500" }, runningDot: { width: 8, height: 8, borderRadius: mobileRadius.pip },
  planActions: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 }, indented: { paddingLeft: 38 }, followUpWho: { flexDirection: "row", alignItems: "flex-start", gap: 8, marginTop: 2 },
  fileChip: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 44, maxWidth: "100%", paddingHorizontal: 12, borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth },
  composer: { paddingHorizontal: 16, paddingVertical: 8, gap: 8 }, composerRow: { flexDirection: "row", alignItems: "flex-end", gap: 8, padding: 6, borderRadius: mobileRadius.panel, borderWidth: StyleSheet.hairlineWidth }, divisionTagRow: { flexDirection: "row" }, divisionTag: { flexDirection: "row", alignItems: "center", gap: 4, borderRadius: mobileRadius.control, paddingLeft: 8 }, mentionPicker: { maxHeight: 220 }
});
