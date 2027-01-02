import { textComposerEnter } from "./composer-behavior.js";
import { SidebarGroups, useGroupListView } from "./SidebarPartnerView.js";
import { randomUuid } from "../web-crypto.js";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type ReactNode } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { create, equals } from "@bufbuild/protobuf";
import * as wire from "@joko/contracts";
import { createPartnerMemberSearch } from "@joko/contracts";
import * as pinyinSearch from "pinyin-pro";
import { Plus, Users, Settings, Send, Square, ArrowLeft, BellOff } from "lucide-react";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { LocalHiddenGroups, useGroupVisibility } from "./LocalHiddenGroups.js";
import { networkPinId, useNetworkDirectoryActions } from "./PartnerNetworkDirectory.js";
import { withLocalReceiptLock } from "../local-state.js";
import { GroupConversationRow, latestPartnerPin, orderedGroups, setGroupPinned, useGroupPins, useGroupSettings } from "./PartnerGroupPins.js";
import { networkNoticeMatches } from "../partner-network-notifications.js";
import type { PartnerNetworkApi } from "../partner-network-api.js";
import { showPartnerNetworkHtml } from "../partner-network-html-preview.js";
import { PartnerNetworkEntryJournal } from "../partner-network-entry-journal.js";
import type { PartnerProfileView, TimelineItemView, AttachmentDraft } from "../model.js";
import type { Translator } from "./types.js";
import { ConversationLinks } from "./ConversationLink.js";
import { GroupAttachmentContext } from "./TimelineReferenceContent.js";
import { CopyGroupMessage, GroupDraftQuotes, GroupQuotes, NetworkMessageText } from "./GroupQuotes.js";
import { Button, IconButton, Modal, Spinner } from "./ui.js";
import { ShareSelectionBar } from "./ShareSelectionBar.js";
import { ComposerAttachmentTray } from "./ComposerAttachmentTray.js";
import { editImageAttachment, materializeImageAttachment } from "../image-attachment.js";
import { sameImageAnnotationStrokes } from "../image-annotations.js";
import { WorkspaceImageLightbox } from "./WorkspaceImageLightbox.js";
import { NativeFileActionsMenu, type NativeArtifactFileActions } from "./NativeFileCopyMenu.js";
import { captureNativeFileOpen, NATIVE_FILE_OPEN_MAXIMUM_BYTES, openNativeArtifactFile, openNativeArtifactFileWithApplication } from "../native-file-actions.js";
import { readPartnerNetworkAttachmentBytes } from "../partner-network-media.js";
import { NetworkPlanCard, NetworkPlanFollowUp, NetworkProjectSetting } from "./PartnerNetworkPlan.js";
import { NetworkOwnerControls } from "./PartnerNetworkOwnerControls.js";
import { discardNetworkDrafts, networkDraftScope, readNetworkDraft, watchNetworkDraftRemoval, writeNetworkDraft, type NetworkComposerDraft } from "../partner-network-drafts.js";
import { usePartnerNetworkFailures } from "../use-partner-network-failures.js";
import { observePartnerTimelineExposure, partnerTimelineExposed } from "../partner-group-visibility.js";
import { PartnerGroupAvatar, PartnerGroupAvatarSettings } from "./PartnerGroupAvatar.js";
import "./partner-network.css";
import "./partner-groups.css";

type Copy = ReturnType<typeof wire.partnerNetworkMessages>;
export function partnerNetworkRoute(room: wire.PartnerNetworkRoom): string { return wire.networkGroupRoute(room); }
function mentionKey(option: wire.NetworkMentionOption) { return option.kind === "member" ? "actor:" + option.actorId : option.kind; }
function MemberPhoto({ api, room, id }: { api: PartnerNetworkApi; room: wire.PartnerNetworkRoom; id: string }) {
  const actor = room.members.find(member => member.id === id && member.state === "joined");
  if (!actor?.avatarSha256 || !room.supportsMemberAvatar || room.availability !== "available" || room.state === "dissolved") return null;
  return <PartnerGroupAvatar owner={api} groupKey={wire.partnerMemberPhotoKey(room, actor)} sha256={actor.avatarSha256}
    read={signal => wire.readPartnerMemberPhoto(api, room, actor, signal,
      async (request, readSignal) => (await api.readPartnerNetworkAvatar(request, { signal: readSignal })).jpeg)} />;
}

function NetworkAvatar({ api, room }: { api: PartnerNetworkApi; room: wire.PartnerNetworkRoom }) {
  return <PartnerGroupAvatar owner={api} groupKey={networkPinId(room)} sha256={room.availability === "available" ? room.avatarSha256 : undefined}
    read={async signal => (await api.readPartnerNetworkAvatar({ roomId: room.id, joinId: room.joinId, sha256: room.avatarSha256 }, { signal })).jpeg}
    fallback={<Users />} />;
}
function routeKey(value: string): { roomId: string; joinId: string } {
  const parsed = /^network:(host|[A-Za-z0-9-]+):([A-Za-z0-9-]+)$/u.exec(value);
  if (!parsed) throw new Error("The conversation route is invalid."); return { roomId: parsed[2]!, joinId: parsed[1] === "host" ? "" : parsed[1]! };
}
function accessRejected(error: unknown): boolean {
  return error instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(error.code);
}
function errorText(error: unknown, m: Copy): string {
  return accessRejected(error) ? m.denied : m.unavailable;
}
export function usePartnerNetworkDirectory(api: PartnerNetworkApi | undefined) {
  const [result, setResult] = useState<{ api: PartnerNetworkApi; rooms: wire.PartnerNetworkRoom[] }>();
  const [failure, setFailure] = useState<{ api: PartnerNetworkApi; reason: unknown; denied: boolean }>();
  const [refresh, setRefresh] = useState(0);
  const rejected = useRef<PartnerNetworkApi | undefined>(undefined);
  useEffect(() => {
    if (rejected.current !== api) rejected.current = undefined;
    if (!api) return; const lifetime = new AbortController(); let reading = false;
    const read = async () => { if (reading || lifetime.signal.aborted || document.visibilityState === "hidden") return; reading = true;
      try {
        const result = await api.listPartnerNetwork({}, { signal: lifetime.signal });
        if (lifetime.signal.aborted) return;
        const rooms = result.rooms.map(wire.partnerNetworkDirectoryRoom);
        rejected.current = undefined;
        setResult({ api, rooms });
        setFailure(undefined);
      } catch (reason) {
        if (lifetime.signal.aborted) return;
        if (accessRejected(reason)) rejected.current = api;
        // A transport failure during a manual retry cannot restore access.
        if (rejected.current === api) {
          setResult(undefined);
          stop();
        }
        setFailure({ api, reason, denied: rejected.current === api });
      } finally { reading = false; }
    };
    const timer = setInterval(() => { void read(); }, 5_000);
    document.addEventListener("visibilitychange", read);
    const stop = () => { lifetime.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", read); };
    void read();
    return stop;
  }, [api, refresh]);
  const current = failure?.api === api ? failure : undefined;
  return { rooms: result?.api === api ? result?.rooms : undefined, error: current?.reason, denied: current?.denied,
    refresh: () => setRefresh(value => value + 1) };
}
function NetworkIndicator({ room, m, icons = false }: { room: wire.PartnerNetworkRoom; m: Copy; icons?: boolean }) {
  const indicator = wire.partnerNetworkIndicator(room);
  if (!indicator) return null;
  if (indicator.kind === "muted") {
    const label = indicator.mode === "none" ? m.notifyNone : m.notifyMentions;
    return icons ? null : <span className="partner-group-muted" role="img" aria-label={label} title={label}><BellOff size={15} aria-hidden="true" /></span>;
  }
  const mention = indicator.kind === "mention";
  const label = (mention ? m.mentionedYou + " · " : "") + m.unreadMessages.replace("{count}", String(indicator.count));
  if (icons) return mention ? <span className="partner-group-unread partner-group-mention" role="img" aria-label={label} /> : null;
  return <span className={`partner-group-count${mention ? " partner-group-mention" : ""}`} role="img" aria-label={label} title={label}>
    {mention && "@"}{indicator.count > 99n ? "99+" : String(indicator.count)}
  </span>;
}

export function PartnerNetworkNavigation({ controller, onClose, children }: {
  controller: AppController; onClose(): void; children: ReactNode;
}): JSX.Element {
  const { icons } = useGroupListView();
  const api = controller.partnerNetwork, { rooms, refresh, error, denied } = usePartnerNetworkDirectory(api), m = wire.partnerNetworkMessages(controller.state.effectiveLocale);
  const lifecycle = useNetworkDirectoryActions(controller, error === undefined ? rooms : undefined, refresh);
  const pins = useGroupPins(controller.state.activeProfile);
  const visibility = useGroupVisibility(controller);
  const partnerPin = latestPartnerPin(controller.state.partnerSources);
  const hidden = error === undefined && rooms?.some(wire.isHiddenPartnerNetworkGroup);
  const route = controller.state.route;
  const active = route.kind === "partners" ? route.groupId : undefined;
  const profile = controller.state.connectionState === "connected" ? controller.state.activeProfile : undefined;
  const rows = api && !denied ? (rooms ?? []).filter(room => !room.removedFromList && room.state === "active").map(room => {
    const id = networkPinId(room), indicator = wire.partnerNetworkIndicator(room);
    return {
      key: "network:" + id, route: profile && error === undefined && room.availability === "available" ? partnerNetworkRoute(room) : undefined,
      name: room.name, count: indicator?.kind === "ordinary" ? indicator.count : 0n,
      hiddenHere: room.availability !== "denied" ? visibility.hidden(id, room.name, "network", !!profile && error === undefined) : undefined,
      activityAt: Number(room.updatedAtMs), pinnedAt: pins.get(id), active: partnerNetworkRoute(room) === active,
      confirmedPin: error === undefined && room.availability !== "denied" && pins.has(id),
      mentioned: indicator?.kind === "mention" ? m.mentionedYou : undefined,
      node: <GroupConversationRow controller={controller} revision={room.revision} profile={error === undefined && room.availability !== "denied" ? profile : undefined}
        scope={controller.state.connectionGeneration + ":" + room.revision} id={id} route={partnerNetworkRoute(room)}
        name={room.name} pinnedAt={pins.get(id)} locale={controller.state.effectiveLocale} partnerPin={partnerPin}
        icons={icons} active={active === partnerNetworkRoute(room)} hide={visibility.hide}
        actions={lifecycle.actions(room)}
        settings={{ label: m.settings, open: () => { controller.navigate({ kind: "partners", groupId: partnerNetworkRoute(room), groupSettings: true }); onClose(); } }}
        activate={() => { controller.navigate({ kind: "partners", groupId: partnerNetworkRoute(room) }); onClose(); }}>
        <NetworkAvatar api={api} room={room} /><span className={icons ? "sr-only" : undefined}><strong>{room.name}</strong><small>{room.availability === "denied" ? m.denied : room.members.filter(member => member.state === "joined").map(member => wire.partnerNetworkActorName(member, room)).join(" · ")}</small></span>
        <NetworkIndicator room={room} m={m} icons={icons} />
      </GroupConversationRow>
    };
  }) : [];
  return <SidebarGroups rows={rows}>
    {children}
    {lifecycle.error && <p role="alert">{lifecycle.error}</p>}
    {api && (denied || profile && (hidden || rows.length > 0)) && <section className="partner-groups-navigation" aria-label={m.title}>
      {denied ? <p role="alert">{errorText(error, m)} <Button onClick={refresh}>{m.refresh}</Button></p>
        : <HiddenGroupsAction api={api} m={m} refresh={refresh} visible={hidden} />}
    </section>}
  </SidebarGroups>;
}
export function PartnerNetworkSection({ controller, partners }: { controller: AppController; partners: readonly PartnerProfileView[] }): JSX.Element | null {
  const api = controller.partnerNetwork, m = wire.partnerNetworkMessages(controller.state.effectiveLocale), directory = usePartnerNetworkDirectory(api);
  const lifecycle = useNetworkDirectoryActions(controller, directory.error === undefined ? directory.rooms : undefined, directory.refresh);
  const pins = useGroupPins(controller.state.activeProfile);
  const visibility = useGroupVisibility(controller);
  const owner = JSON.stringify([controller.state.activeProfile?.serverId, controller.state.activeProfile?.id, controller.state.activeProfile?.deviceId]);
  const [dialog, setDialog] = useState<{ kind: "create" | "join"; owner: string; api: PartnerNetworkApi }>(), [search, setSearch] = useState(""), [history, setHistory] = useState(false);
  const denied = directory.denied;
  useLayoutEffect(() => { if (dialog && (denied || dialog.api !== api || dialog.owner !== owner)) setDialog(undefined); }, [api, owner, dialog, denied]);
  if (!api) return null;
  if (denied) return <section className="partner-groups-section partner-network-section" aria-label={m.title}>
    <p role="alert">{errorText(directory.error, m)} <Button onClick={directory.refresh}>{m.refresh}</Button></p>
  </section>;
  const profile = controller.state.connectionState === "connected" && directory.error === undefined ? controller.state.activeProfile : undefined;
  const partnerPin = latestPartnerPin(controller.state.partnerSources, partners);
  const hidden = (directory.rooms ?? []).flatMap(room => !room.removedFromList && room.state === "active" && room.availability !== "denied"
    ? visibility.hidden(networkPinId(room), room.name, "network", !!profile) ?? [] : []);
  const filteredRooms = directory.rooms?.filter(room => !room.removedFromList && !hidden.some(row => row.id === networkPinId(room))
    && (history || room.state === "active") && [room.name, room.topic, room.description, ...room.members.map(member => wire.partnerNetworkActorName(member, room))].some(value => value.toLocaleLowerCase().includes(search.toLocaleLowerCase())));
  const rooms = filteredRooms === undefined ? undefined : orderedGroups(filteredRooms, pins, networkPinId);
  return <section className="partner-groups-section partner-network-section" aria-label={m.title}>
    <header><h2><Users aria-hidden="true" />{m.title}</h2>{directory.rooms !== undefined && <div>
      {profile && <HiddenGroupsAction api={api} m={m} refresh={directory.refresh} visible />}
      <Button onClick={() => setDialog({ kind: "create", owner, api })}><Plus aria-hidden="true" />{m.create}</Button><Button onClick={() => setDialog({ kind: "join", owner, api })}>{m.join}</Button></div>}</header>
    <input aria-label={m.search} placeholder={m.search} value={search} onChange={event => setSearch(event.target.value)} />
    <label className="partner-group-check"><input type="checkbox" checked={history} onChange={event => setHistory(event.target.checked)} />{m.showArchived}</label>
    <LocalHiddenGroups groups={hidden} t={(key, values) => translate(controller.state.effectiveLocale, key, values)} />
    {lifecycle.error && <p role="alert">{lifecycle.error}</p>}
    {directory.error !== undefined && <p role="alert">{errorText(directory.error, m)} <Button onClick={directory.refresh}>{m.refresh}</Button></p>}
    {!directory.rooms && !directory.error && <Spinner />}
    {directory.rooms?.map(room => wire.partnerNetworkApplication(room) && <NetworkApplication key={networkPinId(room)}
      room={room} api={api} m={m} refresh={directory.refresh} />)}
    {rooms?.length === 0 && !directory.rooms?.some(wire.partnerNetworkApplication) && <p>{m.empty}</p>}
    <div className="partner-group-directory">{rooms?.map(room =>
      <GroupConversationRow controller={controller} revision={room.revision} key={networkPinId(room)} profile={room.availability !== "denied" ? profile : undefined}
        scope={controller.state.connectionGeneration + ":" + room.revision} id={networkPinId(room)} route={partnerNetworkRoute(room)}
        name={room.name} pinnedAt={pins.get(networkPinId(room))} locale={controller.state.effectiveLocale} partnerPin={partnerPin}
        canPin={room.state === "active" || pins.has(networkPinId(room))}
        hide={room.state === "active" ? visibility.hide : undefined}
        actions={lifecycle.actions(room, history)}
        settings={{ label: m.settings, open: () => controller.navigate({ kind: "partners", groupId: partnerNetworkRoute(room), groupSettings: true }) }}
        activate={() => controller.navigate({ kind: "partners", groupId: partnerNetworkRoute(room) })}>
        <NetworkAvatar api={api} room={room} /><span><strong>{room.name}</strong><small>{room.availability === "denied" ? m.denied : room.state === "archived" ? m.archived : room.state === "dissolved" ? m.dissolved : room.members.filter(member => member.state === "joined").map(member => wire.partnerNetworkActorName(member, room)).join(" · ")}</small></span><NetworkIndicator room={room} m={m} />
      </GroupConversationRow>)}</div>
    {dialog && dialog.api === api && dialog.owner === owner && <NetworkEntry api={api} m={m} kind={dialog.kind} partners={partners} owner={owner} onClose={() => setDialog(undefined)} onJoined={room => { setDialog(undefined); directory.refresh(); if (!wire.partnerNetworkApplication(room)) controller.navigate({ kind: "partners", groupId: partnerNetworkRoute(room) }); }} />}
  </section>;
}
function HiddenGroupsAction({ api, m, refresh, visible }: {
  api: PartnerNetworkApi; m: Copy; refresh(): void; visible?: boolean;
}) {
  const [owner, setOwner] = useState<PartnerNetworkApi>();
  const [, update] = useState(0);
  const groups = useMemo(() => new wire.HiddenPartnerNetworkGroups(api, randomUuid, () => update(value => value + 1), refresh), [api]);
  const open = owner === api;
  useLayoutEffect(() => {
    if (open) return groups.start();
    setOwner(undefined);
  }, [open, groups]);
  return <>
    {visible && <Button tone="ghost" onClick={() => setOwner(api)}>{m.hiddenGroups}</Button>}
    {open && <Modal open showClose closeLabel={m.close} title={m.hiddenGroups} onClose={() => setOwner(undefined)}>
      <div className="partner-group-form">
        {groups.error && <p role="alert">{m[groups.error]}</p>}
        {groups.busy ? <p role="status">{m.loading}</p> : !groups.error && !groups.rooms.length && <p>{m.hiddenEmpty}</p>}
        <div className="partner-network-hidden-list">{groups.rooms.map(room =>
          <div className="partner-group-pin-row" key={networkPinId(room)}>
            <span>{room.name}</span>
            <Button aria-label={m.restoreList + " · " + room.name} disabled={groups.busy} onClick={() => void groups.run(room)}>{m.restoreList}</Button>
          </div>)}</div>
        <Button disabled={groups.busy} onClick={() => void groups.run()}>{m.refresh}</Button>
      </div>
    </Modal>}
  </>;
}
function NetworkApplication({ room, api, m, refresh }: { room: wire.PartnerNetworkRoom; api: PartnerNetworkApi; m: Copy; refresh(): void }) {
  const request = wire.partnerNetworkApplication(room), [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const scope = useRef(new AbortController());
  useLayoutEffect(() => { const controller = new AbortController(); scope.current = controller; return () => controller.abort(); }, [api]);
  if (!request) return null;
  const pending = request.state === "pending";
  const update = async () => {
    const { signal } = scope.current;
    if (busy || signal.aborted) return;
    setBusy(true); setError(false);
    try {
      await api.managePartnerNetwork({ operationId: randomUuid(), roomId: room.id, joinId: room.joinId, value: request.id,
        action: pending ? "withdraw-join" : "dismiss-join" }, { signal });
      if (!signal.aborted) refresh();
    } catch { if (!signal.aborted) setError(true); }
    finally { if (!signal.aborted) setBusy(false); }
  };
  return <section className="partner-group-form">
    <strong>{room.name}</strong><p role="status">{wire.networkJoinStatus(request.state, m)}</p>
    {request.note && <p>{request.note}</p>}
    <Button disabled={busy} onClick={() => { void update(); }}>{pending ? m.withdrawJoin : m.dismissJoin}</Button>
    {error && <p role="alert">{m.unavailable}</p>}
  </section>;
}
function NetworkEntry({ api, m, kind, partners, owner, onClose, onJoined }: { api: PartnerNetworkApi; m: Copy; kind: "create" | "join"; partners: readonly PartnerProfileView[]; owner: string; onClose(): void; onJoined(room: wire.PartnerNetworkRoom): void }) {
  const [name, setName] = useState(""), [displayName, setDisplayName] = useState(""), [selected, setSelected] = useState<string[]>([]), [invitation, setInvitation] = useState(""), [preview, setPreview] = useState<wire.PreviewPartnerNetworkResponse>(), [error, setError] = useState<string>(), [busy, setBusy] = useState(false);
  const lifetime = useRef(new AbortController());
  const [enableAssistant, setEnableAssistant] = useState(true);
  const invitationVersion = useRef(0);
  const [retryJoin, setRetryJoin] = useState<string>(), [note, setNote] = useState("");
  const approval = preview?.room?.joinVerification === "approval";
  const journal = useMemo(() => new PartnerNetworkEntryJournal(window.localStorage, owner), [owner]);
  const expiresAt = retryJoin ? 0n : preview?.link?.expiresAtMs ?? 0n;
  useEffect(() => {
    if (busy || !expiresAt) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expire = () => {
      const remaining = expiresAt - BigInt(Date.now());
      if (remaining > 0n) {
        timer = setTimeout(expire, Math.min(Number(remaining), 2_147_483_647));
        return;
      }
      setPreview(undefined);
      setError(m.inviteExpired);
    };
    expire();
    return () => clearTimeout(timer);
  }, [busy, expiresAt, m.inviteExpired]);
  useLayoutEffect(() => {
    const active = new AbortController();
    lifetime.current = active;
    return () => active.abort();
  }, []);
  const act = async () => {
    if (busy) return; setBusy(true); setError(undefined);
    const { signal } = lifetime.current, version = invitationVersion.current;
    const current = () => !signal.aborted && invitationVersion.current === version;
    try {
      const base = [kind, name, displayName, selected, invitation];
      const legacy = kind === "create" ? await journal.read(JSON.stringify(base)) : undefined;
      const body = JSON.stringify(kind === "create" && !legacy ? [...base, enableAssistant] : base);
      const retained = legacy ?? await journal.read(body);
      if (!current()) return;
      if (retryJoin && retained !== retryJoin) {
        setRetryJoin(undefined); setPreview(undefined); setError(m.unavailable); return;
      }
      if (kind === "join" && !preview && !retryJoin) {
        // Reading an invitation must never replay a write from a previous
        // dialog. Only the explicit retry can submit that operation again.
        if (retained) { setRetryJoin(retained); setError(m.joining); return; }
        const result = await api.previewPartnerNetwork({ invitation }, { signal });
        if (!current()) return;
        if (!result.room?.id || !result.room.hostServerId || result.room.state !== "active"
          || result.link?.roomId !== result.room.id || result.link.state !== "active") {
          setError(m.inviteInvalid); return;
        }
        if (wire.partnerNetworkApplication(result.room)) { onJoined(result.room); return; }
        if (!result.room.joinId && result.room.joinVerification === "closed") { setError(m.joinClosed); return; }
        if (result.room.joinId) {
          if (!result.room.selfId || result.room.availability !== "available") throw new Error(m.unavailable);
          onJoined(result.room);
        } else if (result.link.expiresAtMs && result.link.expiresAtMs <= BigInt(Date.now())) {
          setError(m.inviteExpired);
        } else setPreview(result);
        return;
      }
      // Recheck the clock even if the expiry timer was suspended. An operation
      // already in the journal still needs its original receipt after expiry.
      if (!retained && expiresAt && expiresAt <= BigInt(Date.now())) {
        setPreview(undefined); setError(m.inviteExpired); return;
      }
      const operationId = retained ?? await journal.prepare(body); if (!current()) return;
      let room: wire.PartnerNetworkRoom | undefined;
      try {
        const result = kind === "create" ? await api.createPartnerNetwork({ operationId, name, displayName, partnerIds: selected, ...(legacy ? {} : { enableAssistant }) }, { signal })
          : await api.joinPartnerNetwork({ operationId, invitation, displayName, ...(approval ? { requestApproval: true, note: note.trim() } : {}) }, { signal });
        room = result.room;
      } catch (reason) {
        if (kind === "join" && wire.partnerMutationWasRejected(reason)) {
          await journal.confirm(body, operationId);
          if (current()) { setRetryJoin(undefined); setPreview(undefined); }
        } else if (kind === "join" && current()) setRetryJoin(operationId);
        throw reason;
      }
      if (kind === "join" && (!room?.joinId || !room.selfId || !room.id || !room.hostServerId
        || preview?.room && (room.hostServerId !== preview.room.hostServerId || room.id !== preview.room.id))) {
        // The outcome is still uncertain. A retry must reuse this operation.
        if (current()) { setRetryJoin(operationId); setError(m.joining); }
        return;
      }
      await journal.confirm(body, operationId);
      if (!current() || !room) return;
      setRetryJoin(undefined);
      // Home can replay a confirmed join after this membership was left.
      if (kind === "join" && !wire.partnerNetworkApplication(room) && !wire.isJoinedPartnerNetworkGroup(room)) {
        setPreview(undefined); setError(m.denied); return;
      }
      onJoined(room);
    } catch (reason) { if (current()) setError(errorText(reason, m)); }
    finally { if (!signal.aborted) setBusy(false); }
  };
  return <Modal open showClose closeLabel={m.close} title={kind === "create" ? m.create : m.join} onClose={() => { if (!busy) onClose(); }}><form className="partner-group-form" onSubmit={event => { event.preventDefault(); void act(); }}>
    {kind === "create" ? <><label>{m.name}<input autoFocus value={name} maxLength={40} onChange={event => setName(event.target.value)} /></label><fieldset><legend>{m.addPartner}</legend>{partners.filter(partner => partner.lifecycle === "active" && partner.initializationState === "ready").map(partner =>
      <label className="partner-group-check" key={partner.id}><input type="checkbox" checked={selected.includes(partner.id)} disabled={selected.length >= 6 && !selected.includes(partner.id)} onChange={event => setSelected(value => event.target.checked ? [...value, partner.id] : value.filter(id => id !== partner.id))} />{partner.displayName}</label>)}</fieldset>
      <label className="partner-group-check"><input type="checkbox" checked={enableAssistant} disabled={busy}
        onChange={event => setEnableAssistant(event.currentTarget.checked)} />{m.assistant}</label><small>{m.assistantHint}</small></>
      : <label>{m.invitation}<input autoFocus value={invitation} onChange={event => { invitationVersion.current++; setNote(""); setInvitation(event.target.value); setPreview(undefined); setRetryJoin(undefined); setError(undefined); }} /></label>}
    <label>{m.yourName}<input value={displayName} maxLength={128} onChange={event => {
      if (kind === "join") { invitationVersion.current++; setRetryJoin(undefined); setError(undefined); }
      setDisplayName(event.target.value);
    }} /></label>
    {approval && <label>{m.joinNote}<textarea maxLength={200} disabled={busy || !!retryJoin} value={note} onChange={event => setNote(event.currentTarget.value)} /></label>}
    {preview?.room && <p>{preview.room.name} · {preview.link?.publicAddress
      ? m.groupAddress + " · " + preview.link.publicAddress : preview.room.members.map(member => member.name).join(" · ")}</p>}
    {error && <p role="alert">{error}</p>}<Button type="submit" tone="primary" disabled={busy || kind === "create" && (!name.trim() || !displayName.trim()) || kind === "join" && (!invitation.trim() || (!!preview || !!retryJoin) && !displayName.trim())}>{busy ? <Spinner /> : kind === "create" ? m.create : retryJoin ? m.retryJoin : approval ? m.requestJoin : preview ? m.accept : m.preview}</Button>
  </form></Modal>;
}
export function PartnerNetworkPage({ controller, route, t, onOpenNavigation, onPaneTitle }: { onPaneTitle?(name: string): void; controller: AppController; route: string; t: Translator; onOpenNavigation(): void }): JSX.Element {
  const api = controller.partnerNetwork, m = wire.partnerNetworkMessages(controller.state.effectiveLocale), target = routeKey(route);
  if (!api) return <div className="partner-group-empty">{m.unavailable}</div>;
  return <NetworkWorkspace key={`${route}:${controller.state.activeProfile?.id}:${controller.state.connectionGeneration}`} api={api} target={target} controller={controller} onPaneTitle={onPaneTitle} m={m} t={t} onOpenNavigation={onOpenNavigation} />;
}
interface NetworkConversationProps { onPaneTitle?(name: string): void; api: PartnerNetworkApi; target: { roomId: string; joinId: string }; controller: AppController; m: Copy; t: Translator; onOpenNavigation(): void; }
type NetworkFocus = wire.NetworkMessagePosition & { readonly fromNotification?: boolean };
function NetworkWorkspace(props: NetworkConversationProps): JSX.Element {
  const [accessDenied, setAccessDenied] = useState(false);
  const state = props.controller.state;
  const destination = state.route?.kind === "partners" ? state.route.groupMessage : undefined;
  const position = useMemo(() => destination && networkNoticeMatches(state, destination)
    && wire.networkGroupRoute({ id: props.target.roomId, joinId: props.target.joinId }) === destination.groupId
    ? { messageId: destination.messageId, threadRootId: destination.threadRootId, sequence: BigInt(destination.sequence), fromNotification: true }
    : undefined, [destination, state.connectionGeneration, state.activeProfile?.id, state.activeProfile?.deviceId, state.activeProfile?.serverId, state.connectionState, state.machineRouteHandoffPending, state.sessionAccess, state.taskSource?.kind]);
  const [thread, setThread] = useState(position?.threadRootId ?? ""), [focusId, setFocusId] = useState<string>(), [width, setWidth] = useState(50), layout = useRef<HTMLDivElement>(null), drag = useRef<{ start: number; width: number } | undefined>(undefined);
  const [mention, setMention] = useState<NetworkFocus | undefined>(position);
  const open = (id: string, messageId?: string, focus?: wire.NetworkMessagePosition) => {
    setMention(focus && { ...focus });
    setThread(id); setFocusId(messageId);
  };
  useEffect(() => {
    if (!position) return;
    setMention(position); setThread(position.threadRootId); setFocusId(undefined);
  }, [position]);
  useEffect(() => {
    const move = (event: PointerEvent) => { if (drag.current && layout.current) setWidth(Math.max(25, Math.min(75, drag.current.width + (drag.current.start - event.clientX) / layout.current.clientWidth * 100))); };
    const end = () => { drag.current = undefined; };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end); };
  }, []);
  // Both panes share the same membership. Retire both subscriptions and
  // preserve their separate drafts until the owner explicitly retries.
  const denyAccess = () => setAccessDenied(true);
  if (accessDenied) return <section className="partner-group-page partner-network-page">
    <header className="partner-group-header">
      {!props.onPaneTitle && props.controller.state.partnerWindowOwner === undefined && <IconButton label={props.m.back} onClick={props.onOpenNavigation}><ArrowLeft /></IconButton>}
      <h1>{props.m.title}</h1>
    </header>
    <p className="partner-group-error" role="alert">{props.m.denied}<Button onClick={() => setAccessDenied(false)}>{props.m.refresh}</Button></p>
    <div className="partner-network-composer"><textarea aria-label={props.m.message} disabled /></div>
  </section>;
  return <div className={`partner-network-workspace${thread ? " has-thread" : ""}`} ref={layout}>
    <div className="partner-network-main"><NetworkConversation {...props} thread="" openThread={thread} focusMention={!mention?.threadRootId ? mention : undefined} setThread={open} denyAccess={denyAccess} /></div>
    {thread && <><div className="partner-network-thread-resize" role="separator" aria-label={props.m.resizeThread} aria-orientation="vertical" aria-valuemin={25} aria-valuemax={75} aria-valuenow={Math.round(width)} tabIndex={0}
      onPointerDown={event => { event.preventDefault(); drag.current = { start: event.clientX, width }; }} onDoubleClick={() => setWidth(50)}
      onKeyDown={event => { if (["ArrowLeft", "ArrowRight", "Home"].includes(event.key)) { event.preventDefault(); setWidth(value => event.key === "Home" ? 50 : Math.max(25, Math.min(75, value + (event.key === "ArrowLeft" ? 5 : -5)))); } }} />
      <div className="partner-network-thread" style={{ flexBasis: `${width}%` }}><NetworkConversation key={thread} {...props} thread={thread} openThread={thread} focusId={focusId} focusMention={mention} setThread={open} denyAccess={denyAccess} /></div></>}
  </div>;
}
// A narrow thread hides its mounted parent with display:none. Zero scroll
// distance in that state says nothing about the owner's reading position.
function hasTimelineViewport(element: HTMLElement | null): element is HTMLElement {
  return !!element && element.clientHeight > 0 && element.clientWidth > 0;
}

interface Pending extends wire.PartnerNetworkOutboxEntry { readonly status: "queued" | "sending" | "failed" }
function NetworkConversation({ api, target, controller, m, t, onOpenNavigation, onPaneTitle, thread, openThread, focusId, focusMention, setThread, denyAccess }: NetworkConversationProps & {
  denyAccess(): void;
  thread: string; openThread: string; focusId?: string;
  focusMention?: NetworkFocus;
  setThread(id: string, messageId?: string, focus?: wire.NetworkMessagePosition): void;
}) {
  const draftScope = networkDraftScope(controller.state.activeProfile, target.roomId, target.joinId), initialDraft = useMemo(() => readNetworkDraft(draftScope, thread), []);
  const [localTasks, setLocalTasks] = useState<wire.PartnerNetworkLocalTask[]>([]);
  const [snapshot, setSnapshot] = useState<wire.PartnerNetworkSnapshot>(), [messages, setMessages] = useState<wire.PartnerNetworkMessage[]>([]), [error, setError] = useState<string>(), [busy, setBusy] = useState(false);
  const [settings, setSettings] = useGroupSettings(controller, wire.networkGroupRoute({ id: target.roomId, joinId: target.joinId }), !thread);
  const [topicTitle, setTopicTitle] = useState(initialDraft.topicTitle ?? "");
  const [draft, setDraft] = useState(initialDraft.text), [mentions, setMentions] = useState<string[]>([...initialDraft.mentions]), [quote, setQuote] = useState(initialDraft.quoteId), [attachments, setAttachments] = useState<wire.PartnerNetworkAttachment[]>([...initialDraft.attachments]), [pending, setPending] = useState<Pending[]>([]), [partners, setPartners] = useState<PartnerProfileView[]>([]);
  const [quotes, setQuotes] = useState<readonly wire.GroupQuote[]>(initialDraft.quotes ?? []);
  const outgoing = wire.formatGroupQuotes(quotes, draft);
  const [journalReady, setJournalReady] = useState(false);
  const [editing, setEditing] = useState(initialDraft.editing);
  const [picked, setPicked] = useState<readonly AttachmentDraft[]>(initialDraft.localAttachments ?? []);
  const [division, setDivision] = useState(initialDraft.forcePlan), [mentionAll, setMentionAll] = useState(initialDraft.mentionAll);
  const tracked = useRef<wire.NetworkTrackedMention[]>([...initialDraft.tracked]), activeThread = useRef(thread), currentDraft = useRef<NetworkComposerDraft>(initialDraft), selection = useRef({ start: 0, end: 0 });
  currentDraft.current = { quotes, topicTitle, text: draft, mentions, mentionAll, forcePlan: division, quoteId: quote, attachments, tracked: tracked.current, localAttachments: picked, editing };
  const draftRetired = useRef(false);
  useEffect(() => { if (draftRetired.current || activeThread.current === thread) return; writeNetworkDraft(draftScope, activeThread.current, currentDraft.current); const restored = readNetworkDraft(draftScope, thread); activeThread.current = thread;
    setQuotes(restored.quotes ?? []); setTopicTitle(restored.topicTitle ?? ""); setDraft(restored.text); setMentions([...restored.mentions]); setMentionAll(restored.mentionAll); setDivision(restored.forcePlan); setQuote(restored.quoteId); setAttachments([...restored.attachments]); tracked.current = [...restored.tracked]; setPicked(restored.localAttachments ?? []); setEditing(restored.editing); attempt.current = undefined; }, [thread]);
  useEffect(() => () => {
    if (!draftRetired.current) writeNetworkDraft(draftScope, activeThread.current, currentDraft.current);
  }, []);
  const [sharing, setSharing] = useState<Record<string, readonly string[]>>({});
  const pickedRef = useRef(picked); pickedRef.current = picked;
  const preparingSend = useRef(false);
  const materializedUploads = useRef(new Map<string, { readonly source: AttachmentDraft; readonly attachment: wire.PartnerNetworkAttachment }>());
  const previews = useMemo<readonly AttachmentDraft[]>(() => picked.map(item => ({ ...item, kind: item.file.type.startsWith("image/") ? "image" : "file", ...(item.file.type.startsWith("image/") ? { previewUrl: URL.createObjectURL(item.file) } : {}) })), [picked]);
  useEffect(() => () => { for (const item of previews) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); }, [previews]);
  const profile = controller.state.activeProfile;
  const journal = useMemo(() => new wire.PartnerNetworkSendJournal(
    { getItem: key => window.localStorage.getItem(key), setItem: (key, value) => window.localStorage.setItem(key, value) },
    JSON.stringify([profile?.serverId, profile?.id, profile?.deviceId, target.roomId, target.joinId]),
    (key, update) => withLocalReceiptLock(window, key, update)), []);
  const lifetime = useRef(new AbortController()), list = useRef<HTMLDivElement>(null), requestTail = useRef(Promise.resolve()), attempt = useRef<wire.SendPartnerNetworkRequest | undefined>(undefined);
  const pendingActions = useRef(new Set<string>());
  const deletedThread = !!thread && messages.some(row => row.id === thread && row.deleted);
  useEffect(() => { if (snapshot?.room?.name) onPaneTitle?.(snapshot.room.name); }, [snapshot?.room?.name, onPaneTitle]);
  const room = snapshot?.room, self = room?.members.find(member => member.id === room.selfId), allowed = room?.state === "active" && self?.state === "joined" && !deletedThread;
  const pollingStopped = room?.state === "dissolved" || room?.state === "archived";
  const displayedRoom = useRef(room);
  useLayoutEffect(() => { displayedRoom.current = room; }, [room]);
  useLayoutEffect(() => watchNetworkDraftRemoval(draftScope, () => {
    if (draftRetired.current) return;
    draftRetired.current = true;
    tracked.current = [];
    attempt.current = undefined;
    materializedUploads.current.clear();
    setDraft(""); setQuotes([]); setTopicTitle(""); setMentions([]); setMentionAll(false);
    setDivision(false); setQuote(""); setAttachments([]); setPicked([]); setEditing(undefined);
  }), [draftScope]);
  const [failedNotification, setFailedNotification] = useState<string>();
  const [profileDraft, setProfileDraft] = useState<wire.PartnerNetworkProfileEdit>();
  const profileEdit = settings ? wire.currentPartnerNetworkProfileEdit(profileDraft, room) : undefined;
  useEffect(() => { if (profileDraft && !profileEdit) setProfileDraft(undefined); }, [profileDraft, profileEdit]);
  const [textDraft, setTextDraft] = useState<wire.PartnerNetworkTextDraft>();
  const textEdit = wire.currentPartnerNetworkTextDraft(textDraft, room, messages);
  useEffect(() => { if (textDraft && !textEdit) setTextDraft(undefined); }, [textDraft, textEdit]);
  const [topicEdit, setTopicEdit] = useState<wire.PartnerNetworkTopicRename>();
  const rename = wire.currentPartnerNetworkTopicRename(topicEdit, room, messages);
  const renamedTitle = wire.partnerNetworkTopicTitle(rename?.draft ?? "");
  useEffect(() => { if (topicEdit && !rename) setTopicEdit(undefined); }, [topicEdit, rename]);
  const topic = wire.partnerNetworkTopicAccess(room, thread, messages.find(item => item.id === thread));
  const [sendDelay, setSendDelay] = useState(0);
  useEffect(() => wire.observePartnerNetworkCooldown(topic.until, setSendDelay), [topic.until]);
  const allowedRef = useRef(allowed); allowedRef.current = allowed;
  const [, refreshReactions] = useState(0);
  const recentScope = JSON.stringify([profile?.serverId, profile?.id, profile?.deviceId]);
  const recents = useMemo(() => new wire.PartnerReactionRecents(journal.storage, recentScope, () => refreshReactions(n => n + 1),
    (key, update) => withLocalReceiptLock(window, key, update)), [journal.storage, recentScope]);
  const reactions = useMemo(() => new wire.PartnerNetworkReactions(room?.selfId ?? "", () => randomUuid(), () => refreshReactions(n => n + 1), recents),
    [draftScope, room?.selfId, recents]);
  const [reactionPicker, setReactionPicker] = useState("");
  const [fullPicker, setFullPicker] = useState("");
  useEffect(() => {
    if (!reactionPicker) return;
    const load = () => { void recents.load(); }; load(); window.addEventListener("storage", load);
    return () => window.removeEventListener("storage", load);
  }, [reactionPicker, recents]);
  useEffect(() => reactions.reconcile(messages), [messages, reactions]);
  const failures = usePartnerNetworkFailures(api, target, messages, denyAccess, pollingStopped);
  const mentionMembers = room?.members.filter(actor => actor.state === "joined" && actor.id !== room.selfId).map(actor => ({ actorId: actor.id, name: wire.partnerNetworkActorName(actor, room), displayName: actor.name, nickname: actor.nickname })) ?? [];
  const editor = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState<number>();
  const mentionQuery = caret === undefined ? null : wire.findNetworkMentionQuery(draft, caret, [
    ...mentionMembers, ...(room?.allowMentionAllPartners ? [{ name: m.allPartners }] : [])
  ]);
  const searchMentions = useMemo(() => room ? wire.createNetworkMentionSearch(pinyinSearch, {
    room, thread, messages, quoteId: quote, executions: snapshot?.executions
  }, { everyone: m.everyone, allPartners: m.allPartners }) : undefined,
  [room, thread, messages, quote, snapshot?.executions, m.everyone, m.allPartners]);
  const mentionOptions = useMemo(() => searchMentions?.(mentionQuery?.query ?? "") ?? [], [searchMentions, mentionQuery?.query]);
  if (room?.assistantId) mentionMembers.unshift({ actorId: room.assistantId, name: "Joko", displayName: "Joko", nickname: "" });
  const mentionInput = { members: mentionMembers, allLabels: [m.everyone, "all", "everyone", "所有人"], allPartnerLabels: [m.allPartners, "All companions", "所有伙伴"], tracked: tracked.current };
  const updateText = (value: string) => {
    const resolved = wire.resolveNetworkMentions(value, { ...mentionInput, tracked: tracked.current });
    setDraft(value); setMentions(resolved.actorIds); setMentionAll(resolved.all);
    setEditing(previous => previous?.useOriginalAudience ? { ...previous, useOriginalAudience: false } : previous);
  };
  const editDraft = (value: string) => { tracked.current = wire.retainNetworkTrackedMentions(draft, value, { ...mentionInput, editStart: selection.current.start, editEnd: selection.current.end }); updateText(value); };
  const applyMention = (next: ReturnType<typeof wire.pickNetworkMention>) => {
    if (next.text.length > 8000) return;
    tracked.current = next.tracked; updateText(next.text); setCaret(next.caret);
    const field = editor.current;
    field?.focus();
    requestAnimationFrame(() => { if (field && field === editor.current && field.value === next.text) field.setSelectionRange(next.caret, next.caret); });
  };
  const pickMention = (actorId?: string, audience = m.everyone) => {
    const label = actorId ? mentionMembers.find(member => member.actorId === actorId)?.name : audience;
    if (!allowed || busy || !label) return;
    const range = mentionQuery && caret !== undefined ? { start: mentionQuery.start, end: caret } : undefined;
    applyMention(wire.pickNetworkMention(draft, range, label, actorId, { ...mentionInput, tracked: tracked.current }));
  };
  const mentionList = useId();
  const [highlight, setHighlight] = useState<string>();
  const [dismissedAt, setDismissedAt] = useState<number>();
  const menuOpen = !!mentionQuery && mentionOptions.length > 0 && mentionQuery.start !== dismissedAt;
  const currentMention = mentionOptions.find(option => mentionKey(option) === highlight);
  const exact = mentionQuery?.query ? mentionOptions.filter(option =>
    option.label.normalize("NFKC").toLowerCase() === mentionQuery.query.normalize("NFKC").trim().toLowerCase()) : [];
  const activeMention = currentMention ?? (exact.length === 1 ? exact[0] : mentionOptions[0]);
  const activeIndex = activeMention ? mentionOptions.indexOf(activeMention) : -1;
  useLayoutEffect(() => {
    setHighlight(undefined);
    setDismissedAt(previous => previous === mentionQuery?.start ? previous : undefined);
  }, [mentionQuery?.start, mentionQuery?.query, thread]);
  useLayoutEffect(() => {
    if (menuOpen) document.getElementById(mentionList + "-" + activeIndex)?.scrollIntoView?.({ block: "nearest" });
  }, [menuOpen, mentionList, activeIndex, mentionQuery?.query]);
  const chooseMention = (option: wire.NetworkMentionOption) =>
    option.kind === "member" ? pickMention(option.actorId) : pickMention(undefined, option.label);
  const handleMentionKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!menuOpen || !activeMention || busy || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); setDismissedAt(mentionQuery.start);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const next = activeIndex + (event.key === "ArrowDown" ? 1 : -1);
      setHighlight(mentionKey(mentionOptions[(next + mentionOptions.length) % mentionOptions.length]!));
    } else if ((event.key === "Enter" || event.key === "Tab") && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault(); if (!event.repeat) chooseMention(activeMention);
    }
  };
  const quoteMessage = (message: wire.PartnerNetworkMessage) => {
    if (!allowed || busy || topic.blocked || topic.post || thread && !room?.supportsTopicReplyRules || message.deleted) return;
    const author = room?.assistantId === message.authorId || room?.members.some(actor => actor.id === message.authorId && actor.state === "joined")
      ? mentionMembers.find(member => member.actorId === message.authorId) : undefined;
    const next = wire.quoteNetworkAuthor(draft, tracked.current, author);
    if (next && next.text.length > 8000) return;
    setQuote(message.id);
    if (next) applyMention(next);
  };
  const planCopy = wire.partnerGroupMessages(controller.state.effectiveLocale), planAttempt = useRef<{ fingerprint: string; request: wire.PlanPartnerNetworkRequest } | undefined>(undefined);
  const retryDecision = async (job: wire.PartnerNetworkFailureView) => {
    const signal = lifetime.current.signal;
    if (busy || !allowed || signal.aborted) return;
    setBusy(true);
    try {
      await api.planPartnerNetwork({ ...target, operationId: `plan-retry:${job.id}:${job.lease}`,
        action: "retry-decision", sourceMessageId: job.sourceMessageId, decisionExecutionId: job.id, decisionLease: job.lease }, { signal });
      if (!signal.aborted) await read();
    } catch (reason) { if (!signal.aborted) setError(errorText(reason, m)); }
    finally { if (!signal.aborted) setBusy(false); }
  };
  const actPlan = async (action: string, plan: wire.PartnerNetworkPlan, position = 0, actorId = "") => {
    if (busy || !allowed) return; const fingerprint = JSON.stringify([action, plan.id, plan.revision.toString(), position, actorId]);
    if (!planAttempt.current) planAttempt.current = { fingerprint, request: create(wire.PlanPartnerNetworkRequestSchema, { ...target, operationId: randomUuid(), action, planId: plan.id, expectedRevision: plan.revision, position, actorId }) };
    else if (planAttempt.current.request.planId !== plan.id || planAttempt.current.request.action !== action || planAttempt.current.request.position !== position || planAttempt.current.request.actorId !== actorId) return;
    setBusy(true); setError(undefined); try {
      await api.planPartnerNetwork(planAttempt.current.request, { signal: lifetime.current.signal });
      if (!lifetime.current.signal.aborted) { planAttempt.current = undefined; await read(); }
    } catch (reason) { if (!lifetime.current.signal.aborted) { if (wire.partnerMutationWasRejected(reason)) planAttempt.current = undefined; setError(errorText(reason, m)); } } finally { if (!lifetime.current.signal.aborted) setBusy(false); }
  };
  const activeRead = useRef<{ signal: AbortSignal } | undefined>(undefined), lastRead = useRef(new Map<string, bigint>());
  const [dismissedThreads, setDismissedThreads] = useState(0n), [threadList, setThreadList] = useState(false);
  const followAttempt = useRef<{ id: string; following: boolean; through: bigint } | undefined>(undefined);
  const following = useRef(!focusId), olderAnchor = useRef<{ top: number; height: number } | undefined>(undefined), openedRead = useRef<bigint | undefined>(undefined);
  const unreadEntry = useRef<string | undefined>(undefined), positionEntry = useRef(false);
  const loadedBefore = useRef<bigint[]>([]);
  const reading = useRef<wire.PartnerNetworkReadingWindow | undefined>(undefined);
  const read = async (older = false, signal = lifetime.current.signal, move: wire.PartnerNetworkReadingMove = "refresh") => {
    const flight = { signal };
    activeRead.current = flight;
    try {
      const beforeSequence = older ? (thread ? messages.find(message => message.threadRootId === thread)?.sequence : messages[0]?.sequence) : undefined;
      if (older && list.current) { following.current = false; olderAnchor.current = { top: list.current.scrollTop, height: list.current.scrollHeight }; }
      // On entry from a reply notification only the thread seeks a message.
      // Keep the adjacent main pane at the tail, even across a long unread gap.
      const resumeUnread = !thread && !focusId && !openThread;
      const result = await wire.readPartnerNetworkWindow(page => api.getPartnerNetwork({ ...target, threadRootId: thread, ...page }, { signal }),
        reading.current, move, resumeUnread, beforeSequence, thread);
      if (signal.aborted || activeRead.current !== flight || !result.snapshot?.room) return;
      const received = result.snapshot.room, displayed = displayedRoom.current;
      if (received.availability === "denied" || received.id !== target.roomId || received.joinId !== target.joinId
        || displayed && (displayed.hostServerId !== received.hostServerId || displayed.selfId !== received.selfId)) return denyAccess();
      if (displayed && wire.olderPartnerRoom(received, displayed)) return;
      if (wire.partnerNetworkDraftRemoved(received)) {
        discardNetworkDrafts(draftScope);
        if (received.removedFromList) {
          if (!thread) controller.navigate({ kind: "partners" });
          return;
        }
      }
      const pages = older || move === "latest" ? [] : await Promise.all(loadedBefore.current.map(before => api.getPartnerNetwork({ ...target, threadRootId: thread, beforeSequence: before }, { signal })));
      if (signal.aborted || activeRead.current !== flight) return;
      if (pages.some(page => page.snapshot?.room?.availability === "denied")) return denyAccess();
      if (!reading.current && !thread && !focusId) {
        unreadEntry.current = wire.partnerNetworkUnreadEntry(result.snapshot);
        positionEntry.current = resumeUnread && !!unreadEntry.current;
        if (positionEntry.current) following.current = false;
      }
      if (move === "latest") { positionEntry.current = false; loadedBefore.current = []; following.current = true; olderAnchor.current = undefined; }
      if (!reading.current && result.window?.after.length || move === "next") following.current = false;
      reading.current = result.window;
      if (openedRead.current === undefined) openedRead.current = thread ? result.snapshot.threadReadSequence : result.snapshot.room.readSequence;
      if (beforeSequence && !loadedBefore.current.includes(beforeSequence)) loadedBefore.current.push(beforeSequence);
      const readMessages = [...result.snapshot.messages, ...pages.flatMap(page => page.snapshot?.messages ?? [])];
      const hasMore = pages.at(-1)?.snapshot?.hasMore ?? result.snapshot.hasMore;
      const plans = wire.mergePartnerNetworkPlans([
        ...(older ? snapshot?.plans ?? [] : []), ...result.snapshot.plans, ...pages.flatMap(page => page.snapshot?.plans ?? [])
      ]);
      setLocalTasks(result.localTasks ?? []);
      setSnapshot(create(wire.PartnerNetworkSnapshotSchema, { ...result.snapshot, hasMore, plans }));
      setMessages(previous => [...new Map([...older ? previous : [], ...readMessages].map(message => [message.id, message])).values()].sort((a, b) => a.sequence < b.sequence ? -1 : 1)); setError(undefined);
      const ids = new Set(readMessages.map(message => message.id)); await journal.displayed(ids); if (signal.aborted || activeRead.current !== flight) return;
      setPending(previous => previous.filter(item => (!item.messageId || !ids.has(item.messageId)) &&
        (item.status !== "failed" || journal.has(item.request.operationId))));
    } catch (reason) {
      if (signal.aborted || activeRead.current !== flight) return;
      if (accessRejected(reason)) denyAccess();
      else setError(errorText(reason, m));
    }
    finally { if (activeRead.current === flight) activeRead.current = undefined; }
  };
  useEffect(() => { const signal = lifetime.current.signal; void controller.listPartners(undefined, signal).then(result => { if (!signal.aborted) setPartners([...result.partners]); }).catch(() => {});
    void journal.initialize().then(entries => { if (!signal.aborted) { setPending(entries.map(entry => ({ ...entry, status: entry.messageId ? "sending" : "failed" }))); setJournalReady(true); } }).catch(() => { if (!signal.aborted) setError(m.unavailable); });
    return () => lifetime.current.abort(); }, []);
  const pollingScope = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    loadedBefore.current = []; reading.current = undefined; openedRead.current = undefined; setMessages([]); setSnapshot(undefined); setLocalTasks([]);
    const scope = new AbortController();
    pollingScope.current = scope;
    if (!focusMention && document.visibilityState !== "hidden") void read(false, scope.signal);
    return () => { scope.abort(); if (pollingScope.current === scope) pollingScope.current = undefined; };
  }, [thread]);
  useEffect(() => {
    if (pollingStopped) return;
    const update = () => {
      const scope = pollingScope.current;
      if (scope && !scope.signal.aborted && document.visibilityState !== "hidden" && (!activeRead.current || activeRead.current.signal.aborted)) {
        void read(false, scope.signal);
      }
    };
    const timer = setInterval(update, 2_000);
    document.addEventListener("visibilitychange", update);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [pollingStopped, thread]);
  const markVisible = () => {
    const element = list.current, through = messages.findLast(message => !message.deleted && message.threadRootId === thread)?.sequence;
    if (reading.current?.next !== undefined || positionEntry.current || reading.current?.after.length && !following.current || !allowed || !room || !hasTimelineViewport(element) || settings || threadList || !partnerTimelineExposed(element)
      || element.scrollHeight - element.scrollTop - element.clientHeight > 48 || !through || through <= (lastRead.current.get(thread) ?? 0n)) return;
    lastRead.current.set(thread, through);
    const operationId = randomUuid(), signal = lifetime.current.signal;
    const saved = api.recordViewedRoom?.(wire.viewedPartnerRoom(room, thread, through, operationId), signal)
      ?? api.managePartnerNetwork({ ...target, operationId, action: "mark-read", threadRootId: thread, throughSequence: through }, { signal });
    void saved.catch(() => { if (!signal.aborted && lastRead.current.get(thread) === through) lastRead.current.delete(thread); });
  };
  const [mentionTarget, setMentionTarget] = useState<NetworkFocus>();
  const clearHighlight = useRef<() => void>(() => {});
  useEffect(() => () => clearHighlight.current(), [thread, draftScope]);
  const revealMention = (target: NetworkFocus) => {
    const timeline = list.current;
    const element = [...timeline?.querySelectorAll<HTMLElement>("[data-rendered-share-message-id]") ?? []]
      .find(node => node.dataset.renderedShareMessageId === target.messageId);
    if (!element || !timeline || !messages.some(row => row.id === target.messageId && row.sequence === target.sequence
      && row.threadRootId === thread && !row.deleted)) return false;
    const viewport = timeline.getBoundingClientRect(), rect = element.getBoundingClientRect();
    const top = Math.max(0, viewport.top), bottom = Math.min(timeline.ownerDocument.documentElement.clientHeight, viewport.bottom);
    const delta = wire.partnerMentionRevealDelta(rect.top - top, rect.height, bottom - top);
    if (delta) { following.current = false; timeline.scrollTop += delta; }
    // A short final page has no scroll event to resume following. Only the
    // actual last ordinary message can establish that position on arrival.
    const tail = messages.findLast(row => row.threadRootId === thread && !row.deleted);
    if (target.fromNotification && tail?.id === target.messageId && tail.sequence === target.sequence && !tail.unreadMention
      && reading.current?.after.length && reading.current.next === undefined && hasTimelineViewport(timeline)
      && timeline.scrollHeight <= timeline.clientHeight && rect.width > 0 && rect.height > 0 && rect.top >= top && rect.bottom <= bottom) {
      following.current = true;
      markVisible();
    }
    clearHighlight.current();
    element.classList.add("partner-network-thread-target", "partner-network-mention-target");
    const clear = () => element.classList.remove("partner-network-thread-target", "partner-network-mention-target");
    const timer = setTimeout(clear, 2000);
    clearHighlight.current = () => { clearTimeout(timer); clear(); };
    return true;
  };
  useEffect(() => {
    if (!focusMention || focusMention.threadRootId !== thread) return;
    if (revealMention(focusMention)) {
      setMentionTarget(undefined);
      return;
    }
    following.current = false; loadedBefore.current = []; positionEntry.current = false;
    olderAnchor.current = undefined; unreadEntry.current = undefined;
    reading.current = { after: [focusMention.sequence - 1n] };
    setMentionTarget(focusMention);
    void read();
  }, [focusMention, thread]);
  useEffect(() => {
    if (!mentionTarget || !snapshot || snapshot.readingAfterSequence !== mentionTarget.sequence - 1n) return;
    if (!revealMention(mentionTarget)) setError(m.sourceUnavailable);
    setMentionTarget(undefined);
  }, [mentionTarget, snapshot, messages, thread]);
  const markRef = useRef(markVisible); markRef.current = markVisible;
  useEffect(() => {
    if (!hasTimelineViewport(list.current)) return;
    if (positionEntry.current) {
      const divider = list.current.querySelector<HTMLElement>(".partner-network-unread-divider");
      positionEntry.current = false;
      divider?.scrollIntoView?.({ block: "start", behavior: "auto" });
    } else if (olderAnchor.current) { list.current.scrollTop = olderAnchor.current.top + list.current.scrollHeight - olderAnchor.current.height; olderAnchor.current = undefined; }
    else if (following.current) list.current.scrollTop = list.current.scrollHeight;
    markVisible();
  }, [messages, openThread]);
  useEffect(() => {
    const refresh = () => { markRef.current(); };
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      if (!hasTimelineViewport(list.current)) return;
      if (following.current) list.current.scrollTop = list.current.scrollHeight;
      refresh();
    });
    if (list.current) resize?.observe(list.current);
    const content = list.current?.firstElementChild; if (content) resize?.observe(content);
    const unsubscribe = list.current && observePartnerTimelineExposure(list.current, refresh);
    return () => { resize?.disconnect(); unsubscribe?.(); };
  }, []);
  const focusSearch = useRef<{ id: string; pages: number; reading: boolean; done?: boolean }>({ id: "", pages: 0, reading: false });
  useEffect(() => {
    if (!thread || !focusId || !snapshot) return;
    if (focusSearch.current.id !== focusId) focusSearch.current = { id: focusId, pages: 0, reading: false };
    const search = focusSearch.current; if (search.done) return;
    const element = [...list.current?.querySelectorAll<HTMLElement>("[data-rendered-share-message-id]") ?? []].find(node => node.dataset.renderedShareMessageId === focusId);
    if (element) {
      search.done = true; following.current = false; element.scrollIntoView?.({ block: "center", behavior: "auto" }); element.classList.add("partner-network-thread-target");
      const timer = setTimeout(() => element.classList.remove("partner-network-thread-target"), 2000); return () => { clearTimeout(timer); element.classList.remove("partner-network-thread-target"); };
    }
    if (search.reading) return;
    if (!snapshot.hasMore || search.pages >= 5) { setError(m.sourceUnavailable); return; }
    search.pages++; search.reading = true; void read(true).finally(() => { search.reading = false; });
  }, [focusId, messages, snapshot]);
  const manage = async (command: string | wire.PartnerNetworkDeletion | wire.PartnerNetworkEditRequest, actorId = "", value = "", guestRequests?: Omit<wire.PartnerNetworkGuestRequests, "$typeName">,
    avatar?: { value: wire.PartnerGroupAvatarSelection["value"]; signal: AbortSignal }) => {
    if (!room || busy || lifetime.current.signal.aborted) return;
    const action = typeof command === "string" ? command : command.action;
    const preference = action === "notifications" ? wire.networkNotificationChange(room, value) : undefined;
    if (action === "notifications" && !preference) return;
    if (preference) setFailedNotification(undefined);
    const profileChange = action === "update-profile" ? profileEdit : undefined;
    if (action === "update-profile" && (!profileChange || !profileChange.profile.name.trim() || profileChange.expectedRevision !== room.revision)) return;
    const edit = action === "rename-topic" ? rename : undefined;
    if (action === "rename-topic" && (!edit || !renamedTitle || renamedTitle === edit.original)) return;
    setBusy(true); setError(undefined);
    const signal = avatar ? AbortSignal.any([lifetime.current.signal, avatar.signal]) : lifetime.current.signal;
    try { const result = await api.managePartnerNetwork({ ...target, operationId: action === "share-thread" ? `thread-share:${value}` : randomUuid(), expectedRevision: action === "share-thread" ? 0n : room.revision, action, actorId, value, guestRequests,
      ...preference, ...(typeof command !== "string" && command),
      ...(profileChange && { profile: profileChange.profile, expectedRevision: profileChange.expectedRevision, operationId: profileChange.operationId }),
      avatarSelection: avatar ? { value: avatar.value } : undefined, ...(action === "stop" ? { threadRootId: thread } : {}),
      ...(edit ? { threadRootId: edit.threadRootId, operationId: edit.operationId, expectedRevision: edit.expectedRevision, value: renamedTitle } : {}) }, { signal });
      if (preference && result.room?.notifications?.mode !== value) throw new Error();
      if (!lifetime.current.signal.aborted && result.room) {
        if (["remove-list", "leave", "dissolve"].includes(action)) {
          const latest = displayedRoom.current;
          if (!wire.confirmedPartnerNetworkRemoval(room, action, result.room)
            || !latest || latest.selfId !== room.selfId || wire.olderPartnerRoom(result.room, latest)) {
            throw new Error(t("partnerGroup.changeUnknown"));
          }
          discardNetworkDrafts(draftScope);
        }
        if (action === "edit-message") setTextDraft(current => current?.attempt === command ? undefined : current);
        if (profileChange) setProfileDraft(current => current === profileChange ? undefined : current);
        if (edit) setTopicEdit(undefined);
        if (["archive", "dissolve", "leave", "remove-list"].includes(action)) void setGroupPinned(profile, networkPinId(room), false).catch(() => undefined);
        const updated = result.room;
        setSnapshot(previous => previous?.room && wire.olderPartnerRoom(updated, previous.room) ? previous
          : previous ? { ...previous, room: updated } : create(wire.PartnerNetworkSnapshotSchema, { room: updated }));
        if (action === "leave" || action === "remove-list") controller.navigate({ kind: "partners" }); else await read();
      } }
    catch (reason) {
      if (avatar) throw reason;
      if (!signal.aborted) {
        if (preference) {
          await read();
          if (!signal.aborted) setFailedNotification(value);
          return;
        }
        if (edit && wire.partnerMutationWasRejected(reason)) setTopicEdit(undefined);
        if (action === "edit-message" && wire.partnerMutationWasRejected(reason)) await read();
        setError(errorText(reason, m));
      }
    } finally { if (!lifetime.current.signal.aborted) setBusy(false); }
  };
  const submit = (item: Pending) => {
    const id = item.request.operationId, signal = lifetime.current.signal;
    if (item.messageId || pendingActions.current.has(id) || signal.aborted) return;
    pendingActions.current.add(id);
    setPending(previous => previous.map(old => old.request.operationId === id ? { ...old, status: "sending" } : old));
    const send = async () => {
      let firstAttempt = false;
      let messageId: string | undefined;
      try {
        assertMediaCurrent();
        const delivery = await journal.beginDelivery(item.request);
        if (delivery === "settled") {
          if (!signal.aborted && !journal.has(id)) setPending(previous => previous.filter(old => old.request.operationId !== id));
          await read();
          return;
        }
        assertMediaCurrent();
        firstAttempt = delivery === "first";
        const result = await api.sendPartnerNetwork(item.request, { signal });
        if (!result.message) throw new Error(m.unavailable);
        messageId = result.message.id;
        await journal.acknowledge(id, messageId);
        signal.throwIfAborted();
        setPending(previous => previous.map(old => old.request.operationId === id ? { ...old, messageId, rejected: false } : old));
        await read();
      } catch (reason) {
        if (signal.aborted) return;
        const rejected = !messageId && firstAttempt && reason instanceof ConnectError && [Code.InvalidArgument, Code.FailedPrecondition].includes(reason.code)
          && await journal.recordRejection(id).catch(() => false);
        if (signal.aborted) return;
        setPending(previous => previous.map(old => old.request.operationId === id ? { ...old, status: messageId ? "sending" : "failed", messageId, rejected } : old));
        if (reason instanceof ConnectError && reason.code === Code.ResourceExhausted && reason.metadata.get("joko-group-slowmode") === "1") {
          await read();
        } else setError(rejected ? m.sendRejected : errorText(reason, m));
      } finally {
        pendingActions.current.delete(id);
      }
    };
    requestTail.current = requestTail.current.then(send, send);
  };
  const discard = async (item: Pending) => {
    const id = item.request.operationId;
    if (busy || pendingActions.current.has(id) || !item.rejected && !window.confirm(m.discardUnknownSend)) return;
    pendingActions.current.add(id); setBusy(true);
    try {
      const removed = await journal.discard(id);
      if (!lifetime.current.signal.aborted && (removed || !journal.has(id))) {
        setPending(previous => previous.filter(old => old.request.operationId !== id));
        setError(undefined);
      }
    } catch (reason) { if (!lifetime.current.signal.aborted) setError(errorText(reason, m)); }
    finally { pendingActions.current.delete(id); if (!lifetime.current.signal.aborted) setBusy(false); }
  };
  const send = async () => {
    if (!allowed || topic.blocked || sendDelay > 0 || !journalReady || busy || preparingSend.current || outgoing.length > 8000 || !outgoing.trim() && !attachments.length && !picked.length) return;
    const source = currentDraft.current;
    const original = source.editing?.request;
    const parsed = wire.inspectNetworkMentions(source.text, mentionInput);
    if (!(original && source.editing?.useOriginalAudience) && parsed.ambiguousLabels[0]) {
      setError(planCopy.ambiguousMention.replace("{name}", () => parsed.ambiguousLabels[0]!)); return;
    }
    const resolved = original && source.editing?.useOriginalAudience
      ? { actorIds: original.mentions, all: original.mentionAll, allPartners: original.mentionAllPartners }
      : parsed.mentions;
    const targetIds = resolved.actorIds, all = resolved.all;
    if (all && !wire.canMentionEveryoneInNetwork(room)) { setError(m.memberBroadcastDisabled); return; }
    if (resolved.allPartners && !room?.allowMentionAllPartners) { setError(m.partnerBroadcastDisabled); return; }
    preparingSend.current = true; setBusy(true);
    try {
      const sentAttachments: wire.PartnerNetworkAttachment[] = [];
      const localIds = new Set((source.localAttachments ?? []).map(value => value.id));
      for (const attachment of source.attachments) {
        if (!localIds.has(attachment.id)) sentAttachments.push(attachment);
      }
      for (const local of source.localAttachments ?? []) {
        let cached = materializedUploads.current.get(local.id);
        if (cached === undefined || cached.source.file !== local.file || !sameImageAnnotationStrokes(cached.source.annotationStrokes, local.annotationStrokes)) {
          const file = local.annotationStrokes?.length
            ? await materializeImageAttachment(local, lifetime.current.signal)
            : local.file;
          cached = { source: local, attachment: await uploadFile(file) };
          materializedUploads.current.set(local.id, cached);
        }
        sentAttachments.push(cached.attachment);
      }
      assertMediaCurrent();
      const request = create(wire.SendPartnerNetworkRequestSchema, { ...target, text: wire.formatGroupQuotes(source.quotes ?? [], source.text), mentions: targetIds, mentionAll: all,
        ...(room?.chatMode ? { topicPost: topic.post, topicTitle: topic.post ? wire.partnerNetworkTopicTitle(source.topicTitle ?? "") : "" } : {}),
        mentionAllPartners: resolved.allPartners, forcePlan: !topic.post && source.forcePlan, quoteId: source.quoteId, threadRootId: thread, attachments: sentAttachments });
      if (room) Object.assign(request, wire.networkAssistantRequest(room, request, messages));
      const matching = [original, attempt.current].find(previous => previous && equals(wire.SendPartnerNetworkRequestSchema,
        previous, { ...request, operationId: previous.operationId }));
      request.operationId = matching?.operationId ?? randomUuid();
      attempt.current = request;
      const item: Pending = { request, createdAt: Date.now(), status: "queued" };
      const replaceRejected = original !== undefined && original.operationId !== request.operationId
        && pending.some(old => old.request.operationId === original.operationId && old.rejected) ? original.operationId : undefined;
      await journal.prepare(item.request, item.createdAt, { replaceRejected }); assertMediaCurrent();
      for (const attachment of source.attachments) materializedUploads.current.delete(attachment.id);
      for (const local of source.localAttachments ?? []) materializedUploads.current.delete(local.id);
      setPending(previous => [...previous.filter(old => old.request.operationId !== item.request.operationId && old.request.operationId !== replaceRejected), item]);
      const current = currentDraft.current;
      if (current.quotes === source.quotes && current.topicTitle === source.topicTitle && current.text === source.text && current.mentions === source.mentions && current.mentionAll === source.mentionAll
        && current.forcePlan === source.forcePlan && current.quoteId === source.quoteId && current.attachments === source.attachments
        && pickedRef.current === source.localAttachments && tracked.current === source.tracked) {
        setQuotes([]); setTopicTitle(""); setDraft(""); setMentions([]); setMentionAll(false); setDivision(false); setQuote(""); setAttachments([]); setPicked([]); tracked.current = [];
      }
      setEditing(previous => previous?.request === original ? undefined : previous);
      attempt.current = undefined; submit(item);
    } catch (reason) { if (!lifetime.current.signal.aborted) setError(errorText(reason, m)); }
    finally { preparingSend.current = false; if (!lifetime.current.signal.aborted) setBusy(false); }
  };
  const assertMediaCurrent = () => { lifetime.current.signal.throwIfAborted(); if (!allowedRef.current) throw new Error(m.denied); };
  const uploadFile = async (file: File): Promise<wire.PartnerNetworkAttachment> => {
    assertMediaCurrent();
    if (file.size < 1 || file.size > 100 * 1024 * 1024) throw new Error();
    const bytes = new Uint8Array(await file.arrayBuffer()); assertMediaCurrent();
    const cleanName = file.name.split(/[\\/]/u).at(-1) || "attachment";
    const begun = await api.mediaPartnerNetwork({ ...target, action: "begin", operationId: randomUuid(), name: cleanName, mediaType: file.type || "application/octet-stream", sizeBytes: BigInt(bytes.length) }, { signal: lifetime.current.signal }); assertMediaCurrent(); if (!begun.attachment) throw new Error();
    for (let offset = Number(begun.offset); offset < bytes.length;) { assertMediaCurrent(); const response = await api.mediaPartnerNetwork({ ...target, action: "write", mediaId: begun.attachment.id, offset: BigInt(offset), data: bytes.slice(offset, offset + 256 * 1024) }, { signal: lifetime.current.signal });
      assertMediaCurrent(); if (response.offset !== BigInt(Math.min(offset + 256 * 1024, bytes.length))) throw new Error(); offset = Number(response.offset); }
    return begun.attachment;
  };
  const upload = async (files: readonly File[]) => {
    const existingCount = attachments.filter(attachment => !picked.some(item => item.id === attachment.id)).length + picked.length;
    if (!files.length || !allowed || busy || preparingSend.current || files.length + existingCount > 20) return;
    try {
      assertMediaCurrent();
      const local: AttachmentDraft[] = [];
      for (const file of files) {
        if (file.size < 1 || file.size > 100 * 1024 * 1024) throw new Error();
        local.push({ id: `local:${randomUuid()}`, file, kind: file.type.startsWith("image/") ? "image" : "file" });
      }
      setPicked(previous => [...previous, ...local]);
    } catch (reason) { if (!lifetime.current.signal.aborted) setError(errorText(reason, m)); }
  };
  const react = async (message: wire.PartnerNetworkMessage, emoji: string) => {
    const signal = lifetime.current.signal;
    if (!allowedRef.current || signal.aborted || message.deleted) return;
    try {
      const completed = await reactions.toggle(message, emoji, async request => {
        signal.throwIfAborted(); if (!allowedRef.current) throw new Error(m.denied);
        await api.reactPartnerNetwork({ ...target, ...request }, { signal });
      });
      if (completed && !signal.aborted) await read(false, signal, reading.current?.after.length ? "latest" : "refresh");
    } catch (reason) { if (!signal.aborted) setError(errorText(reason, m)); }
  };
  const shareMode = Object.hasOwn(sharing, thread), shareIds = new Set(sharing[thread] ?? []), timelineId = `${target.roomId}:${thread}`;
  const shareable: TimelineItemView[] = messages.filter(message => !message.deleted && message.kind !== "member-joined" && message.kind !== "capability-notice").map(message => ({ id: message.id, sequence: message.sequence,
    createdAt: Number(message.createdAtMs), kind: message.authorId === room?.selfId ? "user" : "assistant", text: message.kind === "thread-share" ? message.sharedReply?.text ?? m.sourceUnavailable : message.text || message.task?.title || "" }));
  const toggleShare = (id: string) => setSharing(previous => ({ ...previous, [thread]: (previous[thread] ?? []).includes(id) ? previous[thread]!.filter(value => value !== id) : [...previous[thread] ?? [], id] }));
  const inlineFiles = useRef(new Map<string, () => void>());
  const download = async (attachment: wire.PartnerNetworkAttachment) => {
    try { let offset = 0n; const chunks: Uint8Array<ArrayBuffer>[] = [];
      while (offset < attachment.sizeBytes) { const response = await api.mediaPartnerNetwork({ ...target, action: "read", mediaId: attachment.id, offset }, { signal: lifetime.current.signal }); if (response.offset !== offset + BigInt(response.data.byteLength) || !response.data.length) throw new Error(); chunks.push(Uint8Array.from(response.data)); offset = response.offset; }
      const url = URL.createObjectURL(new Blob(chunks, { type: attachment.mediaType })), link = document.createElement("a"); link.href = url; link.download = attachment.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (reason) { if (!lifetime.current.signal.aborted) setError(errorText(reason, m)); }
  };
  const followThread = async () => {
    if (!snapshot?.readerStateSupported || !thread || busy) return;
    followAttempt.current ??= { id: randomUuid(), following: !snapshot.threadFollowing, through: snapshot.threadReadSequence };
    const original = followAttempt.current; setBusy(true);
    try { await api.managePartnerNetwork({ ...target, operationId: original.id, action: "follow-thread", threadRootId: thread, following: original.following, throughSequence: original.through }, { signal: lifetime.current.signal });
      if (!lifetime.current.signal.aborted) { followAttempt.current = undefined; await read(); } }
    catch (reason) { if (!lifetime.current.signal.aborted) setError(errorText(reason, m)); } finally { if (!lifetime.current.signal.aborted) setBusy(false); }
  };
  const interestingThreads = snapshot?.threads.filter(value => value.rootId !== openThread && value.unreadCount > 0n && (value.mentioned || value.following)) ?? [];
  const [, updateReaders] = useState(0);
  const readers = useMemo(() => new wire.PartnerMessageReaders(api, lifetime.current.signal, () => updateReaders(n => n + 1)),
    [api, draftScope, thread]);
  const receiptMessage = readers.current(room, messages);
  useEffect(() => readers.sync(room, receiptMessage), [readers, room, receiptMessage]);
  const [, updateMentions] = useState(0);
  const refreshMentions = useRef(read); refreshMentions.current = read;
  const inbox = useMemo(() => new wire.PartnerMentionInbox(api, lifetime.current.signal, randomUuid, () => updateMentions(n => n + 1),
    () => { void refreshMentions.current(); }), [api, draftScope, thread]);
  const [hintVisible, setHintVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const update = () => setHintVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const hintScope = !thread && hintVisible && room ? JSON.stringify([draftScope, room.hostServerId, room.selfId]) : "";
  const persistentHint = room?.chatMode === "topic";
  useLayoutEffect(() => {
    if (hintScope) return inbox.enterHints(hintScope, persistentHint);
  }, [inbox, hintScope, persistentHint]);
  useLayoutEffect(() => {
    if (hintScope && room) void inbox.syncHints(room, snapshot?.personalMentions);
  }, [inbox, hintScope, persistentHint, room, snapshot?.personalMentions]);
  const hint = hintScope && !shareMode && !settings && !threadList && !inbox.open && !receiptMessage
    ? inbox.hint(hintScope) : undefined;
  useEffect(() => {
    const timeline = list.current;
    if (!room || !hasTimelineViewport(timeline) || settings || threadList || inbox.open || receiptMessage || shareMode
      || !messages.some(row => row.unreadMention && row.threadRootId === thread)) return;
    const exposure = new wire.PartnerMentionExposure();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sample = () => {
      clearTimeout(timer);
      if (!partnerTimelineExposed(timeline)) return exposure.reset();
      const bounds = timeline.getBoundingClientRect();
      const top = Math.max(0, bounds.top), bottom = Math.min(timeline.ownerDocument.documentElement.clientHeight, bounds.bottom);
      const elements = new Map([...timeline.querySelectorAll<HTMLElement>("[data-rendered-share-message-id]")]
        .map(row => [row.dataset.renderedShareMessageId, row]));
      const seen = exposure.sample(messages, row => {
        if (row.threadRootId !== thread) return false;
        const rect = elements.get(row.id)?.getBoundingClientRect();
        return !!rect && rect.width > 0 && wire.readablePartnerMention(rect.top - top, rect.height, bottom - top);
      }, performance.now());
      if (seen.length) void inbox.mark(room, seen);
      const delay = exposure.nextCheck(performance.now());
      if (delay !== undefined) timer = setTimeout(sample, delay);
    };
    sample();
    const sizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(sample);
    sizes?.observe(timeline);
    if (timeline.firstElementChild) sizes?.observe(timeline.firstElementChild);
    timeline.addEventListener("scroll", sample);
    const stop = observePartnerTimelineExposure(timeline, sample);
    return () => { clearTimeout(timer); sizes?.disconnect(); stop(); timeline.removeEventListener("scroll", sample); };
  }, [inbox, inbox.open, receiptMessage, room, messages, thread, settings, threadList, shareMode]);
  const newestUnread = interestingThreads.reduce((latest, value) => value.latestUnreadSequence > latest ? value.latestUnreadSequence : latest, 0n);
  const unreadStart = !thread ? messages.findIndex(message => !message.deleted && message.id === unreadEntry.current) : openedRead.current !== undefined ? messages.findIndex(message => message.threadRootId === thread
    && !message.deleted && message.kind !== "member-joined" && message.authorId !== room?.selfId && message.sequence > openedRead.current!) : -1;
  const firstReply = messages.findIndex(message => message.threadRootId === thread), showUnreadDivider = unreadStart >= 0 && (!thread || unreadStart > firstReply);
  const speaking = snapshot?.plans.find(plan => plan.kind === "talk" && plan.status === "running")?.steps.find(step => step.status === "running");
  const speakingName = room?.members.find(actor => actor.id === speaking?.actorId)?.name;
  return <section className="partner-group-page partner-network-page"><header className="partner-group-header">
    {(thread || !onPaneTitle && controller.state.partnerWindowOwner === undefined) && <IconButton label={thread ? m.close : m.back} onClick={() => thread ? setThread("") : onOpenNavigation()}><ArrowLeft /></IconButton>}
    {room?.avatarSha256 && <NetworkAvatar api={api} room={room} />}
    <div><h1>{thread ? m.replies : room?.name || m.title}</h1><small>{speakingName ? `${speakingName} · ${m.speaking}` : thread ? room?.name : `${room?.members.filter(member => member.state === "joined").length ?? 0} ${m.members}`}</small></div>
    {!thread && room && snapshot?.personalMentions && <Button tone="ghost" aria-haspopup="dialog" aria-label={m.personalMentions}
      title={m.personalMentions} onClick={() => void inbox.show(room)}>@{snapshot.personalMentions.unreadCount || ""}</Button>}
    {thread && snapshot?.readerStateSupported ? <Button tone="ghost" aria-pressed={snapshot.threadFollowing} disabled={busy || !allowed} onClick={() => { void followThread(); }}>{snapshot.threadFollowing ? m.following : m.follow}</Button> : <IconButton label={m.settings} onClick={() => setSettings(true)} disabled={!room}><Settings /></IconButton>}
  </header>
    {error && <p className="partner-group-error" role="alert">{error}<Button onClick={() => { void read(); }}>{m.refresh}</Button></p>}
    {room && inbox.readFailed && !inbox.open && <p role="alert">{m.mentionReadFailed}<Button onClick={() => void inbox.retry(room)}>{m.retry}</Button></p>}
    {room && receiptMessage && <Modal open showClose closeLabel={m.close} title={m.messageReaders} onClose={() => readers.close()}>
      <div className="partner-group-form" data-rendered-share-exclude="">
        {readers.failed ? <p role="alert">{m.unavailable}</p>
          : !readers.result ? <p role="status">{m.loading}</p>
          : !readers.result.listed ? <p>{m.readersTotal.replace("{read}", String(readers.result.readCount)).replace("{total}", String(readers.result.eligibleCount))}</p>
          : !readers.result.readCount ? <p>{m.noReaders}</p>
          : readers.result.readers.map(row => <div key={row.actorId} className="partner-network-reader">
            {!row.formerMember && <MemberPhoto api={api} room={room} id={row.actorId} />}
            <span>{row.name}{row.formerMember && ` · ${m.formerReader}`}</span>
            <time>{new Date(Number(row.readAtMs)).toLocaleString(controller.state.effectiveLocale)}</time>
          </div>)}
        {(readers.failed || readers.result) && <Button tone="ghost" onClick={() => void readers.show(room, receiptMessage)}>
          {readers.failed ? m.retry : m.refresh}
        </Button>}
      </div>
    </Modal>}
    {room && inbox.open && <Modal open showClose closeLabel={m.close} title={m.personalMentions} onClose={() => inbox.close()}>
      <div className="partner-group-form">
        <Button tone="ghost" disabled={inbox.loading} onClick={() => void inbox.show(room, !inbox.history)}>
          {inbox.history ? m.unreadMentions : m.mentionHistory}
        </Button>
        {!inbox.history && inbox.items.length > 0 && <Button disabled={inbox.saving || inbox.readFailed}
          onClick={() => void inbox.mark(room, inbox.items)}>{m.markMentions}</Button>}
        {inbox.readFailed && <p role="alert">{m.mentionReadFailed}<Button onClick={() => void inbox.retry(room)}>{m.retry}</Button></p>}
        {inbox.loadFailed && <p role="alert">{m.unavailable}<Button onClick={() => void inbox.show(room, inbox.history)}>{m.retry}</Button></p>}
        {inbox.loading && <Spinner />}
        {!inbox.loading && !inbox.loadFailed && !inbox.items.length && <p>{m.noMentions}</p>}
        {inbox.items.map(item => <Button key={item.messageId} tone="ghost" onClick={() => {
          inbox.close(); setThread(item.threadRootId, undefined, item);
        }}>{[item.unread && m.unread, item.authorName, item.threadRootId && m.mentionInThread, item.text].filter(Boolean).join(" · ")}</Button>)}
        {inbox.before !== undefined && <Button disabled={inbox.loading} onClick={() => void inbox.show(room, true, inbox.before)}>{m.moreMentions}</Button>}
      </div>
    </Modal>}
    {failures.error && !error && <p role="status">{m.unavailable}</p>}
    {room?.state !== "active" && room && <p className="partner-group-error">{room.state === "archived" ? m.archived : m.dissolved}</p>}
    {!snapshot && !error && <Spinner />}
    <div className={`partner-group-timeline${shareMode ? " is-share-selecting" : ""}`} ref={list} data-timeline-session-id={timelineId} onScroll={() => {
      if (!hasTimelineViewport(list.current)) return;
      following.current = list.current.scrollHeight - list.current.scrollTop - list.current.clientHeight <= 48;
      markVisible();
      if (following.current && reading.current?.next !== undefined && !activeRead.current && list.current.scrollTop > 0) {
        void read(false, lifetime.current.signal, "next");
      }
    }}><ConversationLinks controller={allowed && !shareMode ? controller : undefined} sourceKey={JSON.stringify([journal.scope, timelineId, room?.selfId])}>
    <div className="partner-group-timeline-content">
      {snapshot?.hasMore && <Button onClick={() => { void read(true); }}>{m.older}</Button>}
      {messages.map((message, index) => message.deleted ? <div key={message.id} className="partner-group-divider">
        {m.messageDeleted}
        {!thread && message.threadPreview && <Button tone="ghost" onClick={() => setThread(message.id)}>
          {message.threadPreview.replyCount.toString()} {m.replies}
        </Button>}
      </div> : message.kind === "capability-notice" ? <div key={message.id}>
        {showUnreadDivider && index === unreadStart && <p className="partner-network-unread-divider" role="separator">{thread ? m.newRepliesDivider : m.newMessagesDivider}</p>}
        <p className="partner-group-divider">{message.authorName}: {wire.partnerNetworkMessageBody(message, controller.state.effectiveLocale)}</p>
      </div> : message.kind === "member-joined" ? <div key={message.id}><p className="partner-group-divider">{message.authorName} {m.joinedEvent}</p><NetworkFailureNotice jobs={failures.bySource.get(message.id)} room={room} locale={controller.state.effectiveLocale} /></div> : <article data-rendered-share-message-id={message.id} className={`partner-group-message${message.kind === "plan" && snapshot?.plans.some(plan => plan.id === message.planId && plan.kind === "talk") ? " is-queue" : message.authorId === room?.selfId ? " is-user" : ""}`} key={message.id}>
        {showUnreadDivider && index === unreadStart && <p className="partner-network-unread-divider" role="separator">{thread ? m.newRepliesDivider : m.newMessagesDivider}</p>}
        <div className="partner-group-message-body">{!(message.kind === "plan" && snapshot?.plans.some(plan => plan.id === message.planId && plan.kind === "talk")) && <header>{room && <MemberPhoto api={api} room={room} id={message.authorId} />}<strong>{message.authorName}</strong><time dateTime={new Date(Number(message.createdAtMs)).toISOString()}>{new Date(Number(message.createdAtMs)).toLocaleTimeString(controller.state.effectiveLocale, { hour: "2-digit", minute: "2-digit" })}</time></header>}
        {shareMode && <label data-rendered-share-exclude=""><input type="checkbox" aria-label={m.selectMessage} checked={shareIds.has(message.id)} onChange={() => toggleShare(message.id)} />{m.selectMessage}</label>}
        {(message.revision > 1 || (message.sharedReply?.revision ?? 0) > 1) && <small>{m.edited}</small>}
        {message.topicTitle && <h3>{message.topicTitle}</h3>}
        {message.locked && <small>{m.topicLocked}</small>}
        {message.quoteId && <blockquote>{wire.groupOwnWords(messages.find(original => original.id === message.quoteId && !original.deleted)?.text ?? "").slice(0, 240) || m.quote}</blockquote>}
        {message.kind === "plan" && room && snapshot?.plans.find(plan => plan.id === message.planId) ? <NetworkPlanCard plan={snapshot.plans.find(plan => plan.id === message.planId)!} room={room} locale={controller.state.effectiveLocale} busy={busy || !allowed} action={(...args) => { void actPlan(...args); }} /> : message.kind === "thread-share" ? <blockquote><strong>{message.sharedReply?.authorName ?? m.sourceUnavailable}</strong>{message.sharedReply ? <><NetworkMessageText text={message.sharedReply.text} author={message.sharedReply.authorName} human={!!room?.members.some(actor => actor.id === message.sharedReply?.authorId && actor.kind === "human")} t={t} />{message.sharedReply.attachments.map(attachment => <NetworkMedia key={attachment.id} api={api} target={target} attachment={attachment} m={m} t={t} owner={journal.scope} previewAllowed={allowed} download={() => { void download(attachment); }} />)}<Button data-rendered-share-exclude="" onClick={() => setThread(message.sharedReply!.threadRootId, message.sharedReply!.id)}>{m.replies}</Button></> : null}</blockquote> : <GroupAttachmentContext.Provider value={href => {
          const file = wire.partnerNetworkInlineAttachment(message, href);
          return file && allowed && !shareMode ? () => inlineFiles.current.get(JSON.stringify([message.id, file.id]))?.() : undefined;
        }}><NetworkMessageText text={wire.partnerNetworkMessageBody(message, controller.state.effectiveLocale)} author={message.authorName} human={!!room?.members.some(actor => actor.id === message.authorId && actor.kind === "human")} t={t} /></GroupAttachmentContext.Provider>}
        {message.task && <section className="partner-network-task"><strong>{message.task.title}</strong><span>{wire.partnerNetworkTaskStatus(message.task.status, controller.state.effectiveLocale)}</span>{message.task.question && <p>{message.task.question}</p>}{message.task.ownerId === room?.selfId && message.task.homeServerId === profile?.serverId && message.task.sessionId && <Button data-rendered-share-exclude="" onClick={() => controller.navigate({ kind: "session", sessionId: message.task!.sessionId })}>{m.openTask}</Button>}</section>}
        {message.attachments.map(attachment => <NetworkMedia key={attachment.id} register={open => {
          const key = JSON.stringify([message.id, attachment.id]);
          inlineFiles.current.set(key, open);
          return () => { inlineFiles.current.delete(key); };
        }} api={api} target={target} attachment={attachment} m={m} t={t} owner={journal.scope} previewAllowed={allowed} download={() => { void download(attachment); }} />)}
          <NetworkFailureNotice jobs={failures.bySource.get(message.id)} room={room} locale={controller.state.effectiveLocale}
            retry={message.authorId === room?.selfId && allowed ? retryDecision : undefined} busy={busy} />
        {message.threadPreview && !thread && <Button data-rendered-share-exclude="" tone="ghost" onClick={() => setThread(message.id)}>{message.threadPreview.replyCount.toString()} {m.replies} · {message.threadPreview.authorName}: {wire.groupOwnWords(message.threadPreview.text)}{snapshot?.readerStateSupported && snapshot.threads.find(value => value.rootId === message.id && value.unreadCount > 0n) && <span className="partner-network-thread-unread"> · {m.newReplies.replace("{count}", snapshot.threads.find(value => value.rootId === message.id)!.unreadCount.toString())}{snapshot.threads.find(value => value.rootId === message.id)?.mentioned ? ` · ${m.mentionedYou}` : ""}</span>}</Button>}
        {room && allowed && textEdit?.draft.id === message.id && <div data-rendered-share-exclude="">
          <label>{m.editMessage}<textarea autoFocus aria-label={m.editMessage} rows={3} maxLength={8000} disabled={busy}
            value={textEdit.draft.text} onChange={event => setTextDraft({ ...textEdit.draft, text: event.currentTarget.value, attempt: undefined })}
            onKeyDown={event => { if (event.key === "Escape" && !busy) { event.stopPropagation(); setTextDraft(undefined); } }} /></label>
          {textEdit.conflict && <p role="alert">{m.editConflict}<br />{textEdit.latest}</p>}
          {message.editWork && <p role="status">{message.editWork === "restart" ? m.editRestart : m.editStop}</p>}
          <div className="partner-network-message-actions">
            {textEdit.conflict && <Button tone="ghost" disabled={busy}
              onClick={() => setTextDraft(wire.startPartnerNetworkTextDraft(room, message))}>{m.reloadMessage}</Button>}
            <Button disabled={busy || !textEdit.canSave} onClick={() => {
              const attempt = wire.submitPartnerNetworkTextDraft(room, message, textEdit.draft, randomUuid());
              if (attempt) { setTextDraft({ ...textEdit.draft, attempt }); void manage(attempt); }
            }}>{textEdit.conflict ? m.overwriteMessage : m.save}</Button>
            <Button tone="ghost" disabled={busy} onClick={() => setTextDraft(undefined)}>{m.cancel}</Button>
          </div>
        </div>}
        <div className="partner-network-message-actions" data-rendered-share-exclude="">
          {room && <CopyGroupMessage text={wire.partnerNetworkMessageCopyText(room, message)} locale={controller.state.effectiveLocale} />}
          <Button tone="ghost" onClick={() => setSharing(previous => ({ ...previous, [thread]: [message.id] }))}>{m.share}</Button>{!topic.post && (!thread || room?.supportsTopicReplyRules) && <Button tone="ghost" disabled={!allowed || busy || topic.blocked || message.deleted} onClick={() => quoteMessage(message)}>{m.quote}</Button>}<Button tone="ghost" onClick={() => setThread(message.threadRootId || message.id)}>{m.thread}</Button>
          {room && wire.canViewPartnerReaders(room, message) && <Button tone="ghost"
            onClick={() => void readers.show(room, message)}>{message.readByOthers ? m.readReceipt : m.sentReceipt}</Button>}
          {room && allowed && message.canEdit && !textEdit && <Button tone="ghost" disabled={busy}
            onClick={() => setTextDraft(wire.startPartnerNetworkTextDraft(room, message))}>{m.editMessage}</Button>}
          {room && allowed && message.canDelete && <Button tone="ghost" disabled={busy} onClick={() => {
            const request = wire.partnerNetworkDeletion(room, message);
            if (request && window.confirm(message.threadPreview || message.topicRoot ? m.deleteTopicQuestion : m.deleteQuestion)) void manage(request);
          }}>{m.deleteMessage}</Button>}
          {room && wire.canLockPartnerNetworkTopic(room, message) && <Button tone="ghost" disabled={busy}
            onClick={() => { void manage(message.locked ? "unlock-topic" : "lock-topic", "", message.id); }}>{message.locked ? m.unlockTopic : m.lockTopic}</Button>}
          {room && allowed && message.canRenameTopic && (rename?.threadRootId === message.id ? <>
            <input autoFocus aria-label={m.newTitle} value={rename.draft} disabled={busy}
              onChange={event => setTopicEdit({ ...rename, operationId: randomUuid(), draft: wire.editPartnerNetworkTopicTitle(
                rename.draft, event.currentTarget.value, event.currentTarget.selectionEnd ?? undefined) })}
              onKeyDown={event => { if (event.key === "Escape" && !busy) setTopicEdit(undefined); }} />
            <Button disabled={busy || !renamedTitle || renamedTitle === rename.original} onClick={() => { void manage("rename-topic"); }}>{m.save}</Button>
            <Button tone="ghost" disabled={busy} onClick={() => setTopicEdit(undefined)}>{m.cancel}</Button>
          </> : <Button tone="ghost" disabled={busy || !!rename}
            onClick={() => setTopicEdit(wire.startPartnerNetworkTopicRename(room, message, randomUuid()))}>{m.renameTopic}</Button>)}
          {room?.chatMode !== "topic" && !!thread && message.threadRootId && <Button tone="ghost" disabled={!allowed} onClick={() => { void manage("share-thread", "", message.id); }}>{m.shareToMain}</Button>}
          <details open={reactionPicker === message.id} onToggle={event => {
            const open = event.currentTarget.open;
            if (open) setFullPicker("");
            setReactionPicker(previous => open ? message.id : previous === message.id ? "" : previous);
          }}><summary>{m.reaction}</summary>{reactionPicker === message.id && <>{(fullPicker === message.id ? wire.partnerNetworkReactionChoices : recents.choices).map(emoji => <Button key={emoji} tone="ghost" disabled={!allowed}
            aria-pressed={reactions.view(message).some(row => row.emoji === emoji && row.actorIds.includes(room!.selfId))}
            onClick={() => { void react(message, emoji); }}>{emoji}</Button>)}{fullPicker !== message.id && <Button tone="ghost" onClick={() => setFullPicker(message.id)}>{m.moreReactions}</Button>}</>}</details>
          {reactions.view(message).map(reaction => <span className="partner-network-reaction" key={reaction.emoji} aria-label={`${reaction.emoji} ${reaction.actorIds.length <= 3 ? reaction.actorIds.map(id => room?.members.find(member => member.id === id)?.name || "?").join(", ") : reaction.actorIds.length}`}>{reaction.emoji} {reaction.actorIds.length <= 3 ? reaction.actorIds.map(id => <span className="partner-network-initial" key={id} aria-hidden="true">{(room?.members.find(member => member.id === id)?.name || "?").slice(0, 1)}</span>) : reaction.actorIds.length}</span>)}</div>
      </div></article>)}
      {reading.current?.next !== undefined && <div className="partner-network-message-actions" data-rendered-share-exclude="">
        <Button onClick={() => { void read(false, lifetime.current.signal, "next"); }}>{m.newer}</Button>
        <Button tone="ghost" onClick={() => { void read(false, lifetime.current.signal, "latest"); }}>{m.jumpLatest}</Button>
      </div>}
      {room && pending.filter(item => item.request.threadRootId === thread && item.request.operationId !== editing?.request.operationId && (!item.messageId || !messages.some(message => message.id === item.messageId))).map(item =>
        <article className="partner-group-message is-user" key={item.request.operationId}><div className="partner-group-message-body">
          {item.request.topicTitle && <strong>{item.request.topicTitle}</strong>}<GroupQuotes quotes={wire.parseGroupQuotes(item.request.text).quotes} /><p>{wire.parseGroupQuotes(item.request.text).body}</p><small>{item.status === "failed" ? item.rejected ? m.sendRejected : m.failed : m.sending}</small>
          {item.status === "failed" && !item.messageId && <div className="partner-network-message-actions">
            {!item.rejected && <Button disabled={!allowed || !journalReady || busy} onClick={() => { if (allowedRef.current && journalReady && !busy) submit(item); }}>{m.retry}</Button>}
            <Button disabled={!allowed || busy || !!quotes.length || !!draft || !!attachments.length || !!picked.length} onClick={() => {
              const restored = wire.parseGroupQuotes(item.request.text);
              setQuotes(restored.quotes); setTopicTitle(item.request.topicTitle); setDraft(restored.body); setMentions(item.request.mentions); setMentionAll(item.request.mentionAll); setDivision(item.request.forcePlan); setQuote(item.request.quoteId);
              setAttachments(item.request.attachments); tracked.current = []; setEditing({ request: item.request, useOriginalAudience: true });
            }}>{m.edit}</Button>
            <Button disabled={!journalReady || busy} onClick={() => { void discard(item); }}>{m.discardSend}</Button>
          </div>}
        </div></article>)}
      {snapshot?.executions.filter(job => ["queued", "running"].includes(job.status)).map(job => <p role="status" key={job.id}>{room?.assistantId === job.actorId ? "Joko" : room?.members.find(actor => actor.id === job.actorId)?.name} · {job.status === "queued" ? m.waiting : m.replying}</p>)}
      {room && snapshot?.plans.filter(plan => plan.status === "waiting").map(plan => <NetworkPlanFollowUp key={plan.id} plan={plan} room={room} locale={controller.state.effectiveLocale} busy={busy || !allowed} action={(...args) => { void actPlan(...args); }} />)}
      {allowed && <NetworkOwnerControls api={api} target={{ ...target, threadRootId: thread }} controller={controller} t={t} />}
    </div></ConversationLinks></div>
    {hint && <div className="partner-mention-anchor">
      <div className="partner-mention-hint" onMouseDown={event => event.preventDefault()}>
        <Button tone="ghost" onClick={() => setThread(hint.target.threadRootId, undefined, hint.target)}>
          {m.mentionHint} · {hint.count}
        </Button>
        <IconButton label={m.dismissMentionHint} onClick={() => inbox.dismissHint()}>×</IconButton>
      </div>
    </div>}
    {!thread && newestUnread > dismissedThreads && <div className="partner-network-thread-hint"><Button onClick={() => interestingThreads.length === 1 ? setThread(interestingThreads[0]!.rootId) : setThreadList(true)}>{m.threadUpdates} · {interestingThreads.length}</Button><IconButton label={m.close} onClick={() => setDismissedThreads(newestUnread)}>×</IconButton></div>}
    {!thread && threadList && <Modal open showClose closeLabel={m.close} title={m.threadList} onClose={() => setThreadList(false)}><div className="partner-group-form">{snapshot?.threads.map(value => <Button key={value.rootId} tone="ghost" onClick={() => { setThreadList(false); setThread(value.rootId); }}>{wire.groupOwnWords(value.rootText || value.text)} · {value.unreadCount > 0n ? m.newReplies.replace("{count}", value.unreadCount.toString()) : value.replyCount.toString()}{value.mentioned ? ` · ${m.mentionedYou}` : ""}</Button>)}</div></Modal>}
    {shareMode && <ShareSelectionBar ownerKey={`${journal.scope}:${thread}`} sessionId={timelineId} sessionName={room?.name ?? m.title} messages={shareable} selectedIds={shareIds} locale={controller.state.effectiveLocale} t={t} getTimelineRoot={() => list.current} onToggleAll={() => setSharing(previous => ({ ...previous, [thread]: shareIds.size === shareable.length ? [] : shareable.map(message => message.id) }))} onCancel={() => setSharing(previous => { const value = { ...previous }; delete value[thread]; return value; })} />}
    {room && <form className="partner-network-composer" onDrop={event => { event.preventDefault(); void upload(Array.from(event.dataTransfer.files)); }} onDragOver={event => event.preventDefault()} onSubmit={event => { event.preventDefault(); void send(); }}>
      {deletedThread ? <p role="status">{m.deletedThread}</p> : topic.blocked ? <p role="status">{topic.locked ? m.topicLocked : m.topicRestricted}</p> : topic.post &&
        <input aria-label={m.topicTitle} placeholder={m.topicTitle} value={topicTitle} disabled={!allowed || busy}
          onChange={event => setTopicTitle(wire.editPartnerNetworkTopicTitle(topicTitle, event.currentTarget.value, event.currentTarget.selectionEnd ?? undefined))} />}
      {sendDelay > 0 && <p role="status">{m.slowmodeWait.replace("{seconds}", String(sendDelay))}</p>}
      <GroupDraftQuotes key={timelineId} timeline={list} quotes={quotes} locale={controller.state.effectiveLocale} disabled={!allowed || topic.blocked || busy || shareMode}
        onChange={next => { setQuotes(next); attempt.current = undefined; }} focus={() => editor.current?.focus()} />
      {outgoing.length > 8000 && <p role="alert">{wire.groupQuoteCopy(controller.state.effectiveLocale).limit}</p>}
      {quote && <p>{m.quote}: {wire.groupOwnWords(messages.find(message => message.id === quote && !message.deleted)?.text ?? "").slice(0, 120)} <Button type="button" onClick={() => setQuote("")}>{m.clearQuote}</Button></p>}
      {division && <p>{planCopy.divisionTag}<Button type="button" onClick={() => setDivision(false)}>{planCopy.removeDivision}</Button></p>}
      <ComposerAttachmentTray ownerKey={`${journal.scope}:${thread}`} attachments={previews} t={t} removeDisabled={busy || !allowed} onRemove={item => { materializedUploads.current.delete(item.id); setAttachments(previous => previous.filter(value => value.id !== item.id)); setPicked(previous => previous.filter(value => value.id !== item.id)); }} onSaveImageAnnotations={(item, strokes) => {
        if (busy || preparingSend.current || !allowedRef.current) throw new Error(m.unavailable);
        const next = editImageAttachment(pickedRef.current, item, strokes); if (next === pickedRef.current) return; materializedUploads.current.delete(item.id); pickedRef.current = next; setPicked(next);
      }} />
      {attachments.filter(attachment => !picked.some(item => item.id === attachment.id)).map(attachment => <span key={attachment.id}>{attachment.name} <Button type="button" onClick={() => setAttachments(previous => previous.filter(item => item.id !== attachment.id))}>×</Button></span>)}
      <textarea ref={editor} aria-label={m.message} onKeyDown={event => {
        handleMentionKey(event);
        if (event.defaultPrevented) return;
        const intent = textComposerEnter(event.nativeEvent, controller.state.preferences?.composerSendShortcut ?? "enter", event.currentTarget.value);
        if (intent === "queue" || intent === "ignore") event.preventDefault();
        if (intent === "queue") event.currentTarget.form?.requestSubmit();
      }} aria-autocomplete="list"
        aria-controls={menuOpen ? mentionList : undefined} aria-activedescendant={menuOpen ? mentionList + "-" + activeIndex : undefined} placeholder={speakingName ? m.notesForSpeaker : m.message} value={draft} maxLength={8000} disabled={!allowed} onBeforeInput={event => { selection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }; }} onSelect={event => { const { selectionStart: start, selectionEnd: end } = event.currentTarget; selection.current = { start, end }; setCaret(start === end ? end : undefined); }} onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); void upload(Array.from(event.clipboardData.files)); } }} onChange={event => { editDraft(event.target.value); setCaret(event.target.selectionEnd); }} />
      <details open={menuOpen || undefined} onToggle={event => {
        if (!event.currentTarget.open && menuOpen) setDismissedAt(mentionQuery.start);
      }}><summary>{m.mentions}</summary>
        <div className="partner-network-mentions" id={mentionList} role={menuOpen ? "listbox" : undefined} aria-label={m.mentions}>
          {mentionOptions.map((option, index) => {
            const tag = option.kind === "member" ? option.hint : option.kind;
            const label = (option.kind === "member" ? "@" : "") + option.label;
            const hint = tag && m.mentionHints[tag];
            return <Button key={mentionKey(option)} type="button" id={mentionList + "-" + index} aria-label={label} aria-description={hint}
              role={menuOpen ? "option" : undefined} aria-selected={menuOpen ? index === activeIndex : undefined}
              onMouseDown={event => event.preventDefault()} onMouseEnter={() => setHighlight(mentionKey(option))}
              onClick={() => chooseMention(option)}>
              {menuOpen && room && api && option.kind === "member" && <MemberPhoto api={api} room={room} id={option.actorId} />}
              <span>{label}</span>{menuOpen && hint && <small>{hint}</small>}
            </Button>;
          })}
        </div>
      </details>
      {!thread && !topic.post && !room?.singleSpeaker && <Button type="button" disabled={!allowed || busy || snapshot?.plans.some(plan => ["running", "waiting"].includes(plan.status))} onClick={() => setDivision(value => !value)}>{planCopy.divide}</Button>}
      <div><label className="button">{m.upload}<input type="file" multiple disabled={!allowed || busy} onChange={event => { void upload(Array.from(event.target.files ?? [])); event.target.value = ""; }} /></label>{snapshot?.canContinue && <Button type="button" disabled={!allowed || busy} onClick={() => { void manage("continue", "", thread); }}>{m.continue}</Button>}<IconButton type="button" label={m.stop} disabled={!allowed || busy} onClick={() => { void manage("stop"); }}><Square /></IconButton>{room?.singleSpeaker && ["owner", "admin"].includes(self?.role ?? "") && snapshot?.executions.some(job => ["queued", "running"].includes(job.status) && job.requesterId !== room.selfId && !room.members.some(actor => actor.id === job.actorId && actor.ownerId === room.selfId)) && <Button type="button" disabled={!allowed || busy} onClick={() => { if (window.confirm(m.destructive)) void manage("stop", "", "all"); }}>{m.stopAll}</Button>}<Button type="submit" tone="primary" disabled={!allowed || topic.blocked || sendDelay > 0 || !journalReady || busy || outgoing.length > 8000 || !outgoing.trim() && !attachments.length && !picked.length}><Send aria-hidden="true" />{topic.post ? m.newTopic : m.send}</Button></div>
    </form>}
    {settings && room && <NetworkSettings failedNotification={failedNotification} profileEdit={profileEdit} setProfileDraft={setProfileDraft} localTasks={localTasks} onTask={sessionId => {
      const signal = lifetime.current.signal;
      if (signal.aborted || !wire.isJoinedPartnerNetworkGroup(room)) return;
      setSettings(false);
      controller.navigate({ kind: "session", sessionId }, { isCurrent: () => !signal.aborted });
    }} applications={snapshot?.pendingApplications ?? []} total={snapshot?.pendingApplicationCount ?? 0} api={api} target={target} room={room} partners={partners} m={m} locale={controller.state.effectiveLocale} busy={busy} manage={manage}
      changeAvatar={(value, signal, actorId) => manage(actorId ? "member-avatar" : "group-avatar", actorId ?? "", "", undefined, { value, signal })} onClose={() => setSettings(false)} />}
  </section>;
}
function NetworkFailureNotice({ jobs, room, locale, retry, busy }: { jobs?: readonly wire.PartnerNetworkFailureView[];
  room?: wire.PartnerNetworkRoom; locale: string; busy?: boolean; retry?(job: wire.PartnerNetworkFailureView): void }) {
  return <>{jobs?.map(job => {
    const details = wire.partnerNetworkFailureDetails(job, room, locale);
    return <div data-rendered-share-exclude="" key={JSON.stringify([job.id, String(job.lease)])}>
      <p data-network-execution-failure={job.id} data-failure-lease={String(job.lease)} role="status" className="partner-group-error">
        {room?.members.find(actor => actor.id === job.actorId)?.name}: {wire.partnerNetworkFailureMessage(job.failureCode, locale)}</p>
      {details && <NetworkDiagnostic details={details} key={details.text} />}
      {job.kind === "plan-decision" && retry && <Button disabled={busy} onClick={() => retry(job)}>
        {wire.partnerGroupMessages(locale).planFailed} · {wire.partnerNetworkMessages(locale).retry}
      </Button>}
    </div>;
  })}</>;
}
function NetworkDiagnostic({ details }: { details: NonNullable<ReturnType<typeof wire.partnerNetworkFailureDetails>> }) {
  const [status, setStatus] = useState("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(details.text); setStatus(details.copied); }
    catch { setStatus(details.failed); }
  };
  return <details>
    <summary>{details.label}</summary>
    {details.text.split("\n").map(line => <p key={line}>{line}</p>)}
    <Button tone="ghost" onClick={() => { void copy(); }}>{details.copy}</Button>
    <span role="status">{status}</span>
  </details>;
}
function NetworkMedia({ api, target, attachment, owner, previewAllowed, m, t, download, register }: { register?: (open: () => void) => () => void; api: PartnerNetworkApi; target: { roomId: string; joinId: string }; attachment: wire.PartnerNetworkAttachment; owner: string; previewAllowed: boolean; m: Copy; t: Translator; download(): void }) {
  const mediaOwner = JSON.stringify([owner, target.roomId, target.joinId, attachment.id, attachment.name, attachment.mediaType, attachment.sizeBytes.toString()]);
  const anchor = useRef<HTMLDivElement>(null), thumbnail = useRef<HTMLButtonElement>(null);
  const [loaded, setLoaded] = useState<{ owner: string; url: string }>(), [error, setError] = useState(false), [opened, setOpened] = useState<string>();
  const source = loaded?.owner === mediaOwner ? loaded.url : undefined;
  const preview = useRef<AbortController | undefined>(undefined), [previewing, setPreviewing] = useState(false);
  const htmlViewer = previewAllowed && wire.partnerNetworkHtmlName(attachment.name) && attachment.sizeBytes > 0n && attachment.sizeBytes <= BigInt(wire.PARTNER_NETWORK_HTML_LIMIT) ? window.jokoDesktop?.partnerNetworkHtml : undefined;
  useEffect(() => () => { preview.current?.abort(); }, [api, owner, htmlViewer, target.roomId, target.joinId, attachment.id, attachment.name, attachment.mediaType, attachment.sizeBytes]);
  const showHtml = async () => {
    if (preview.current) { preview.current.abort(); return; }
    if (!htmlViewer) return;
    const opening = new AbortController(); preview.current = opening; setPreviewing(true); setError(false);
    try { await showPartnerNetworkHtml(api, target, attachment, htmlViewer, opening.signal); }
    catch { if (!opening.signal.aborted) setError(true); }
    finally { if (preview.current === opening) { preview.current = undefined; setPreviewing(false); } }
  };
  const image = attachment.mediaType.startsWith("image/");
  useEffect(() => {
    if (!image || htmlViewer) return; const scope = new AbortController(); let url: string | undefined, started = false;
    const load = async () => { if (started || scope.signal.aborted) return; started = true;
      try { if (attachment.sizeBytes > 20n * 1024n * 1024n) throw new Error(); const chunks: Uint8Array<ArrayBuffer>[] = []; let offset = 0n;
        while (offset < attachment.sizeBytes) { const response = await api.mediaPartnerNetwork({ ...target, action: "read", mediaId: attachment.id, offset }, { signal: scope.signal }); scope.signal.throwIfAborted();
          if (response.offset !== offset + BigInt(response.data.length) || !response.data.length || response.offset > attachment.sizeBytes) throw new Error(); chunks.push(Uint8Array.from(response.data)); offset = response.offset; }
        scope.signal.throwIfAborted(); url = URL.createObjectURL(new Blob(chunks, { type: attachment.mediaType })); setLoaded({ owner: mediaOwner, url });
      } catch { if (!scope.signal.aborted) setError(true); }
    };
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); void load(); } }, { rootMargin: "200px" });
    if (observer && anchor.current) observer.observe(anchor.current); else void load();
    return () => { scope.abort(); observer?.disconnect(); if (url) URL.revokeObjectURL(url); };
  }, [api, mediaOwner, image, htmlViewer]);
  const loadNativeFile = async (signal: AbortSignal) => new Blob([
    await readPartnerNetworkAttachmentBytes(api, target, attachment, NATIVE_FILE_OPEN_MAXIMUM_BYTES, signal)
  ], { type: attachment.mediaType });
  const actions: NativeArtifactFileActions | undefined = previewAllowed ? {
    openFile: async (_id, name, size, context) => {
      const host = captureNativeFileOpen();
      if (!host) return { status: "unavailable" };
      if (size > NATIVE_FILE_OPEN_MAXIMUM_BYTES) return { status: "failed", reason: "capacity" };
      return openNativeArtifactFile(await loadNativeFile(context.signal), name, context, host);
    },
    openFileWithApplication: async (_id, name, size, list, application, context) => {
      if (size > NATIVE_FILE_OPEN_MAXIMUM_BYTES) return { status: "failed", reason: "capacity" };
      return openNativeArtifactFileWithApplication(await loadNativeFile(context.signal), name, list, application, context);
    }
  } : undefined;
  useLayoutEffect(() => register?.(() => {
    if (!previewAllowed) return;
    if (htmlViewer) void showHtml();
    else if (image && source) setOpened(mediaOwner);
    else download();
  }));
  return <div ref={anchor} className="partner-network-media">{image && !htmlViewer ? source ? <button ref={thumbnail} type="button" className="partner-network-photo" onClick={() => setOpened(mediaOwner)}><img src={source} alt={attachment.name} /></button> : <span>{attachment.name} · {error ? m.unavailable : m.loading}</span> : <>
    {htmlViewer && <Button onClick={() => { void showHtml(); }}>{previewing ? t("common.close") : t("partnerNetwork.previewHtml", { name: attachment.name })}</Button>}
    <Button onClick={download}>{attachment.name} · {m.download}</Button>
    {htmlViewer && error && <span role="alert">{m.unavailable}</span>}
  </>}
    {opened === mediaOwner && source && <WorkspaceImageLightbox ownerKey={mediaOwner} src={source} name={attachment.name} mediaType={attachment.mediaType}
      showZoomControls returnFocus={thumbnail.current ?? undefined} onClose={() => setOpened(undefined)} onDownload={() => download()}
      toolbarActions={close => <NativeFileActionsMenu actions={actions} artifactId={attachment.id} blobId={attachment.id} name={attachment.name}
        byteSize={Number(attachment.sizeBytes)} sourceRevealAvailable={false} ownerKey={mediaOwner} onOpened={close} t={t} />}
      labels={{ close: m.close, copy: m.copy, copied: t("workspace.imageCopied"), copyFailed: t("workspace.imageCopyFailed"), saveAs: t("workspace.imageSaveAs"), saveFailed: t("workspace.imageSaveFailed"), annotate: t("workspace.imageAnnotate"), discardAnnotation: t("workspace.imageDiscardAnnotation"), undoAnnotation: t("workspace.imageUndoAnnotation"), sendToChat: t("workspace.imageSendToChat"), sendFailed: t("workspace.imageSendFailed"), zoomIn: t("timeline.zoomIn"), zoomOut: t("timeline.zoomOut"), fitImage: t("timeline.fitImage"), actualSize: t("timeline.actualSize"), loading: m.loading, unavailable: m.unavailable }} />}
  </div>;
}
function NetworkInvitations({ api, target, room, m, busy }: {
  api: PartnerNetworkApi; target: { roomId: string; joinId: string }; room: wire.PartnerNetworkRoom; m: Copy; busy: boolean;
}) {
  const [invitation, setInvitation] = useState<wire.InvitePartnerNetworkResponse>();
  const publicAddress = room.publicAddress;
  const [reusable, setReusable] = useState(true), [expiry, setExpiry] = useState("0");
  const [error, setError] = useState<string>(), [copied, setCopied] = useState(false);
  const [expired, setExpired] = useState(false), [pending, setPending] = useState(false);
  const inviteAttempt = useRef<wire.InvitePartnerNetworkRequest | undefined>(undefined);
  const revokeAttempt = useRef<wire.ManagePartnerNetworkRequest | undefined>(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined), flight = useRef(false);
  useLayoutEffect(() => {
    const active = new AbortController();
    lifetime.current = active;
    return () => active.abort();
  }, []);
  const link = invitation?.link;
  const revoked = link?.state === "revoked";
  const until = revoked ? 0n : link?.expiresAtMs ?? 0n;
  useEffect(() => {
    if (!until) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const remaining = until - BigInt(Date.now());
      if (remaining <= 0n) setExpired(true);
      else timer = setTimeout(check, Math.min(Number(remaining), 2_147_483_647));
    };
    check();
    return () => clearTimeout(timer);
  }, [until]);
  const disabled = busy || pending;
  const usable = () => {
    if (!link || revoked || expired) return false;
    if (until && until <= BigInt(Date.now())) { setExpired(true); return false; }
    return true;
  };
  const act = async (action: "invite" | "copy" | "revoke") => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || disabled || flight.current || (action !== "invite" && !usable())) return;
    if (action === "revoke" && (!window.confirm(m.revokeInvitePrompt) || !usable())) return;
    flight.current = true;
    setPending(true); setError(undefined); setCopied(false);
    try {
      if (action === "invite") {
        const lifetimeMs = BigInt(expiry);
        if (!inviteAttempt.current || inviteAttempt.current.reusable !== reusable || inviteAttempt.current.lifetimeMs !== lifetimeMs) {
          inviteAttempt.current = create(wire.InvitePartnerNetworkRequestSchema,
            { ...target, operationId: randomUuid(), expectedRevision: room.revision, reusable, lifetimeMs, ...(publicAddress ? { publicAddress } : {}) });
        }
        const request = inviteAttempt.current;
        const result = await api.invitePartnerNetwork(request, { signal });
        if (signal.aborted) return;
        const issued = result.link;
        if (!issued || !wire.matchesPartnerNetworkInvitation(request, result)) {
          setError(m.inviteInvalid); return;
        }
        inviteAttempt.current = undefined; revokeAttempt.current = undefined;
        setExpired(issued.expiresAtMs !== 0n && issued.expiresAtMs <= BigInt(Date.now()));
        setInvitation(result);
      } else if (action === "copy" && invitation) {
        await navigator.clipboard.writeText(invitation.invitation);
        if (!signal.aborted && usable()) setCopied(true);
      } else if (action === "revoke" && link) {
        if (revokeAttempt.current?.value !== link.id) {
          revokeAttempt.current = create(wire.ManagePartnerNetworkRequestSchema,
            { ...target, operationId: randomUuid(), expectedRevision: room.revision, action: "revoke-link", value: link.id });
        }
        const request = revokeAttempt.current;
        const { room: updated } = await api.managePartnerNetwork(request, { signal });
        if (signal.aborted) return;
        if (!wire.confirmsPartnerNetworkRevocation(request, room, updated)) {
          setError(m.unavailable); return;
        }
        revokeAttempt.current = undefined;
        setInvitation(create(wire.InvitePartnerNetworkResponseSchema, { ...invitation, link: { ...link, state: "revoked" } }));
      }
    } catch (reason) {
      if (signal.aborted) return;
      if (wire.partnerMutationWasRejected(reason)) {
        if (action === "invite") inviteAttempt.current = undefined;
        if (action === "revoke") revokeAttempt.current = undefined;
      }
      setError(action === "copy" ? m.inviteCopyFailed : errorText(reason, m));
    } finally {
      if (!signal.aborted) { flight.current = false; setPending(false); }
    }
  };
  return <>
    {publicAddress ? <p>{m.groupAddress} · {publicAddress}</p> : <>
    <label className="partner-group-check"><input type="checkbox" checked={reusable} disabled={disabled} onChange={event => {
      setReusable(event.target.checked);
      if (!event.target.checked && expiry === "0") setExpiry("86400000");
    }} />{m.reusable}</label>
    <label>{m.expires}<select value={expiry} disabled={disabled} onChange={event => setExpiry(event.target.value)}>
      <option value="0" disabled={!reusable}>{m.permanent}</option><option value="86400000">{m.oneDay}</option><option value="2592000000">{m.thirtyDays}</option>
    </select></label>
    </>}
    <Button disabled={disabled} onClick={() => { void act("invite"); }}>{m.invite}</Button>
    {invitation && link && <div>
      <label>{m.invitation}<input readOnly disabled={revoked || expired} value={invitation.invitation} /></label>
      <p role="status">{revoked ? m.linkRevoked : expired ? m.issuedExpired : until ? m.inviteUntil.replace("{date}", new Date(Number(until)).toLocaleString()) : m.permanent}</p>
      <Button disabled={disabled || revoked || expired} onClick={() => { void act("copy"); }}>{m.copy}</Button>
      {!publicAddress && <Button disabled={disabled || revoked || expired} onClick={() => { void act("revoke"); }}>{m.revoke}</Button>}
      {copied && !revoked && !expired && <p role="status">{m.inviteCopied}</p>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </>;
}

function NetworkSettings({ failedNotification, profileEdit, setProfileDraft, localTasks, onTask, applications, total, api, target, room, partners, m, locale, busy, manage, changeAvatar, onClose }: { applications: readonly wire.PartnerNetworkJoinApplication[]; total: number; api: PartnerNetworkApi; target: { roomId: string; joinId: string }; room: wire.PartnerNetworkRoom; partners: readonly PartnerProfileView[]; m: Copy; locale: string; busy: boolean; manage(action: string, actorId?: string, value?: string, guestRequests?: Omit<wire.PartnerNetworkGuestRequests, "$typeName">): Promise<void>;
  failedNotification?: string; profileEdit?: wire.PartnerNetworkProfileEdit; setProfileDraft(value?: wire.PartnerNetworkProfileEdit): void;
  localTasks: readonly wire.PartnerNetworkLocalTask[]; onTask(id: string): void;
  changeAvatar(value: wire.PartnerGroupAvatarSelection["value"], signal: AbortSignal, actorId?: string): Promise<void>; onClose(): void }) {
  const self = room.members.find(actor => actor.id === room.selfId), admin = self?.state === "joined" && ["owner", "admin"].includes(self.role), owner = self?.role === "owner";
  const details = profileEdit?.profile ?? room;
  const changed = !!profileEdit && profileEdit.expectedRevision !== room.revision;
  const editable = admin && room.availability === "available" && room.state !== "dissolved" && !busy && !changed;
  const editProfile = (change: Partial<wire.PartnerNetworkProfileFields>) =>
    setProfileDraft(wire.editPartnerNetworkProfile(room, profileEdit, change, randomUuid()));
  const [address, setAddress] = useState(room.publicAddress ?? "");
  useEffect(() => setAddress(room.publicAddress ?? ""), [room.publicAddress]);
  const [memberQuery, setMemberQuery] = useState("");
  const searchMembers = useMemo(() => createPartnerMemberSearch(pinyinSearch, room.members.filter(actor => actor.state === "joined"),
    actor => wire.partnerNetworkActorName(actor, room)), [room]);
  const visibleMembers = wire.orderPartnerNetworkMembers(searchMembers(memberQuery), room.selfId);
  const [nicknames, setNicknames] = useState<Record<string, string>>({});
  const confirm = (action: string, actorId = "", value = "", warning = m.destructive) => { if (window.confirm(warning)) void manage(action, actorId, value); };
  return <Modal open showClose closeLabel={m.close} title={m.settings} onClose={onClose}><div className="partner-group-form">
    {admin && room.state === "active" && room.supportsGroupAvatar && <PartnerGroupAvatarSettings m={wire.partnerGroupMessages(locale)} busy={busy} avatar={room.avatarSha256}
      picture={<NetworkAvatar api={api} room={room} />} update={changeAvatar} />}
    <label>{m.name}<input value={details.name} maxLength={40} readOnly={!editable} onChange={event => editProfile({ name: event.target.value })} /></label>
    <label>{m.groupTopic}<input value={details.topic} maxLength={250} readOnly={!editable} onChange={event => editProfile({ topic: event.target.value })} /></label>
    <label>{m.groupBackground}<textarea rows={6} value={details.description} maxLength={2000} readOnly={!editable}
      onChange={event => editProfile({ description: event.target.value })} /></label>
    {admin && <small>{details.description.length}/2000</small>}
    {changed && <p role="alert">{m.profileChanged}</p>}
    {profileEdit && <Button tone="ghost" disabled={busy} onClick={() => setProfileDraft(undefined)}>{changed ? m.reloadProfile : m.cancel}</Button>}
    {admin && <Button disabled={!editable || !profileEdit || !details.name.trim()} onClick={() => { void manage("update-profile"); }}>{m.save}</Button>}
    {self?.state === "joined" && room.notifications && <>
      <label>{m.groupNotifications}<select aria-label={m.groupNotifications}
        disabled={busy || room.state !== "active" || room.availability !== "available"}
        value={room.notifications.inherited ? "" : room.notifications.mode}
        onChange={event => void manage("notifications", "", event.target.value)}>
        {room.notifications.inherited && <option value="" disabled>
          {wire.networkNotificationLabel(room.notifications.mode, m)} · {m.notifyInherited}
        </option>}
        {wire.networkNotificationModes.map(mode => <option key={mode} value={mode}>{wire.networkNotificationLabel(mode, m)}</option>)}
      </select></label>
      <p>{wire.networkNotificationHint(room.notifications.mode, m)}</p>
      {failedNotification && (room.notifications.inherited || room.notifications.mode !== failedNotification) && <p role="alert">{m.notifyFailed}</p>}
    </>}
    {admin && room.state === "active" && !!room.chatMode && <>
      <label>{m.chatMode}<select value={room.chatMode} disabled={busy} onChange={event => {
        const mode = event.currentTarget.value;
        if (mode === "topic" && room.supportsTopicReplyRules && room.replyMode === "all" && !window.confirm(m.switchToTopics)) return;
        void manage("chat-mode", "", mode);
      }}>
        <option value="standard">{m.standardMode}</option><option value="topic">{m.topicMode}</option>
      </select></label>
      {room.chatMode === "topic" && <>
        <label>{m.postPermission}<select value={room.topicPostPermission} disabled={busy} onChange={event => { void manage("topic-post-permission", "", event.currentTarget.value); }}>
          <option value="all">{m.allMembers}</option><option value="managers">{m.managersOnly}</option>
        </select></label>
        <label>{m.topicInterval}<select value={room.topicPostSlowmodeSeconds} disabled={busy} onChange={event => { void manage("topic-slowmode", "", event.currentTarget.value); }}>
          {wire.partnerNetworkSlowmodeChoices(room.topicPostSlowmodeSeconds).map(seconds => <option value={seconds} key={seconds}>
            {seconds ? m.slowmodeSeconds.replace("{seconds}", String(seconds)) : m.slowmodeOff}
          </option>)}
        </select></label>
      </>}
    </>}
    {admin && room.state === "active" && room.slowmodeSeconds !== undefined && <label>{room.chatMode === "topic" ? m.replyInterval : m.slowmode}
      <select value={room.slowmodeSeconds} disabled={busy} onChange={event => { void manage("slowmode", "", event.currentTarget.value); }}>
        {wire.partnerNetworkSlowmodeChoices(room.slowmodeSeconds).map(seconds => <option value={seconds} key={seconds}>
          {seconds ? m.slowmodeSeconds.replace("{seconds}", String(seconds)) : m.slowmodeOff}
        </option>)}
      </select>
    </label>}
    {admin && owner && room.state === "active" && room.publicAddress !== undefined && <>
      <label>{m.groupAddress}<input value={address} maxLength={24} disabled={busy || room.joinVerification === "closed"}
        autoCapitalize="none" spellCheck={false} onChange={event => setAddress(event.currentTarget.value)} /></label>
      <small>{m.addressHelp}</small>
      <Button disabled={busy || room.joinVerification === "closed" || address === room.publicAddress || !wire.validPartnerGroupAddress(address)}
        onClick={() => confirm("public-address", "", address, m.addressHelp)}>{m.publishGroupAddress}</Button>
      {!!room.publicAddress && <Button disabled={busy} onClick={() => confirm("public-address")}>{m.disableGroupAddress}</Button>}
    </>}
    {admin && room.state === "active" && !!room.joinVerification && <>
      <label>{m.joinVerification}<select value={room.joinVerification} disabled={busy}
        onChange={event => { void manage("join-verification", "", event.currentTarget.value); }}>
        <option value="open">{m.joinOpen}</option><option value="approval">{m.joinApproval}</option><option value="closed">{m.joinClosed}</option>
      </select></label>
      {total > 0 && <strong>{m.joinRequests} ({total})</strong>}
      {total > applications.length && <small>{m.reviewJoin}</small>}
      {applications.map(application => <section key={application.id} className="partner-group-form">
        <strong>{application.displayName}</strong>{application.publicAddress && <small>{m.groupAddress} · {application.publicAddress}</small>}{application.inviterName && <small>{m.invitedBy} · {application.inviterName}</small>}
        {application.note && <p>{application.note}</p>}
        <div><Button disabled={busy} onClick={() => { void manage("approve-join", "", application.id); }}>{m.approveJoin}</Button>
          <Button disabled={busy} onClick={() => { void manage("reject-join", "", application.id); }}>{m.rejectJoin}</Button></div>
      </section>)}
    </>}
    {wire.isJoinedPartnerNetworkGroup(room) && localTasks.length > 0 && <details>
      <summary>{m.assistantTasks}</summary>
      {localTasks.map(task => <Button key={task.sessionId} disabled={busy} onClick={() => onTask(task.sessionId)}>
        {task.archived ? m.archived : task.current ? m.currentTask : m.previousTask} · {task.title}
      </Button>)}
    </details>}
    {room.assistantId && <small>{m.assistantHint}</small>}
    {admin && room.state === "active" && ([
      ["assistant", room.assistantRevision ? !!room.assistantId : undefined, m.assistant],
      ["member-broadcast", room.allowMemberMentionAll, m.memberBroadcast],
      ["reply-in-thread", room.chatMode === "topic" ? undefined : room.replyInThread, m.replyInThread],
      ["member-invites", room.allowMemberInvites, m.memberInvites], ["member-partners", room.allowMemberPartners, m.memberPartners]
    ] as const).map(([action, checked, label]) => checked === undefined ? null :
      <label key={action} className="partner-group-check"><input type="checkbox" checked={checked} disabled={busy}
        onChange={event => { void manage(action, "", String(event.currentTarget.checked)); }} />{label}</label>)}
    {owner && self?.state === "joined" && room.state === "active" && wire.supportsNetworkMentionAudiences(room) && <label className="partner-group-check"><input type="checkbox" checked={room.allowMentionAllPartners} disabled={busy}
      onChange={event => { void manage("partner-broadcast", "", String(event.currentTarget.checked)); }} />{m.allowMentionAllPartners}</label>}
    {admin && room.state === "active" && (!room.singleSpeaker || room.supportsTopicReplyRules) && <><label>{m.replyMode}<select value={room.replyMode} disabled={busy} onChange={event => { void manage("reply-mode", "", event.target.value); }}><option value="all">{m.all}</option><option value="mentioned">{m.mentioned}</option></select></label>
      {room.supportsTopicReplyRules && room.chatMode === "topic" && room.replyMode === "all" && <p>{m.topicReplies}</p>}</>}
    {admin && !room.singleSpeaker && <><label>{m.speakingMode}<select value={room.speakingMode} disabled={busy} onChange={event => { void manage("speaking-mode", "", event.target.value); }}><option value="auto">{m.auto}</option><option value="sequential">{m.sequential}</option></select></label></>}
    {admin && !room.singleSpeaker && <label>{wire.partnerGroupMessages(locale).organizer}<select value={room.organizerId} disabled={busy} onChange={event => { void manage("organizer", "", event.target.value); }}><option value="">{wire.partnerGroupMessages(locale).automatic}</option>{room.members.filter(actor => actor.kind === "partner" && actor.state === "joined").map(actor => <option key={actor.id} value={actor.id}>{wire.partnerNetworkActorName(actor, room)}</option>)}</select></label>}
    {self?.state === "joined" && !room.singleSpeaker && <NetworkProjectSetting api={api} target={target} locale={locale} room={room} />}
    <h3>{m.members}</h3><input type="search" aria-label={m.searchMembers} placeholder={m.searchMembers} value={memberQuery} onChange={event => setMemberQuery(event.target.value)} />
    {visibleMembers.length === 0 && <p role="status">{m.noMatchingMembers}</p>}
    {visibleMembers.map(actor => <div className="partner-network-member" key={actor.id}><strong>{wire.partnerNetworkActorName(actor, room)}</strong><small>{actor.role === "owner" ? m.owner : actor.role === "admin" ? m.admin : m.member}</small>
      {wire.canChangePartnerMemberPhoto(room, actor)
        ? <PartnerGroupAvatarSettings key={wire.partnerMemberPhotoKey(room, actor)} m={wire.partnerMemberPhotoMessages(locale, actor.name)}
          busy={busy} avatar={actor.avatarSha256} picture={<MemberPhoto api={api} room={room} id={actor.id} />}
          update={(value, signal) => changeAvatar(value, signal, actor.id)} />
        : <MemberPhoto api={api} room={room} id={actor.id} />}
      {(actor.id === room.selfId || actor.ownerId === room.selfId) && <><label>{m.nickname}<input aria-label={`${m.nickname}: ${actor.name}`} maxLength={128} value={nicknames[actor.id] ?? actor.nickname} onChange={event => setNicknames(previous => ({ ...previous, [actor.id]: event.target.value }))} /></label><Button disabled={busy || (nicknames[actor.id] ?? actor.nickname) === actor.nickname} onClick={() => { void manage("nickname", actor.id, nicknames[actor.id] ?? actor.nickname); }}>{m.save}</Button></>}
      {actor.kind === "partner" && <label>{m.access}<select disabled={busy || actor.ownerId !== room.selfId} value={actor.guestAccess} onChange={event => event.target.value === "tools" ? confirm("set-access", actor.id, "tools", m.accessWarning) : event.target.value === "auto" ? confirm("set-access", actor.id, "auto", m.accessAutoWarning) : event.target.value === "read-only-project" ? confirm("set-access", actor.id, "read-only-project", m.accessReadOnlyProjectWarning) : void manage("set-access", actor.id, event.target.value)}><option value="none">{m.accessNone}</option><option value="chat">{m.accessChat}</option><option value="read-only-project">{m.accessReadOnlyProject}</option>{(room.supportsAutoGuestAccess || actor.guestAccess === "auto") && <option value="auto">{m.accessAuto}</option>}<option value="tools">{m.accessTools}</option></select></label>}
      {wire.localCompanionKey(room, actor) && <NetworkCompanionSettings key={wire.localCompanionKey(room, actor)}
        api={api} room={room} actor={actor} busy={busy} locale={locale} labels={m} />}
      {room.supportsGuestRequests && room.state === "active" && actor.kind === "partner" && actor.state === "joined" && actor.ownerId === room.selfId
        && <NetworkGuestRequestSettings room={room} actor={actor} busy={busy} labels={m}
          save={policy => { void manage("set-guest-requests", actor.id, "", policy); }}
          resume={() => { void manage("resume-idle-guest-replies", actor.id); }} />}
      {room.joinId && room.state === "active" && actor.ownerId === room.selfId && actor.homeAuthorizationRequired &&
        <><p>{m.reviewHomeNotice}</p><Button disabled={busy} onClick={() => {
          if (window.confirm(m.reviewHomePrompt)) void manage("confirm-home-access", actor.id, actor.guestAccess, actor.guestRequests);
        }}>{m.reviewHomeAccess}</Button></>}
      {actor.kind === "partner" && actor.ownerId === room.selfId && <Button disabled={busy} onClick={() => confirm("remove-partner", actor.id)}>{m.removePartner}</Button>}
      {actor.kind === "human" && owner && actor.id !== room.selfId && <><Button disabled={busy} onClick={() => confirm("set-role", actor.id, "owner")}>{m.transfer}</Button><Button disabled={busy} onClick={() => { void manage("set-role", actor.id, actor.role === "admin" ? "member" : "admin"); }}>{actor.role === "admin" ? m.member : m.admin}</Button></>}
      {actor.kind === "human" && admin && actor.id !== room.selfId && actor.role !== "owner" && <Button disabled={busy} onClick={() => confirm("remove-member", actor.id)}>{m.remove}</Button>}
    </div>)}
    {self?.state === "joined" && (admin || room.allowMemberPartners !== false) && room.state === "active" && <label>{m.addPartner}<select value="" disabled={busy} onChange={event => { if (event.target.value) void manage("add-partner", event.target.value); }}><option value="">—</option>{partners.filter(partner => partner.lifecycle === "active" && partner.initializationState === "ready" && !room.members.some(actor => actor.ownerId === room.selfId && actor.partnerId === partner.id && actor.state === "joined")).map(partner => <option key={partner.id} value={partner.id}>{partner.displayName}</option>)}</select></label>}
    {self?.state === "joined" && (admin || room.allowMemberInvites || room.publicAddress) && room.joinVerification !== "closed" && room.state === "active" && room.availability === "available" &&
      <NetworkInvitations key={JSON.stringify([room.selfId, room.publicAddress])} api={api} target={target} room={room} m={m} busy={busy} />}
    {admin && room.state !== "dissolved" && <Button disabled={busy} onClick={() => confirm(room.state === "archived" ? "restore" : "archive")}>{room.state === "archived" ? m.restore : m.archive}</Button>}
    {owner && room.state !== "dissolved" && <Button disabled={busy} onClick={() => confirm("dissolve")}>{m.dissolve}</Button>}
    {self?.state === "joined" && (self.role !== "owner" || room.members.filter(actor => actor.kind === "human" && actor.role === "owner" && actor.state === "joined").length > 1 || room.state === "dissolved") && <Button disabled={busy} onClick={() => confirm("leave")}>{m.leave}</Button>}
    <Button disabled={busy} onClick={() => confirm("remove-list", "", "", m.removeListNote)}>{m.removeList}</Button>
  </div></Modal>;
}

function NetworkCompanionSettings({ api, room, actor, busy, locale, labels }: {
  api: PartnerNetworkApi; room: wire.PartnerNetworkRoom; actor: wire.PartnerNetworkActor; busy: boolean; locale: string; labels: Copy
}) {
  const [open, setOpen] = useState(false), [, update] = useState(0);
  const editor = useMemo(() => new wire.NetworkCompanionEditor(api, room, actor, randomUuid, () => update(n => n + 1)), [api]);
  useEffect(() => { if (open) void editor.load(); return () => editor.close(); }, [editor, open]);
  const c = wire.companionLabels(locale), disabled = busy || editor.busy;
  return <>
    <Button tone="ghost" aria-expanded={open} disabled={busy} onClick={() => setOpen(value => !value)}>{c.open}</Button>
    {open && <div className="partner-group-form">
      <small>{c.hint}</small>
      {editor.busy && <Spinner />}
      {editor.failed && <div role="alert">{c.failed} <Button disabled={disabled} onClick={() => void editor.load()}>{labels.refresh}</Button></div>}
      {editor.draft && <>
        <label>{c.project}<select aria-label={c.project} disabled={disabled} value={editor.selectedProject || "follow"}
          onChange={event => editor.setProject(event.currentTarget.value)}>
          {editor.missingProject && <option disabled value={editor.selectedProject}>{c.missingProject}</option>}
          {editor.projectOptions(c).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <label>{c.model}<select aria-label={c.model} disabled={disabled} value={editor.selectedRoute}
          onChange={event => editor.setRoute(event.currentTarget.value)}>
          {editor.missing && <option disabled value={-2}>{c.missing}</option>}
          {editor.modelOptions(c).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        {!!editor.choice?.efforts.length && <label>{c.effort}<select aria-label={c.effort} disabled={disabled} value={editor.selection?.effortId ?? ""}
          onChange={event => editor.setEffort(event.currentTarget.value)}>
          {editor.choice.efforts.map(value => <option value={value} key={value}>{value}</option>)}
        </select></label>}
        {editor.speeds.length > 1 && <label>{c.speed}<select aria-label={c.speed} disabled={disabled} value={String(editor.speed)}
          onChange={event => editor.setSpeed(event.currentTarget.value === "ultrafast" ? "ultrafast" : event.currentTarget.value === "true")}>
          {editor.speeds.map(speed => <option key={String(speed)} value={String(speed)}>{speed === "ultrafast" ? c.ultra : speed ? c.fast : c.standard}</option>)}
        </select></label>}
        <label>{c.prompt}<textarea aria-label={c.prompt} maxLength={8000} rows={4} disabled={disabled}
          value={editor.draft.systemPrompt} onChange={event => editor.setPrompt(event.currentTarget.value)} /></label>
        <small>{editor.draft.systemPrompt.length} / 8000</small>
        <Button tone="ghost" disabled={disabled} onClick={() => editor.reset()}>{c.reset}</Button>
        <Button disabled={disabled || !editor.dirty || editor.missing || editor.missingProject} onClick={() => void editor.save()}>{c.save}</Button>
        {editor.saved && <small role="status">{c.saved}</small>}
      </>}
    </div>}
  </>;
}

function NetworkGuestRequestSettings({ room, actor, busy, labels, save, resume }: { room: wire.PartnerNetworkRoom; actor: wire.PartnerNetworkActor;
  busy: boolean; labels: Copy; save(policy: Omit<wire.PartnerNetworkGuestRequests, "$typeName">): void; resume(): void }) {
  const { members, trusted, trustedOnly, allowGuestMemory } = wire.partnerNetworkGuestChoices(room, actor);
  const limitEnabled = actor.guestRequests?.idleReplyLimitEnabled === true;
  const cap = actor.guestRequests?.idleReplyLimit ?? wire.DEFAULT_IDLE_GUEST_REPLY_LIMIT;
  const [capDraft, setCapDraft] = useState<{ value: string; original: number }>();
  const capText = capDraft?.original === cap ? capDraft.value : String(cap);
  const nextCap = wire.parseIdleGuestReplyLimit(capText);
  const setPolicy = (patch: Partial<Omit<wire.PartnerNetworkGuestRequests, "$typeName">>) => save({ trustedOnly, trustedMemberIds: trusted, ...patch });
  return <div>
    <label className="partner-group-check"><input type="checkbox" checked={trustedOnly} disabled={busy}
      onChange={event => setPolicy({ trustedOnly: event.currentTarget.checked })} />{labels.trustedGuestRequests}</label>
    {trustedOnly && members.map(member => <label className="partner-group-check" key={member.id}>
      <input type="checkbox" checked={trusted.includes(member.id)} disabled={busy} onChange={event => setPolicy({ trustedMemberIds:
        event.currentTarget.checked ? [...trusted, member.id] : trusted.filter(id => id !== member.id) })} />{wire.partnerNetworkActorName(member, room)}
    </label>)}
    {room.supportsGuestMemory && actor.guestAccess !== "none" && <label className="partner-group-check">
      <input type="checkbox" checked={allowGuestMemory} disabled={busy} onChange={event => setPolicy({ allowGuestMemory: event.currentTarget.checked })} />{labels.guestMemory}
    </label>}
    {room.supportsIdleGuestReplyLimit && <>
      <label className="partner-group-check"><input type="checkbox" checked={limitEnabled} disabled={busy}
        onChange={event => { setCapDraft(undefined); setPolicy({ idleReplyLimitEnabled: event.currentTarget.checked }); }} />{labels.limitIdleGuestReplies}</label>
      {limitEnabled && <><label>{labels.idleGuestReplyLimit}<input type="number" min="1" max="50" step="1" value={capText} disabled={busy}
        onChange={event => setCapDraft({ value: event.currentTarget.value, original: cap })} /></label>
        <Button disabled={busy || nextCap === undefined || nextCap === cap} onClick={() => { if (nextCap !== undefined) setPolicy({ idleReplyLimit: nextCap }); }}>{labels.saveIdleGuestReplyLimit}</Button></>}
      {actor.idleGuestRepliesPaused && <><p role="status">{labels.idleGuestRepliesPaused}</p><Button disabled={busy} onClick={resume}>{labels.resumeIdleGuestReplies}</Button></>}
    </>}
  </div>;
}
