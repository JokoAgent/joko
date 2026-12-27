import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from "react-native";
import { randomUUID } from "expo-crypto";
import * as Clipboard from "expo-clipboard";
import type { MobileSettingsClient, MobileSettingsColors } from "./MobileSettingsScreen";
import type { SavedMobileConnection } from "./mobile-client";
import { checkShareAction, grantsAccess, sameProvider, sameProviderInstance, type MobileShareAction,
  type MobilePrivateInvitation, type MobileShareReceipt } from "./mobile-provider-sharing";
import { mobileRadius, mobileAccentInk, mobileReadingSurface } from "./mobile-surface-style";
import { readMobileWithDeadline } from "./mobile-read-deadline";

interface Props {
  profiles: readonly SavedMobileConnection[];
  client: MobileSettingsClient;
  colors: MobileSettingsColors;
  zh: boolean;
  onBack: () => void;
}
type Selection = { profileId: string; account?: { backendId: string; providerId: string } };
type Pending = { action: MobileShareAction; id: string; label: string; retry: boolean };
const keyOf = (row: { providerId: string; backendId: string }) => JSON.stringify([row.backendId, row.providerId]);

function invitationCountdown(ms: number, zh: boolean): string {
  if (ms >= 3_600_000) {
    const minutes = Math.ceil(ms / 60_000), h = Math.floor(minutes / 60), m = minutes % 60;
    return zh ? h + " 小时" + (m ? " " + m + " 分钟" : "") + "后失效"
      : h + (h === 1 ? " hour" : " hours") + (m ? " " + m + " min" : "") + " left";
  }
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return zh ? seconds + " 秒后失效" : seconds + (seconds === 1 ? " second left" : " seconds left");
  const time = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  return time + (zh ? " 后失效" : " left");
}

function Action({ label, press, colors, disabled = false, primary = false, description }: {
  label: string; press: () => void; colors: MobileSettingsColors; disabled?: boolean; primary?: boolean; description?: string;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
    onPress={press} disabled={disabled} style={[styles.control, {
      backgroundColor: primary && !disabled ? colors.accent : colors.surface, borderColor: colors.border
    }]}>
    <Text style={{ color: disabled ? colors.muted : primary ? mobileAccentInk : colors.ink, fontWeight: "600" }}>{label}</Text>
    {description && <Text style={{ color: colors.muted }}>{description}</Text>}
  </Pressable>;
}

// A slow paired computer should occupy just one slot. Hand the slot to the
// next waiting computer as soon as any request settles.
function createDirectoryReader() {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (read: () => Promise<void>) => {
    if (active < 4) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { await read(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export function MobileProviderSharingSettings({ profiles, client, colors, zh, onBack }: Props) {
  const [selection, select] = useState<Selection>();
  const [readDirectory] = useState(createDirectoryReader);
  const back = () => { if (selection) select(undefined); else onBack(); };
  useEffect(() => {
    const listener = BackHandler.addEventListener("hardwareBackPress", () => { back(); return true; });
    return () => listener.remove();
  }, [selection, onBack]);
  return <ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets
    contentContainerStyle={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}>
    <Action label={zh ? "返回" : "Back"} colors={colors} press={back} />
    <Text accessibilityRole="header" style={[styles.title, mobileReadingSurface(colors), { color: colors.ink }]}>{zh ? "账号共享" : "Account sharing"}</Text>
    {!profiles.length && <Text style={[mobileReadingSurface(colors), { color: colors.muted }]}>{zh ? "暂无可用的配对电脑。" : "No paired computers available."}</Text>}
    {profiles.filter(profile => !selection || selection.profileId === profile.profileId).map(profile =>
      <Computer key={profile.profileId} {...{ profile, client, colors, zh, selection, select, readDirectory }} />)}
  </ScrollView>;
}

function Computer({ profile, client, colors, zh, selection, select, readDirectory }: Pick<Props, "client" | "colors" | "zh"> & {
  profile: SavedMobileConnection; selection: Selection | undefined; select: (next: Selection) => void;
  readDirectory: ReturnType<typeof createDirectoryReader>;
}) {
  const [value, setValue] = useState<MobileShareReceipt>();
  const [loading, setLoading] = useState(true);
  const scope = useRef<AbortController | null>(null);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const refresh = useCallback(async () => {
    const controller = scope.current;
    if (!controller || controller.signal.aborted || writing.current || reading.current) return;
    if (!client.readProviderShares) { setLoading(false); return; }
    const request = new AbortController();
    reading.current = request;
    const signal = AbortSignal.any([controller.signal, request.signal]);
    await readDirectory(async () => {
      if (signal.aborted) return;
      try {
        // Start the saved-computer budget only after acquiring a slot. A stalled
        // credential store or transport must not strand the other computers.
        const row = await readMobileWithDeadline(signal, 20_000,
          bounded => client.readProviderShares!(profile.profileId, bounded));
        if (!signal.aborted) setValue(row.isCurrent() ? row : undefined);
      } catch { if (!signal.aborted) setValue(undefined); }
      finally {
        if (reading.current === request) reading.current = null;
        if (!signal.aborted) setLoading(false);
      }
    });
  }, [client, profile.profileId, readDirectory]);
  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 10_000);
    return () => { controller.abort(); reading.current = null; clearInterval(timer); };
  }, [refresh]);
  const receipt = value?.isCurrent() ? value : undefined;
  const title = profile.displayName + " · " + profile.origin;
  const account = selection?.account;
  const enter = (row: { providerId: string; backendId: string }) =>
    select({ profileId: profile.profileId, account: { backendId: row.backendId, providerId: row.providerId } });
  return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
    <Text accessibilityRole="header" style={[styles.heading, { color: colors.ink }]}>{title}</Text>
    <Text style={{ color: colors.muted }}>{profile.serverId}</Text>
    <Action label={zh ? "刷新" : "Refresh"} colors={colors} disabled={loading} press={() => void refresh()} />
    {!receipt ? <Text style={{ color: colors.muted }}>{loading ? (zh ? "正在读取…" : "Loading…") :
      (zh ? "无法读取，请检查原连接并刷新。" : "Check the original connection and refresh.")}</Text>
    : !selection ? <>
      {receipt.shares.map(share => <Action key={share.shareId} colors={colors} label={share.providerName}
        description={zh ? share.requests.length + " 项待审批 · " + share.members.length + " 位成员" :
          share.requests.length + " pending · " + share.members.length + (share.members.length === 1 ? " member" : " members")} press={() => enter(share)} />)}
      <Action label={zh ? "选择要共享的账号" : "Choose an account to share"} colors={colors}
        press={() => select({ profileId: profile.profileId })} />
    </> : !account ? <>
      {receipt.providers.length === 0 && <Text style={{ color: colors.muted }}>{zh ? "请在这台电脑上为已连接的账号开启远程调用。" :
        "Enable remote use of a connected account on this computer."}</Text>}
      {receipt.providers.map(provider => <Action key={keyOf(provider)} colors={colors} label={provider.name}
        description={provider.backendId + " · " + provider.providerId} press={() => enter(provider)} />)}
    </> : <Account key={JSON.stringify([receipt.ownerKey, keyOf(account)])} {...{ receipt, account, zh, colors }} onChanged={setValue}
      run={async work => {
        const owner = scope.current;
        if (!owner || writing.current || owner.signal.aborted || !receipt.isCurrent()) return;
        writing.current = true;
        // Only retire an unfinished refresh. The displayed receipt still
        // belongs to the page and must be revalidated for this exact write.
        reading.current?.abort();
        reading.current = null;
        try { await work(owner.signal); }
        finally { writing.current = false; if (!owner.signal.aborted) await refresh(); }
      }} />}
  </View>;
}

function Account({ receipt, account, zh, colors, run, onChanged }: Pick<Props, "zh" | "colors"> & {
  receipt: MobileShareReceipt; account: NonNullable<Selection["account"]>;
  onChanged(updated: MobileShareReceipt): void;
  run: (work: (signal: AbortSignal) => Promise<void>) => Promise<void>;
}) {
  const provider = receipt.providers.find(row => sameProvider(row, account));
  const share = receipt.shares.find(row => sameProvider(row, account));
  const [name, setName] = useState(share?.owner?.name ?? "");
  const [checked, setChecked] = useState("");
  const [confirm, setConfirm] = useState<Pending>();
  const [invitation, setInvitation] = useState<MobilePrivateInvitation>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [tick, refreshClock] = useState(0);
  const now = Date.now();
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const owner = new AbortController();
    lifetime.current = owner;
    return () => owner.abort();
  }, []);
  const available = !!invitation && invitation.expiresAt > now && share?.shareId === invitation.shareId
    && share.invitations.some(row => row.linkId === invitation.linkId && Number(row.expiresAtMs) === invitation.expiresAt)
    && !!provider && sameProviderInstance(provider, invitation.provider);
  useLayoutEffect(() => {
    setChecked("");
    setConfirm(intent => intent && grantsAccess(intent.action) ? undefined : intent);
  }, [provider?.nodeId, provider?.generation, provider?.name]);
  // Keep the countdown independent. A confirmation, retry, or private link
  // belongs to the account controls that were visible when it was pressed.
  const controls = useMemo(() => Symbol(), [receipt, confirm, busy, invitation, available, checked, name]);
  const activeControls = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    activeControls.current = controls;
    return () => { activeControls.current = undefined; };
  }, [controls]);
  const locked = busy || !!confirm;
  const canChoose = () => activeControls.current === controls && !locked;
  // Only the private link created here needs a ticking countdown. Keep the
  // other rows stable for accessibility, but retire every action at expiry.
  let nextChange = Infinity;
  if (available) {
    const remaining = invitation.expiresAt - now;
    const step = remaining > 3_600_000 ? 60_000 : 1_000;
    nextChange = now + (remaining % step || step);
  }
  for (const row of [...(share?.invitations ?? []), ...(share?.requests ?? [])]) {
    const expires = Number(row.expiresAtMs);
    if (expires > now) nextChange = Math.min(nextChange, expires);
  }
  useEffect(() => {
    if (!Number.isFinite(nextChange)) return;
    const timer = setTimeout(() => refreshClock(value => value + 1), Math.min(2_147_483_647, Math.max(0, nextChange - Date.now())));
    return () => clearTimeout(timer);
  }, [nextChange, tick]);
  useEffect(() => { if (!available) setInvitation(undefined); }, [available]);
  const valid = (intent: Pending) => {
    try { checkShareAction(receipt, intent.action, Date.now()); return true; } catch { return false; }
  };
  const execute = (intent: Pending) => void run(async active => {
    const signal = AbortSignal.any([active, lifetime.current!.signal]);
    if (!valid(intent) || signal.aborted) return;
    setConfirm(undefined);
    setBusy(true); setNotice("");
    try {
      const { updated, invitation } = await receipt.execute(intent.id, intent.action, signal);
      if (!signal.aborted && receipt.isCurrent()) {
        if (updated.ownerKey !== receipt.ownerKey || !updated.isCurrent()) throw new Error();
        onChanged(updated);
        if (invitation) setInvitation(invitation);
        setChecked("");
        setNotice(zh ? "操作已确认。" : "Change confirmed.");
      }
    } catch {
      if (!signal.aborted) {
        // Keep the operation ID, but only a new press may retry this write.
        setConfirm({ ...intent, retry: true });
        setNotice(zh ? "未能确认结果，请核对这台电脑的最新状态。" : "Result unconfirmed. Check the latest state on this computer.");
      }
    } finally { if (!signal.aborted) setBusy(false); }
  });
  const send = (copy: boolean) => void run(async active => {
    const signal = AbortSignal.any([active, lifetime.current!.signal]);
    if (!invitation || !available || invitation.expiresAt <= Date.now() || signal.aborted) return;
    setBusy(true); setNotice("");
    try {
      await receipt.verifyInvitation(invitation, signal);
      if (signal.aborted || !receipt.isCurrent() || invitation.expiresAt <= Date.now()) return;
      if (copy) {
        if (await Clipboard.setStringAsync(invitation.link) === false) throw new Error();
        if (!signal.aborted) setNotice(zh ? "邀请链接已复制。" : "Invitation copied.");
      } else await Share.share({ message: invitation.link });
    } catch {
      if (!signal.aborted) setNotice(zh ? "无法分享，请检查邀请与原连接。" : "Check the invitation and original connection.");
    } finally { if (!signal.aborted) setBusy(false); }
  });
  const ask = (label: string, action: MobileShareAction, disabled = false) =>
    <Action label={label} colors={colors} disabled={disabled || locked} press={() => {
      if (disabled || !canChoose()) return;
      activeControls.current = undefined;
      setNotice("");
      setConfirm({ action, label, id: randomUUID(), retry: false });
    }} />;
  const ink = { color: colors.ink }, muted = { color: colors.muted };
  return <View style={styles.section}>
    <Text accessibilityRole="header" style={[styles.heading, ink]}>{share?.providerName ?? provider?.name ?? account.providerId}</Text>
    <Text style={muted}>{account.backendId} · {account.providerId}</Text>
    {notice && <Text accessibilityLiveRegion="polite" style={ink}>{notice}</Text>}
    {confirm && <View style={[styles.card, { borderColor: colors.border }]}>
      <Text style={ink}>{confirm.label}</Text>
      {valid(confirm) ? <Action colors={colors} primary disabled={busy}
        label={confirm.retry ? (zh ? "重试原操作" : "Retry original change") : (zh ? "确认" : "Confirm")}
        press={() => { if (!busy && activeControls.current === controls) execute(confirm); }} /> :
        <Text style={muted}>{zh ? "原记录已变更。" : "The original record has changed."}</Text>}
      <Action colors={colors} disabled={busy} label={zh ? "关闭" : "Dismiss"} press={() => {
        if (busy || activeControls.current !== controls) return;
        activeControls.current = undefined;
        setConfirm(undefined); setNotice("");
      }} />
    </View>}
    {!provider ? <Text style={muted}>{zh ? "此账号当前无法接受新成员。" : "This account cannot accept new members right now."}</Text> :
      <View style={styles.section}>
        <Text style={muted}>{zh ? "仅向信任的人发送一次性邀请。对方申请后仍需你核对配对码。" :
          "Send the single-use invitation privately. Check the pairing code before approving access."}</Text>
        <TextInput value={name} onChangeText={setName} maxLength={200} editable={!locked}
          accessibilityLabel={zh ? "你的显示名称" : "Your display name"} placeholder={zh ? "你的显示名称" : "Your display name"}
          placeholderTextColor={colors.muted} style={[styles.control, ink, { borderColor: colors.border }]} />
        {ask(zh ? "创建邀请" : "Create invitation", { kind: "issue", provider, name: name.trim() }, !name.trim())}
      </View>}
    {share?.invitations.filter(row => Number(row.expiresAtMs) > now).map(row => {
      const id = row.linkId.slice(0, 8);
      const current = available && invitation.linkId === row.linkId;
      const expiry = current
        ? invitationCountdown(Number(row.expiresAtMs) - now, zh)
        : (zh ? "失效时间 " : "Expires ") + new Date(Number(row.expiresAtMs)).toLocaleString(zh ? "zh-CN" : "en-US");
      return <View key={row.linkId} style={styles.section}>
        <Text style={ink}>{id} · {expiry}</Text>
        {current && <>
          <Action colors={colors} label={zh ? "复制邀请链接" : "Copy invitation link"} disabled={locked} press={() => { if (canChoose()) send(true); }} />
          <Action colors={colors} label={zh ? "分享邀请" : "Share invitation"} disabled={locked} press={() => { if (canChoose()) send(false); }} />
        </>}
        {ask((zh ? "撤回邀请 " : "Revoke invitation ") + id, { kind: "revoke", shareId: share.shareId, linkId: row.linkId })}
      </View>;
    })}
    {share?.requests.filter(row => Number(row.expiresAtMs) > now).map(row => {
      const key = JSON.stringify([share.shareId, row.requestId, row.pairingCode]);
      const person = row.person?.name ?? row.requestId;
      const action = { kind: "request" as const, shareId: share.shareId, requestId: row.requestId, pairingCode: row.pairingCode };
      return <View key={row.requestId} style={styles.section}>
        <Text style={ink}>{person} · {zh ? "配对码 " : "Pairing code "}{row.pairingCode}</Text>
        <Action colors={colors} label={(zh ? "已核对配对码 " : "I compared the code ") + row.pairingCode}
          disabled={locked || checked === key} press={() => { if (canChoose()) setChecked(key); }} />
        {ask((zh ? "批准 " : "Approve ") + person, { ...action, approve: true }, checked !== key || !provider)}
        {ask((zh ? "拒绝 " : "Reject ") + person, { ...action, approve: false })}
      </View>;
    })}
    {share?.members.map(row => {
      const originalName = row.person?.name ?? row.memberId;
      const person = share.memberNotes.find(note => note.memberId === row.memberId)?.text || originalName;
      const action = { kind: "member" as const, shareId: share.shareId, memberId: row.memberId, generation: row.generation };
      const paused = row.status === "paused";
      return <View key={row.memberId} style={styles.section}>
        <Text style={ink}>{person}{person !== originalName ? " · " + originalName : ""} · {row.homeServerId}</Text>
        {ask((paused ? (zh ? "恢复 " : "Resume ") : (zh ? "暂停 " : "Pause ")) + person, { ...action, action: paused ? "resume" : "pause" }, paused && !provider)}
        {ask((zh ? "移除 " : "Remove ") + person, { ...action, action: "remove" })}
      </View>;
    })}
    {share?.reshares.map(row => {
      const person = row.person?.name ?? row.id;
      const action = { kind: "reshare" as const, shareId: share.shareId, memberId: row.memberId, id: row.id, state: row.state };
      return <View key={row.id} style={styles.section}>
        <Text style={ink}>{share.memberNotes.find(note => note.memberId === row.memberId)?.text || share.members.find(member => member.memberId === row.memberId)?.person?.name} → {person}</Text>
        {ask((zh ? "允许转授给 " : "Allow sharing with ") + person, { ...action, approve: true }, !provider || row.state === "approved")}
        {ask((zh ? "拒绝转授给 " : "Deny sharing with ") + person, { ...action, approve: false }, row.state === "rejected")}
      </View>;
    })}
  </View>;
}

const styles = StyleSheet.create({
  screen: { padding: 16, gap: 12, flexGrow: 1 },
  title: { fontSize: 22, fontWeight: "700" },
  heading: { fontSize: 17, fontWeight: "600" },
  card: { borderWidth: 1, borderRadius: mobileRadius.panel, padding: 12, gap: 10 },
  section: { gap: 8, paddingVertical: 6 },
  control: { minHeight: 46, justifyContent: "center", gap: 4, paddingHorizontal: 12, paddingVertical: 9, borderRadius: mobileRadius.control, borderWidth: 1 }
});
