import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { Code, ConnectError } from "@connectrpc/connect";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { randomUUID } from "expo-crypto";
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
  const [preview, setPreview] = useState<contract.PreviewPartnerNetworkResponse>();
  const [retry, setRetry] = useState<string>(), [error, setError] = useState<string>();
  const [busy, setBusy] = useState<"reading" | "joining">(), [expired, setExpired] = useState(false);
  const flight = useRef<AbortController | undefined>(undefined);
  const journal = useMemo(() => new contract.PartnerNetworkEntryJournal(storage, digest(api.ownerKey.replace(/:\d+$/u, "")),
    { digest, newId: randomUUID }), [api.ownerKey, storage]);
  const invitation = link.trim(), displayName = name.trim();
  const body = JSON.stringify(["join", "", displayName, [], invitation]);
  const room = preview?.room, member = !!room?.joinId;
  const until = member || retry ? 0 : Number(preview?.link?.expiresAtMs ?? 0n);
  const disabled = !!busy || !invitation || expired || (!!room || !!retry) && !member && !displayName;
  // A native press can arrive after editing, even if the user restored the same text.
  const action = useMemo(() => Symbol(), [journal, link, name, preview, retry, busy, expired]);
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
    setBusy(undefined); setPreview(undefined); setRetry(undefined); setError(undefined); setExpired(false); setLink(value);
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
          || result.link.state !== "active" || group.joinId && (!group.selfId || group.availability !== "available")) {
          setError(m.inviteInvalid); return;
        }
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
      const response = await api.joinPartnerNetwork({ invitation, displayName, operationId }, { signal });
      if (signal.aborted) return;
      const group = response.room;
      if (!group?.joinId || !group.selfId || !group.id || !group.hostServerId
        || room && (room.hostServerId !== group.hostServerId || room.id !== group.id)) {
        setRetry(operationId); return;
      }
      await journal.confirm(body, operationId);
      if (signal.aborted) return;
      if (!contract.isJoinedPartnerNetworkGroup(group)) {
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
  const label = retry ? m.retryJoin : member ? m.openGroup : room ? m.accept : m.preview;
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
          {room && <Text style={{ color: colors.ink }}>{[room.name, ...room.members.map(actor => actor.name)].join(" · ")}</Text>}
          {member ? <Text style={{ color: colors.muted }}>{m.alreadyJoined}</Text> : <>
            <Text style={{ color: colors.ink }}>{m.yourName}</Text>
            <TextInput accessibilityLabel={m.yourName} style={inputStyle} value={name} onChangeText={setName}
              maxLength={128} autoComplete="off" editable={!busy && !retry} />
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

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, minHeight: 54 },
  title: { flex: 1, fontWeight: "600", fontSize: 16 },
  form: { padding: 16, gap: 12 },
  field: { minHeight: 52, padding: 12, borderWidth: 1, borderRadius: mobileRadius.control },
  action: { minHeight: 44, padding: 12, justifyContent: "center", alignItems: "center" },
  submit: { borderWidth: 1, borderRadius: mobileRadius.control }
});
