import { createContext, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { randomUUID } from "expo-crypto";
import { taskActivityMessages, type TaskActivityDevice, type TaskActivityState } from "@joko/contracts";
import { followTaskActivity, type TaskActivityPort } from "@joko/connection-transport";
import type { MobileClient, MobileState } from "./mobile-client";
import { mobileRadius } from "./mobile-surface-style";

type Colors = { readonly ink: string; readonly surface: string; readonly accent: string; readonly border: string };
interface ActivityContext {
  readonly port?: TaskActivityPort;
  readonly generation: bigint;
  readonly preferenceKey: string;
  readonly devices: readonly TaskActivityDevice[];
  readonly activeCollaborationLeadSessionIds: ReadonlySet<string>;
  readonly inlineCount: number;
  readonly inline: (delta: number) => void;
  readonly locale: string;
  readonly colors: Colors;
  readonly busy: boolean;
  readonly manage: () => void;
  readonly confirm: (device: TaskActivityDevice) => void;
}
const Activity = createContext<ActivityContext | undefined>(undefined);
const collapsed = new Map<string, boolean>();
const empty: readonly TaskActivityDevice[] = Object.freeze([]);
const noActiveCollaborationLeads: ReadonlySet<string> = new Set();

export function MobileTaskActivityProvider({ client, state, foreground, locale, colors, onManage, children }: PropsWithChildren<{
  readonly client: Partial<Pick<MobileClient, "taskActivity" | "taskActivityOwnerKey">>;
  readonly state: MobileState; readonly foreground: boolean; readonly locale: string; readonly colors: Colors; readonly onManage: () => void;
}>) {
  const owner = foreground ? client.taskActivityOwnerKey?.() : undefined;
  const ownerRef = useRef(owner); ownerRef.current = owner;
  const port = useMemo(() => owner ? client.taskActivity?.() : undefined, [owner, client]);
  const [projection, setProjection] = useState<{ readonly owner: string; readonly value?: TaskActivityState }>();
  const [inlineCount, setInlineCount] = useState(0), [busy, setBusy] = useState(false);
  const flight = useRef<object | undefined>(undefined);
  const inline = useMemo(() => (delta: number) => setInlineCount(count => count + delta), []);
  const generation = state.owner?.generation ?? 0n;
  const profile = state.saved.find(value => value.profileId === state.activeProfileId);
  const preferenceKey = JSON.stringify([state.node?.serverId, state.origin, state.activeProfileId, profile?.endpointPublicKey]);
  useEffect(() => {
    setProjection(undefined);
    if (!owner || !port) return;
    const abort = new AbortController();
    void followTaskActivity(port, [], generation, abort.signal, value => {
      if (!abort.signal.aborted && ownerRef.current === owner) setProjection({ owner, value });
    });
    return () => abort.abort();
  }, [owner, port, generation]);
  useEffect(() => { flight.current = undefined; setBusy(false); }, [owner]);
  useEffect(() => { ownerRef.current = owner; return () => { ownerRef.current = undefined; }; }, [owner]);
  const devices = projection !== undefined && projection.owner === owner ? projection.value?.activeDevices.filter(device => device.deviceId !== profile?.deviceId) ?? empty : empty;
  const activeCollaborationLeadSessionIds = useMemo(() => projection?.owner === owner && projection?.value
    ? new Set(projection.value.activeCollaborationLeadSessionIds) : noActiveCollaborationLeads, [owner, projection]);
  const m = taskActivityMessages(locale);
  const confirm = (device: TaskActivityDevice) => {
    if (!port || !owner || flight.current) return;
    // Both the Device and the node connection are fixed before native async UI.
    const target = { ...device }, targetPort = port, targetOwner = owner;
    Alert.alert(m.title, m.body(target.displayName), [
      { text: m.cancel, style: "cancel" },
      { text: m.revoke, style: "destructive", onPress: () => {
        if (ownerRef.current !== targetOwner || flight.current) return;
        const token = {}; flight.current = token; setBusy(true);
        void targetPort.revoke(target.deviceId).catch(() => {
          if (ownerRef.current === targetOwner && flight.current === token) Alert.alert(m.failed, undefined, [
            { text: m.cancel, style: "cancel" }, { text: m.manage, onPress: () => { if (ownerRef.current === targetOwner) onManage(); } }
          ]);
        }).finally(() => { if (ownerRef.current === targetOwner && flight.current === token) { flight.current = undefined; setBusy(false); } });
      } }
    ]);
  };
  const archive = projection?.owner === owner ? projection?.value?.taskArchive : undefined;
  return <Activity.Provider value={{ port, generation, preferenceKey, devices, activeCollaborationLeadSessionIds, inlineCount, inline, locale, colors, busy, manage: onManage, confirm }}>
    {children}
    {owner && port?.archive && archive?.notice && <MobileArchiveNotice key={owner + archive.notice.batchId}
      archive={archive} port={port.archive} generation={generation} colors={colors} zh={locale === "zh-CN"} />}
  </Activity.Provider>;
}

function MobileArchiveNotice({ archive, port, generation, colors, zh }: {
  archive: NonNullable<TaskActivityState["taskArchive"]>; port: NonNullable<TaskActivityPort["archive"]>;
  generation: bigint; colors: Colors; zh: boolean;
}) {
  const { remainingMs, count, batchId } = archive.notice!;
  const [closed, setClosed] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const flight = useRef(false), request = useRef<string | undefined>(undefined);
  useEffect(() => {
    const timeout = setTimeout(() => setClosed(true), remainingMs);
    return () => clearTimeout(timeout);
  }, [remainingMs]);
  if (closed || !remainingMs) return null;
  const undo = async () => {
    if (flight.current) return;
    flight.current = true; setBusy(true); setError(false);
    try {
      await port.control(generation, archive.revision, request.current ??= randomUUID(), { case: "undoBatchId", value: batchId });
      setClosed(true);
    } catch { setError(true); }
    finally { flight.current = false; setBusy(false); }
  };
  const button = (label: string, press: () => void) => <Pressable accessibilityRole="button" accessibilityLabel={label}
    disabled={busy} onPress={press} style={{ minWidth: 44, minHeight: 44, paddingHorizontal: 8, justifyContent: "center" }}>
    <Text style={{ color: colors.accent }}>{label}</Text>
  </Pressable>;
  return <View style={{ position: "absolute", bottom: 86, left: 16, right: 16, zIndex: 21, alignItems: "center",
    flexDirection: "row", paddingHorizontal: 8, borderRadius: mobileRadius.panel, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface }}>
    <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: colors.ink }}>{error
      ? (zh ? "无法确认撤回，请重试。" : "Could not confirm undo. Try again.")
      : zh ? `已自动归档 ${count} 个闲置任务` : `Archived ${count} idle ${count === 1 ? "task" : "tasks"}`}</Text>
    {button(zh ? "撤回" : "Undo", () => { void undo(); })}
    {button(zh ? "关闭" : "Dismiss", () => setClosed(true))}
  </View>;
}

export function useMobileActiveCollaborationLeads(): ReadonlySet<string> {
  return useContext(Activity)?.activeCollaborationLeadSessionIds ?? noActiveCollaborationLeads;
}

export function useMobileTaskActivityView(sessionId: string | undefined): void {
  const context = useContext(Activity), port = context?.port, generation = context?.generation;
  useEffect(() => {
    if (!port || generation === undefined || !sessionId) return;
    const abort = new AbortController();
    void followTaskActivity(port, [sessionId], generation, abort.signal, () => {});
    return () => abort.abort();
  }, [port, generation, sessionId]);
}

export function MobileTaskActivityBanner({ sessionId }: { readonly sessionId?: string }) {
  const context = useContext(Activity);
  const [folded, setFolded] = useState<{ readonly key: string; readonly value: boolean }>();
  const inline = context?.inline;
  useEffect(() => { if (!sessionId || !inline) return; inline(1); return () => inline(-1); }, [sessionId, inline]);
  if (!context || !context.devices.length || !sessionId && context.inlineCount > 0) return null;
  const m = taskActivityMessages(context.locale), first = context.devices[0]!;
  const label = m.label(first.displayName, context.devices.length);
  const key = JSON.stringify([context.preferenceKey, sessionId]);
  const isCollapsed = sessionId !== undefined && (folded?.key === key ? folded.value : collapsed.get(key) === true);
  const fold = (value: boolean) => {
    collapsed.delete(key); collapsed.set(key, value);
    if (collapsed.size > 512) collapsed.delete(collapsed.keys().next().value!);
    setFolded({ key, value });
  };
  const button = (text: string, action: () => void, visible = text) => <Pressable accessibilityRole="button" accessibilityLabel={text}
    disabled={context.busy} accessibilityState={{ disabled: context.busy }} onPress={action}
    style={{ minHeight: 44, minWidth: 44, justifyContent: "center", paddingHorizontal: 8 }}><Text style={{ color: context.colors.accent }}>{visible}</Text></Pressable>;
  return <View pointerEvents="box-none" style={sessionId ? { alignItems: "center", paddingHorizontal: 8 }
    : { position: "absolute", left: 16, right: 16, bottom: 16, zIndex: 20, alignItems: "center" }}>
    <View style={{ flexDirection: "row", alignItems: "center", maxWidth: "100%", borderWidth: 1, borderRadius: mobileRadius.panel,
      borderColor: context.colors.border, backgroundColor: context.colors.surface, paddingHorizontal: 8 }}>
      {isCollapsed ? button(`${m.expand}: ${label}`, () => fold(false), "●") : <>
        <Text accessibilityLiveRegion="polite" accessibilityHint={context.devices.map(device => device.displayName).join(" · ")}
          style={{ color: context.colors.ink, flexShrink: 1 }} numberOfLines={2}>{label}</Text>
        {button(context.devices.length === 1 ? m.revoke : m.manage, () => context.devices.length === 1 ? context.confirm({ ...first }) : context.manage())}
        {sessionId && button(m.collapse, () => fold(true), "⌄")}
      </>}
    </View>
  </View>;
}
