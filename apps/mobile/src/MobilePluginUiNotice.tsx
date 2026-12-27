import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AppState } from "./mobile-app-state";
import type { MobileClient } from "./mobile-client";
import { mobileExtensionKey, mobileHostUiPermission, projectMobileExtension, type MobileExtension, type MobileExtensionTransport,
  type MobileHostUiDecision } from "./mobile-extensions";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileRadius } from "./mobile-surface-style";

interface Presentation {
  readonly colors: MobilePartnersColors;
  readonly locale: MobileSupportedLocale;
  readonly disabled?: boolean;
}

export function MobilePluginControlReview({ colors, locale, extension, onDecision, disabled, proactive }: Presentation & {
  readonly extension: MobileExtension;
  readonly onDecision: (decision: MobileHostUiDecision) => void;
  readonly proactive?: boolean;
}) {
  const permission = mobileHostUiPermission(extension);
  const [confirm, setConfirm] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener("change", value => { if (value !== "active") setConfirm(false); });
    return () => { mounted.current = false; subscription.remove(); };
  }, []);
  if (!permission || proactive && (permission.granted || extension.hostUiPromptDeferred)) return null;
  const decide = (decision: MobileHostUiDecision) => {
    if (!mounted.current || disabled || AppState.currentState !== "active") return;
    setConfirm(false);
    onDecision(decision);
  };
  const button = (label: string, press: () => void, danger = false) => <Pressable accessibilityRole="button" accessibilityLabel={label}
    disabled={disabled} onPress={press} style={styles.button}>
    <Text style={{ color: disabled ? colors.muted : danger ? colors.negative : colors.accent }}>{label}</Text>
  </Pressable>;
  const target = mobileMessage(locale, permission.granted ? "extension.hostUiRevoke" : "extension.hostUiAllow");
  return <View style={styles.column}>
    {proactive && <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale, "extension.hostUiAsk", { name: extension.name })}</Text>}
    {confirm && <>
      {proactive && <Text style={{ color: colors.muted }}>{permission.description}</Text>}
      <Text style={{ color: colors.muted }}>{target} · {mobileMessage(locale, "extension.hostUiOnly")}</Text>
    </>}
    <View style={styles.actions}>
      {confirm ? <>
        {button(mobileMessage(locale, "common.cancel"), () => setConfirm(false))}
        {button(mobileMessage(locale, "extension.settingsConfirm"), () => decide(permission.granted ? "disable" : "enable"), permission.granted)}
      </> : <>
        {button(target, () => setConfirm(true), permission.granted)}
        {proactive && button(mobileMessage(locale, "extension.hostUiLater"), () => decide("defer"))}
      </>}
    </View>
  </View>;
}

export function MobilePluginUiNotice({ state, getTransport, scope, ...presentation }: Presentation & {
  readonly state: MobileClient["state"];
  readonly scope: string;
  readonly getTransport: () => MobileExtensionTransport | undefined;
}) {
  if (state.status !== "connected" || state.taskSource?.kind === "joined" || !state.owner || !state.activeProfileId
    || AppState.currentState !== "active") return null;
  const pending = state.pending.find(item => item.kind === "extension-host-ui-review");
  const entries = state.owner.extensionCatalog?.entries ?? [];
  const extension = entries.flatMap(entry => {
    if (!entry.enabled || entry.hostUiPromptDeferred !== false) return [];
    try {
      const current = projectMobileExtension(entry);
      return mobileHostUiPermission(current)?.granted === false ? [current] : [];
    } catch { return []; }
  })[0];
  if (!pending && !extension) return null;
  const transport = getTransport();
  if (!transport?.reviewHostUi) return null;
  const waiting = transport.pending.find(item => item.kind === "hostUiReview");
  return <Review key={JSON.stringify([state.activeProfileId, scope, transport.ownerKey, extension && mobileExtensionKey(extension)])}
    {...presentation} transport={transport} extension={extension} waiting={waiting?.operationId} />;
}

function Review({ transport, extension, waiting, colors, locale, disabled }: Presentation & {
  readonly transport: MobileExtensionTransport;
  readonly extension: MobileExtension | undefined;
  readonly waiting: string | undefined;
}) {
  const operation = useRef<AbortController | undefined>(undefined);
  const [status, setStatus] = useState<"idle" | "busy" | "done" | "failed">("idle");
  useEffect(() => () => operation.current?.abort(), []);
  const run = (effect: (signal: AbortSignal) => Promise<unknown>, completed: "done" | "idle") => {
    if (operation.current || disabled || AppState.currentState !== "active") return;
    const request = new AbortController();
    operation.current = request;
    setStatus("busy");
    void effect(request.signal).then(() => { if (!request.signal.aborted) setStatus(completed); })
      .catch(() => { if (!request.signal.aborted) setStatus("failed"); })
      .finally(() => { if (operation.current === request) operation.current = undefined; });
  };
  if (!waiting && (!extension || status === "done")) return null;
  const busy = !!disabled || status === "busy";
  return <View style={[styles.notice, { borderColor: colors.border, backgroundColor: colors.surface }]}>
    {waiting ? <>
      <Text style={{ color: colors.ink }}>{mobileMessage(locale, "extension.hostUiPending")}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "receipt.check")} disabled={busy} style={styles.button}
        onPress={() => run(signal => transport.reconcile(waiting, signal), "idle")}>
        <Text style={{ color: busy ? colors.muted : colors.accent }}>{mobileMessage(locale, "receipt.check")}</Text>
      </Pressable>
    </> : extension && <MobilePluginControlReview proactive colors={colors} locale={locale} extension={extension}
      disabled={busy || transport.pending.some(item => item.extensionId === extension.extensionId)}
      onDecision={value => run(signal => transport.reviewHostUi!(extension, value, signal), "done")} />}
    {status === "failed" && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{mobileMessage(locale, "extension.hostUiFailed")}</Text>}
  </View>;
}

const styles = StyleSheet.create({
  notice: { borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control, padding: 10, gap: 6 },
  column: { gap: 4 },
  label: { fontWeight: "600", fontSize: 14 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
  button: { minHeight: 44, justifyContent: "center", paddingHorizontal: 6 }
});
