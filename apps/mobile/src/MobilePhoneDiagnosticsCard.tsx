import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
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

function requestKey(request: PhoneDiagnosticRequest): string {
  return JSON.stringify([request.requestId, request.revision.toString()]);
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
        setVisible(request && completed.current !== requestKey(request) ? { ownerKey, request } : undefined);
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
  const key = requestKey(visible.request);
  return <PhoneDiagnosticDecisionCard key={key} {...props} request={visible.request} transport={transport} onFinished={() => {
    completed.current = key;
    setVisible(current => current?.ownerKey === ownerKey && requestKey(current.request) === key ? undefined : current);
  }} />;
}

function PhoneDiagnosticDecisionCard({ transport, request, diagnostics, metadata, colors, locale, onFinished }:
  Omit<Props, "transport"> & { transport: MobilePhoneDiagnosticsTransport; request: PhoneDiagnosticRequest; onFinished(): void }) {
  const state = useSyncExternalStore(listener => diagnostics.subscribe(listener), () => diagnostics.snapshot);
  const active = useRef<AbortController | undefined>(undefined);
  const attachment = useRef<Uint8Array | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<"empty" | "failed" | "recording">();
  useEffect(() => () => active.current?.abort(), []);

  const choose = async (choice: "record" | "share" | "decline") => {
    if (active.current) return;
    const abort = new AbortController();
    active.current = abort;
    setBusy(true);
    setNotice(undefined);
    try {
      if (choice === "record") {
        attachment.current = undefined;
        await diagnostics.setEnabled(true);
        if (!abort.signal.aborted) setNotice("recording");
        return;
      }
      if (choice === "share") {
        if (!diagnostics.snapshot.enabled) return;
        attachment.current ??= await diagnostics.taskAttachment(metadata);
        if (!attachment.current) { if (!abort.signal.aborted) setNotice("empty"); return; }
      }
      abort.signal.throwIfAborted();
      await transport.finish(request, choice === "share" ? attachment.current : undefined, abort.signal);
      if (!abort.signal.aborted) onFinished();
    } catch { if (!abort.signal.aborted) setNotice("failed"); }
    finally {
      if (active.current === abort) active.current = undefined;
      if (!abort.signal.aborted) setBusy(false);
    }
  };
  const disabled = busy || state.saving || state.status === "loading";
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
    {notice && <Text accessibilityLiveRegion="polite" style={{ color: notice === "failed" ? colors.negative : colors.muted }}>
      {mobileMessage(locale, notice === "empty" ? "phoneDiagnostics.empty" : notice === "failed" ? "phoneDiagnostics.failed" : "phoneDiagnostics.recording")}
    </Text>}
    <View style={styles.actions}>
      {action("decline", mobileMessage(locale, "phoneDiagnostics.decline"))}
      {state.enabled ? action("share", mobileMessage(locale, "phoneDiagnostics.share"))
        : action("record", mobileMessage(locale, "phoneDiagnostics.record"))}
      {busy && <ActivityIndicator color={colors.accent} />}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 12, marginVertical: 6, padding: 12, gap: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.panel },
  title: { fontWeight: "700" },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  button: { minHeight: 44, justifyContent: "center", paddingHorizontal: 12, borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control },
  disabled: { opacity: 0.5 }
});
