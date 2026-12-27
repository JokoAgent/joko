import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { Code } from "@connectrpc/connect";
import type { PhoneDiagnosticRequest } from "@joko/contracts";

import type { MobileDiagnosticsExportMetadata, MobileDiagnosticsStore } from "./mobile-diagnostics";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileRadius } from "./mobile-surface-style";

export interface MobilePhoneDiagnosticsTransport {
  readonly ownerKey: string;
  read(signal: AbortSignal): Promise<PhoneDiagnosticRequest | undefined>;
  finish(request: PhoneDiagnosticRequest, bytes: Uint8Array | undefined, signal: AbortSignal): Promise<void>;
}

interface Props {
  readonly transport?: MobilePhoneDiagnosticsTransport;
  readonly diagnostics: MobileDiagnosticsStore;
  readonly metadata: MobileDiagnosticsExportMetadata;
  readonly colors: MobilePartnersColors;
  readonly locale: MobileSupportedLocale;
}

function requestKey(ownerKey: string, request: PhoneDiagnosticRequest): string {
  return JSON.stringify([ownerKey, request.requestId, request.revision.toString(),
    request.computerName, request.purpose, request.expiresAtMs.toString(), request.supportsHoldInterruption]);
}

export function MobilePhoneDiagnosticsCard({ transport, ...props }: Props) {
  const ownerKey = transport?.ownerKey;
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const completed = useRef<string | undefined>(undefined);
  const [visible, setVisible] = useState<{ ownerKey: string; request: PhoneDiagnosticRequest }>();
  useEffect(() => {
    setVisible(undefined);
    if (!ownerKey) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const current = transportRef.current;
      if (!current || current.ownerKey !== ownerKey || abort.signal.aborted) return;
      try {
        const request = await current.read(abort.signal);
        if (abort.signal.aborted || transportRef.current?.ownerKey !== ownerKey) return;
        setVisible(request && request.expiresAtMs > BigInt(Date.now()) && completed.current !== requestKey(ownerKey, request)
          ? { ownerKey, request } : undefined);
      } catch (error) {
        if (abort.signal.aborted || transportRef.current?.ownerKey !== ownerKey) return;
        setVisible(undefined);
        if ((error as { code?: number })?.code === Code.Unimplemented) return;
      }
      timer = setTimeout(() => { void poll(); }, 2_500);
    };
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [ownerKey]);

  if (!transport || !visible || visible.ownerKey !== ownerKey) return null;
  const key = requestKey(transport.ownerKey, visible.request);
  return <PhoneDiagnosticDecisionCard key={key} {...props} request={visible.request} transport={transport} onFinished={() => {
    completed.current = key;
    setVisible(current => current && requestKey(current.ownerKey, current.request) === key ? undefined : current);
  }} />;
}

function PhoneDiagnosticDecisionCard({ transport, request, diagnostics, metadata, colors, locale, onFinished }:
  Omit<Props, "transport"> & { transport: MobilePhoneDiagnosticsTransport; request: PhoneDiagnosticRequest; onFinished(): void }) {
  const state = useSyncExternalStore(listener => diagnostics.subscribe(listener), () => diagnostics.snapshot);
  const active = useRef<{ controller: AbortController; sharing: boolean } | undefined>(undefined);
  const attachment = useRef<Uint8Array | undefined>(undefined);
  const [preparedSize, setPreparedSize] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [autoStop, setAutoStop] = useState(true);
  const source = JSON.stringify([request.sessionId, request.sessionGeneration.toString(), request.requestId]);
  const [notice, setNotice] = useState<"empty" | "failed" | "recording">();
  const [selection, setSelection] = useState<"recent" | "all">("recent");
  const range = diagnostics.recordingFor(source) ? "recording" : selection;
  const [revision, setRevision] = useState(0);
  const { appVersion, platform } = metadata;
  const includeHold = platform === "ios" && request.supportsHoldInterruption === true;
  const disabled = busy || state.saving || state.status === "loading";
  // A queued native press belongs to the displayed choices, even if the
  // user later changes back to the same range or automatic stop setting.
  const consent = useMemo(() => Symbol(), [diagnostics, autoStop, range, state.enabled, disabled]);
  const currentConsent = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    currentConsent.current = consent;
    return () => { currentConsent.current = undefined; };
  }, [consent]);
  const canDecide = () => currentConsent.current === consent && !disabled && !active.current;
  // A full journal can roll over without changing its count. The first
  // eligible event needs an estimate even during the refresh interval.
  const hasEvents = diagnostics.hasTaskEvents(range, includeHold);
  const estimate = useMemo(() => {
    if (!state.enabled || state.saving) return;
    if (preparedSize !== undefined) return preparedSize;
    if (!hasEvents) return 0;
    try { return diagnostics.estimateTaskAttachment({ appVersion, platform }, range, includeHold); }
    catch { return null; }
  }, [diagnostics, appVersion, platform, state.enabled, state.saving, range, revision, hasEvents, preparedSize, includeHold]);
  useEffect(() => {
    if (notice === "empty" && estimate) setNotice(undefined);
  }, [notice, estimate]);
  useEffect(() => {
    if (!state.enabled || state.saving || busy || estimate === null || preparedSize !== undefined || !hasEvents) return;
    const timer = setInterval(() => setRevision(value => value + 1), 30_000);
    return () => clearInterval(timer);
  }, [state.enabled, state.saving, busy, estimate, preparedSize, hasEvents]);
  useLayoutEffect(() => {
    const unsubscribe = diagnostics.subscribe(() => {
      if (diagnostics.snapshot.enabled && !diagnostics.snapshot.saving) return;
      attachment.current = undefined;
      setPreparedSize(undefined);
      setNotice(undefined);
      setSelection("recent");
      if (active.current?.sharing) {
        active.current.controller.abort();
        active.current = undefined;
        setBusy(false);
      }
    });
    return () => { unsubscribe(); active.current?.controller.abort(); };
  }, [diagnostics]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => {
      const remaining = request.expiresAtMs - BigInt(Date.now());
      if (remaining > 0n) {
        timer = setTimeout(expire, Math.min(Number(remaining), 2_147_483_647));
        return;
      }
      active.current?.controller.abort();
      onFinished();
    };
    expire();
    return () => clearTimeout(timer);
  }, [request.expiresAtMs, onFinished]);

  const choose = async (choice: "record" | "share" | "decline") => {
    if (!canDecide()) return;
    if (request.expiresAtMs <= BigInt(Date.now())) { onFinished(); return; }
    const abort = new AbortController();
    active.current = { controller: abort, sharing: choice === "share" };
    setBusy(true);
    setNotice(undefined);
    try {
      if (choice === "record") {
        await diagnostics.setEnabled(true, { source, autoStop });
        if (!abort.signal.aborted && diagnostics.recordingActive()) setNotice("recording");
        return;
      }
      if (choice === "share") {
        if (!diagnostics.recordingActive() || estimate == null) return;
        const prepared = attachment.current ?? await diagnostics.taskAttachment(metadata, range, includeHold);
        abort.signal.throwIfAborted();
        if (request.expiresAtMs <= BigInt(Date.now())) { onFinished(); return; }
        if (!diagnostics.recordingActive() || diagnostics.snapshot.saving) return;
        if (!prepared) { setNotice("empty"); return; }
        attachment.current = prepared;
        setPreparedSize(prepared.byteLength);
      }
      abort.signal.throwIfAborted();
      await transport.finish(request, choice === "share" ? attachment.current : undefined, abort.signal);
      if (!abort.signal.aborted) onFinished();
    } catch { if (!abort.signal.aborted) setNotice("failed"); }
    finally {
      if (active.current?.controller === abort) active.current = undefined;
      if (!abort.signal.aborted) setBusy(false);
    }
  };
  const rangeChoice = (value: "recent" | "all") => {
    const label = mobileMessage(locale, value === "recent" ? "phoneDiagnostics.recent" : "phoneDiagnostics.all");
    const checked = range === value;
    return <Pressable accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked, disabled }}
      disabled={disabled} onPress={() => {
        if (!canDecide() || checked) return;
        currentConsent.current = undefined;
        attachment.current = undefined;
        setPreparedSize(undefined);
        setNotice(undefined);
        setSelection(value);
      }} style={[styles.button, { borderColor: checked ? colors.accent : colors.border }]}>
      <Text style={{ color: colors.ink, fontWeight: checked ? "700" : "400" }}>{label}</Text>
    </Pressable>;
  };
  const action = (choice: "record" | "share" | "decline", label: string) => <Pressable
    accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled}
    onPress={() => void choose(choice)} testID={`task.phoneDiagnostics.${choice}`}
    style={[styles.button, { borderColor: colors.border }, disabled && styles.disabled]}>
    <Text style={{ color: choice === "decline" ? colors.muted : colors.ink, fontWeight: "600" }}>{label}</Text>
  </Pressable>;

  return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]} testID="task.phoneDiagnostics">
    <Text style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale, "phoneDiagnostics.title", { computer: request.computerName })}</Text>
    <Text style={{ color: colors.ink }}>{request.purpose}</Text>
    <Text style={{ color: colors.muted }}>{mobileMessage(locale, state.enabled ? "phoneDiagnostics.shareBody" : "phoneDiagnostics.recordBody")}</Text>
    {includeHold && <Text style={{ color: colors.muted }}>{mobileMessage(locale, "phoneDiagnostics.hold")}</Text>}
    {!state.enabled && <View style={styles.option}>
      <Text style={{ color: colors.ink, flex: 1 }}>{mobileMessage(locale, "phoneDiagnostics.autoStop")}</Text>
      <Switch accessibilityLabel={mobileMessage(locale, "phoneDiagnostics.autoStop")} value={autoStop}
        disabled={disabled} onValueChange={value => {
          if (!canDecide() || value === autoStop) return;
          currentConsent.current = undefined;
          setAutoStop(value);
        }} trackColor={{ false: colors.border, true: colors.accent }}
        thumbColor={colors.surface} />
    </View>}
    {state.enabled && <View style={styles.actions}>
      {range === "recording"
        ? <Text style={{ color: colors.ink }}>{mobileMessage(locale, "phoneDiagnostics.since")}</Text>
        : <>{rangeChoice("recent")}{rangeChoice("all")}</>}
      {estimate != null && <Text style={{ color: colors.muted }}>
        {mobileMessage(locale, "phoneDiagnostics.size", { size: Math.ceil(estimate / 1024) })}
      </Text>}
    </View>}
    {notice && <Text accessibilityLiveRegion="polite" style={{ color: notice === "failed" ? colors.negative : colors.muted }}>
      {mobileMessage(locale, notice === "empty" ? "phoneDiagnostics.empty" : notice === "failed" ? "phoneDiagnostics.failed" : "phoneDiagnostics.recording")}
    </Text>}
    <View style={styles.actions}>
      {action("decline", mobileMessage(locale, "phoneDiagnostics.decline"))}
      {state.enabled && estimate === null ? <Pressable accessibilityRole="button"
        accessibilityLabel={mobileMessage(locale, "phoneDiagnostics.retrySize")} disabled={disabled}
        onPress={() => setRevision(value => value + 1)} style={[styles.button, { borderColor: colors.border }]}>
        <Text style={{ color: colors.ink }}>{mobileMessage(locale, "phoneDiagnostics.retrySize")}</Text>
      </Pressable> : state.enabled ? action("share", mobileMessage(locale, "phoneDiagnostics.share"))
        : action("record", mobileMessage(locale, "phoneDiagnostics.record"))}
      {busy && <ActivityIndicator color={colors.accent} />}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 12, marginVertical: 6, padding: 12, gap: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.panel },
  title: { fontWeight: "700" },
  option: { flexDirection: "row", alignItems: "center", gap: 8 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  button: { minHeight: 44, justifyContent: "center", paddingHorizontal: 12, borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control },
  disabled: { opacity: 0.5 }
});
