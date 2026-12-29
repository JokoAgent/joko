import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { partnerAutonomyMessages, PartnerChannelReader, type PartnerAutonomyApi, type PartnerGlanceRow } from "@joko/contracts";
import { AppState } from "./mobile-app-state";
import type { MobilePartnersColors } from "./MobilePartnersScreen";

export function MobilePartnerChannelDetail({ api, partnerId, revision, row, locale, colors, onChanged }: {
  api: Pick<PartnerAutonomyApi, "pinChannel" | "readChannel">; partnerId: string; revision: bigint;
  row: PartnerGlanceRow; locale: string; colors: Pick<MobilePartnersColors, "accent" | "muted" | "negative" | "ink">; onChanged: () => void;
}) {
  const m = partnerAutonomyMessages(locale);
  const reader = useMemo(() => new PartnerChannelReader(api, partnerId, revision, row), [api, partnerId, revision, row]);
  const state = useSyncExternalStore(reader.subscribe, reader.snapshot);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", value => {
      if (value !== "active") reader.close(); else void reader.load();
    });
    if (AppState.currentState === "active") void reader.load();
    return () => { subscription.remove(); reader.close(); };
  }, [reader]);
  const action = (label: string, press: () => void) => <Pressable accessibilityRole="button" disabled={state.busy}
    onPress={press} style={{ minHeight: 44, justifyContent: "center" }}><Text style={{ color: colors.accent }}>{label}</Text></Pressable>;
  return <View accessibilityState={{ busy: !!state.busy }}>
    {state.failed ? <><Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.channelFailed}</Text>{action(m.refresh, onChanged)}</>
      : action(row.channel!.pinned ? m.unpinChannel : m.pinChannel, () => void reader.togglePin(onChanged))}
    {!!state.before && action(m.previous, () => void reader.load(true))}
    {!state.failed && !state.messages.length && <Text style={{ color: colors.muted }}>{state.busy ? m.loading : m.channelEmpty}</Text>}
    {state.messages.map(message => <View key={String(message.cursor)}>
      <Text style={{ color: colors.muted }}>{message.assistant ? m.assistant : m.sender}</Text>
      <Text selectable style={{ color: colors.ink }}>{message.text}{message.truncated && "…"}</Text>
    </View>)}
  </View>;
}
