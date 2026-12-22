import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { Code, ConnectError } from "@connectrpc/connect";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { randomUUID } from "expo-crypto";
import * as Clipboard from "expo-clipboard";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { MobileKeyboardAvoidingView, useMobileKeyboardState } from "./MobileKeyboardAvoidingView";
import type { MobilePartnerNetworkApi } from "./mobile-partner-network";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileRadius } from "./mobile-surface-style";

type Copy = ReturnType<typeof contract.partnerNetworkMessages>;
interface InviteProps {
  api: MobilePartnerNetworkApi;
  storage: contract.PartnerNetworkOutboxStorage;
  colors: MobilePartnersColors;
  locale: string;
  close(): void;
  open(room: contract.PartnerNetworkRoom): void;
}

function digest(value: string) { return bytesToHex(sha256(new TextEncoder().encode(value))); }

function errorText(reason: unknown, m: Copy) {
  if (reason instanceof ConnectError) {
    if ([Code.FailedPrecondition, Code.NotFound, Code.InvalidArgument, Code.PermissionDenied].includes(reason.code)) return m.inviteInvalid;
    if (reason.code === Code.Unauthenticated) return m.denied;
  }
  return m.unavailable;
}

export function MobilePartnerNetworkInvite({ api, storage, colors, locale, close, open }: InviteProps) {
  const m = contract.partnerNetworkMessages(locale), keyboard = useMobileKeyboardState(), { bottom } = useSafeAreaInsets();
  const [link, setLink] = useState(""), [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<contract.PreviewPartnerNetworkResponse>();
  const [retry, setRetry] = useState<string>(), [error, setError] = useState<string>();
  const [busy, setBusy] = useState<"reading" | "joining">(), [expired, setExpired] = useState(false);
  const flight = useRef<AbortController | undefined>(undefined);
  const journal = useMemo(() => new contract.PartnerNetworkEntryJournal(storage, digest(api.ownerKey.replace(/:\d+$/u, "")),
    { digest, newId: randomUUID }), [api.ownerKey, storage]);
  const invitation = link.trim(), displayName = name.trim();
  const body = JSON.stringify(["join", "", displayName, [], invitation]);
  const room = preview?.room, member = !!room?.joinId;
  const approval = room?.joinVerification === "approval" && !member;
  const until = member || retry ? 0 : Number(preview?.link?.expiresAtMs ?? 0n);
  const disabled = !!busy || !invitation || expired || (!!room || !!retry) && !member && !displayName;
  // A native press can arrive after editing, even if the user restored the same text.
  const action = useMemo(() => Symbol(), [journal, link, name, note, preview, retry, busy, expired]);
  const activeAction = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    activeAction.current = action;
    return () => { activeAction.current = undefined; };
  }, [action]);
  useLayoutEffect(() => () => flight.current?.abort(), [api.ownerKey]);
  useEffect(() => {
    setExpired(false);
    if (!until) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const remaining = until - Date.now();
      if (remaining <= 0) setExpired(true);
      else timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
    };
    check();
    return () => clearTimeout(timer);
  }, [until]);
  const edit = (value: string) => {
    if (busy === "joining") return;
    flight.current?.abort(); flight.current = undefined;
    setBusy(undefined); setPreview(undefined); setRetry(undefined); setError(undefined); setExpired(false); setLink(value); setNote("");
  };
  const act = async () => {
    if (activeAction.current !== action || flight.current || disabled) return;
    if (member && room) { open(room); return; }
    if (until && until <= Date.now()) { setExpired(true); return; }
    const next = new AbortController(), { signal } = next;
    flight.current = next;
    setError(undefined); setBusy(room || retry ? "joining" : "reading");
    let operationId: string | undefined;
    try {
      if (!room && !retry) {
        const pending = await journal.read(body);
        if (signal.aborted) return;
        if (pending) { setRetry(pending); return; }
        const result = await api.previewPartnerNetwork({ invitation }, { signal });
        if (signal.aborted) return;
        const group = result.room;
        if (!group?.id || !group.hostServerId || group.state !== "active" || result.link?.roomId !== group.id
          || result.link.state !== "active" || group.joinId && !contract.partnerNetworkApplication(group) && (!group.selfId || group.availability !== "available")) {
          setError(m.inviteInvalid); return;
        }
        if (contract.partnerNetworkApplication(group)) { open(group); return; }
        if (!group.joinId && group.joinVerification === "closed") { setError(m.joinClosed); return; }
        setPreview(result);
        return;
      }
      if (!displayName) return;
      if (retry && await journal.read(body) !== retry) {
        if (!signal.aborted) { setRetry(undefined); setPreview(undefined); setError(m.unavailable); }
        return;
      }
      operationId = retry ?? await journal.prepare(body);
      if (signal.aborted) return;
      const response = await api.joinPartnerNetwork({ invitation, displayName, operationId,
        ...(approval ? { requestApproval: true, note: note.trim() } : {}) }, { signal });
      if (signal.aborted) return;
      const group = response.room;
      if (!group?.joinId || !group.selfId || !group.id || !group.hostServerId
        || room && (room.hostServerId !== group.hostServerId || room.id !== group.id)) {
        setRetry(operationId); return;
      }
      await journal.confirm(body, operationId);
      if (signal.aborted) return;
      if (!contract.partnerNetworkApplication(group) && !contract.isJoinedPartnerNetworkGroup(group)) {
        setRetry(undefined); setPreview(undefined); setError(m.denied); return;
      }
      open(group);
    } catch (reason) {
      if (signal.aborted) return;
      if (operationId && !contract.partnerMutationWasRejected(reason)) { setRetry(operationId); return; }
      if (operationId) {
        try { await journal.confirm(body, operationId); }
        catch { if (!signal.aborted) setRetry(operationId); return; }
        if (signal.aborted) return;
        setRetry(undefined); setPreview(undefined);
      }
      setError(errorText(reason, m));
    } finally {
      if (flight.current === next && !signal.aborted) { flight.current = undefined; setBusy(undefined); }
    }
  };
  const inputStyle = [styles.field, { borderColor: colors.border, color: colors.ink }];
  const label = retry ? m.retryJoin : member ? m.openGroup : approval ? m.requestJoin : room ? m.accept : m.preview;
  return <Modal visible animationType="slide" onRequestClose={close}>
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}>
      <MobileKeyboardAvoidingView style={styles.screen} keyboard={keyboard} consumedBottomInset={bottom} behavior="padding">
        <View style={styles.header}>
          <Text style={[styles.title, { color: colors.ink }]} accessibilityRole="header">{m.join}</Text>
          <Pressable accessibilityRole="button" onPress={close} style={styles.action}><Text style={{ color: colors.ink }}>{m.close}</Text></Pressable>
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.form}>
          <Text style={{ color: colors.ink }}>{m.invitation}</Text>
          <TextInput autoFocus accessibilityLabel={m.invitation} autoCorrect={false} autoCapitalize="none" style={inputStyle}
            autoComplete="off" editable={busy !== "joining"} value={link} onChangeText={edit} />
          {room && <Text style={{ color: colors.ink }}>{[room.name, ...(preview?.link?.publicAddress ? [m.groupAddress, preview.link.publicAddress] : room.members.map(actor => actor.name))].join(" · ")}</Text>}
          {member ? <Text style={{ color: colors.muted }}>{m.alreadyJoined}</Text> : <>
            <Text style={{ color: colors.ink }}>{m.yourName}</Text>
            <TextInput accessibilityLabel={m.yourName} style={inputStyle} value={name} onChangeText={setName}
              maxLength={128} autoComplete="off" editable={!busy && !retry} />
            {approval && <>
              <Text style={{ color: colors.ink }}>{m.joinNote}</Text>
              <TextInput accessibilityLabel={m.joinNote} style={inputStyle} value={note} onChangeText={setNote}
                maxLength={200} multiline autoComplete="off" editable={!busy && !retry} />
            </>}
          </>}
          {!!until && !expired && <Text style={{ color: colors.muted }}>{m.inviteUntil.replace("{date}", new Date(until).toLocaleString(locale))}</Text>}
          {(expired || error || retry) && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{expired ? m.inviteExpired : error ?? m.joining}</Text>}
          <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled}
            onPress={() => void act()} style={[styles.action, styles.submit, { borderColor: colors.border, opacity: disabled ? 0.45 : 1 }]}>
            {busy ? <ActivityIndicator color={colors.accent} /> : <Text style={{ color: colors.ink }}>{label}</Text>}
          </Pressable>
        </ScrollView>
      </MobileKeyboardAvoidingView>
    </SafeAreaView>
  </Modal>;
}

/** Keep the private link and any uncertain operations within this visit to the original group's settings. */
export function MobilePartnerNetworkInviteSettings({ api, colors, locale, room, busy, refresh }: Pick<InviteProps, "api" | "colors" | "locale"> & {
  room: contract.PartnerNetworkRoom; busy: boolean; refresh(): void;
}) {
  const m = contract.partnerNetworkMessages(locale);
  const [issued, setIssued] = useState<contract.InvitePartnerNetworkResponse>();
  const [pending, setPending] = useState(false), [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string>(), [error, setError] = useState<string>();
  const issuing = useRef<contract.InvitePartnerNetworkRequest | undefined>(undefined);
  const revoking = useRef<contract.ManagePartnerNetworkRequest | undefined>(undefined);
  const flight = useRef<AbortController | undefined>(undefined);
  const link = issued?.link, disabled = busy || pending;
  const action = useMemo(() => Symbol(), [issued, confirming, disabled, room.revision]);
  const current = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    current.current = action;
    return () => { current.current = undefined; };
  }, [action]);
  useLayoutEffect(() => () => flight.current?.abort(), []);
  const retire = (message?: string) => {
    revoking.current = undefined;
    setIssued(undefined); setConfirming(false); setError(undefined); setNotice(message);
  };
  useEffect(() => {
    if (!link?.expiresAtMs) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const remaining = link.expiresAtMs - BigInt(Date.now());
      if (remaining <= 0n) retire(m.issuedExpired);
      else timer = setTimeout(check, Math.min(Number(remaining), 2_147_483_647));
    };
    check();
    return () => clearTimeout(timer);
  }, [link, m.issuedExpired]);
  const act = async (choice: "invite" | "copy" | "close" | "revoke" | "cancel" | "confirm") => {
    if (disabled || flight.current || current.current !== action) return;
    if (link?.expiresAtMs && link.expiresAtMs <= BigInt(Date.now())) { retire(m.issuedExpired); return; }
    if (choice === "close") { retire(); return; }
    setNotice(undefined); setError(undefined);
    if (choice === "revoke" || choice === "cancel") { setConfirming(choice === "revoke"); return; }
    const controller = new AbortController(), { signal } = controller;
    flight.current = controller;
    setPending(true);
    const target = { roomId: room.id, joinId: room.joinId, expectedRevision: room.revision };
    try {
      if (choice === "invite") {
        const request = issuing.current ??= create(contract.InvitePartnerNetworkRequestSchema,
          { ...target, operationId: randomUUID(), ...(room.publicAddress ? { publicAddress: room.publicAddress, reusable: true, lifetimeMs: 0n }
            : { reusable: false, lifetimeMs: 86_400_000n }) });
        const result = await api.invitePartnerNetwork(request, { signal });
        if (signal.aborted) return;
        if (!result.link || !contract.matchesPartnerNetworkInvitation(request, result)) { setError(m.inviteInvalid); return; }
        issuing.current = undefined;
        if (result.link.expiresAtMs && result.link.expiresAtMs <= BigInt(Date.now())) { retire(m.issuedExpired); return; }
        setIssued(result);
      } else if (choice === "copy" && issued && link) {
        const copied = await Clipboard.setStringAsync(issued.invitation);
        if (signal.aborted || link.expiresAtMs && link.expiresAtMs <= BigInt(Date.now())) return;
        if (copied) setNotice(m.inviteCopied);
        else setError(m.inviteCopyFailed);
      } else if (choice === "confirm" && confirming && link) {
        const request = revoking.current ??= create(contract.ManagePartnerNetworkRequestSchema,
          { ...target, operationId: randomUUID(), action: "revoke-link", value: link.id });
        const response = await api.managePartnerNetwork(request, { signal });
        if (signal.aborted) return;
        if (!contract.confirmsPartnerNetworkRevocation(request, room, response.room)) { setError(m.unavailable); return; }
        retire(m.linkRevoked);
        refresh();
      }
    } catch (reason) {
      if (signal.aborted) return;
      if (choice === "copy") { setError(m.inviteCopyFailed); return; }
      if (contract.partnerMutationWasRejected(reason)) {
        issuing.current = undefined; revoking.current = undefined;
        if (reason instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(reason.code)) retire();
        refresh();
      }
      setError(errorText(reason, m));
    } finally {
      if (!signal.aborted) { flight.current = undefined; setPending(false); setConfirming(false); }
    }
  };
  const button = (label: string, choice: Parameters<typeof act>[0]) =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled}
      style={[styles.action, styles.submit, { borderColor: colors.border, opacity: disabled ? 0.45 : 1 }]} onPress={() => void act(choice)}>
      <Text style={{ color: colors.ink }}>{label}</Text>
    </Pressable>;
  return <View style={styles.invitation}>
    {!!room.publicAddress && <Text style={{ color: colors.ink }}>{m.groupAddress} · {room.publicAddress}</Text>}
    {issued && link ? <>
      <Text style={{ color: colors.ink }}>{link.publicAddress ? m.permanent : m.singleUseInvite.replace("{date}", new Date(Number(link.expiresAtMs)).toLocaleString(locale))}</Text>
      <Text style={{ color: colors.muted }} numberOfLines={2} ellipsizeMode="middle">{issued.invitation}</Text>
      {confirming ? <>
        <Text style={{ color: colors.ink }}>{m.revokeInvitePrompt}</Text>
        {button(m.cancel, "cancel")}{button(m.confirm, "confirm")}
      </> : <>{button(m.copy, "copy")}{!link.publicAddress && button(m.revoke, "revoke")}{button(m.close, "close")}</>}
    </> : button(m.invite, "invite")}
    {pending && <ActivityIndicator color={colors.accent} />}
    {notice && <Text accessibilityLiveRegion="polite" style={{ color: colors.ink }}>{notice}</Text>}
    {error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{error}</Text>}
  </View>;
}

const styles = StyleSheet.create({
  invitation: { gap: 8 },
  screen: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, minHeight: 54 },
  title: { flex: 1, fontWeight: "600", fontSize: 16 },
  form: { padding: 16, gap: 12 },
  field: { minHeight: 52, padding: 12, borderWidth: 1, borderRadius: mobileRadius.control },
  action: { minHeight: 44, padding: 12, justifyContent: "center", alignItems: "center" },
  submit: { borderWidth: 1, borderRadius: mobileRadius.control }
});
