import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { AppState } from "./mobile-app-state";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { GLM_REALTIME_VOICES } from "@joko/contracts";
import type { MobileClient } from "./mobile-client";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileCarPlay } from "./mobile-carplay-native";
import { createPartnerAudio } from "./mobile-partner-audio";
import { MobilePartnerCarPlay } from "./mobile-partner-carplay";
import { MobilePartnerVoice, type MobilePartnerVoiceTransport } from "./mobile-partner-voice";
import { mobilePartnerVoiceCopy } from "./mobile-partner-voice-copy";
import { mobilePlainStorage } from "./storage";
import { mobileSpeakerMessage } from "./speaker-filter/messages";
import { mobileWatchVoice } from "./watch-voice/native";
import { MobilePartnerWatch } from "./watch-voice/watch-partner-bridge";

export interface MobilePartnerVoiceContextValue {
  open(id: string, options?: { readonly autoStart?: boolean }): Promise<void>;
  readonly active: boolean;
}
const Context = createContext<MobilePartnerVoiceContextValue | undefined>(undefined);
export const useMobilePartnerVoice = () => useContext(Context);
const openAiVoices = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"] as const;

export function MobilePartnerVoiceSurface({ client, colors, locale, enabled, children }: {
  client: Pick<MobileClient, "state" | "subscribe" | "partnerVoiceTransport" | "carPlayVoiceTransport">;
  colors: MobilePartnersColors; locale: MobileSupportedLocale; enabled: boolean; children: ReactNode;
}) {
  const { bottom } = useSafeAreaInsets();
  const [voice] = useState(() => new MobilePartnerVoice(createPartnerAudio()));
  const state = useSyncExternalStore(voice.subscribe, () => voice.state);
  const [visible, setVisible] = useState(false), [error, setError] = useState(""), [working, setWorking] = useState(false);
  const [voiceName, setVoiceName] = useState("");
  const request = useRef<AbortController | undefined>(undefined), port = useRef<MobilePartnerVoiceTransport | undefined>(undefined);
  const car = useRef<MobilePartnerCarPlay | undefined>(undefined), scope = useId();
  const watch = useRef<MobilePartnerWatch | undefined>(undefined);
  const labels = mobilePartnerVoiceCopy(locale), title = state.partner?.name ?? labels.title;
  const connected = useCallback(() => Boolean(car.current?.connected || watch.current?.connected), []);
  const close = () => { setVisible(false); setError(""); };
  useEffect(() => { setVoiceName(state.selection?.voice ?? ""); }, [state.selection]);
  useEffect(() => {
    if (!enabled) return;
    const binding = mobileCarPlay();
    const bridge = binding && new MobilePartnerCarPlay(binding, voice, (scene, signal) => client.carPlayVoiceTransport(scene, signal),
      () => AppState.currentState === "active", scope, {
        read: key => mobilePlainStorage.getItem("joko.mobile.carplay.partner.v1." + encodeURIComponent(key)),
        save: (key, partner) => mobilePlainStorage.setItem("joko.mobile.carplay.partner.v1." + encodeURIComponent(key), partner)
      });
    car.current = bridge;
    if (bridge) void bridge.mount().catch(() => {});
    const watchBinding = mobileWatchVoice();
    const watchBridge = watchBinding && new MobilePartnerWatch(
      watchBinding,
      voice,
      () => client.partnerVoiceTransport?.(connected),
      () => AppState.currentState === "active",
      {
        read: key => mobilePlainStorage.getItem("joko.mobile.watch.partner.v1." + encodeURIComponent(key)),
        save: (key, partner) => mobilePlainStorage.setItem("joko.mobile.watch.partner.v1." + encodeURIComponent(key), partner)
      }
    );
    watch.current = watchBridge ?? undefined;
    if (watchBridge) void watchBridge.mount().catch(() => {});
    let lastScope = "";
    const release = client.subscribe(() => {
      try { if (voice.awaitingPermission) port.current?.assertPaired?.(); else port.current?.assertCurrent(); voice.assertAuthority(); }
      catch {
        request.current?.abort(); port.current = undefined; voice.clear(); setVisible(false); setError(""); setWorking(false);
      }
      const owner = client.partnerVoiceTransport?.(connected)?.ownerKey;
      const nextScope = JSON.stringify([owner, client.state.activeProfileId, client.state.automaticProfileId, client.state.status]);
      if (nextScope !== lastScope) {
        if (bridge?.connected) void bridge.refresh();
        if (watchBridge) void watchBridge.refresh();
      }
      lastScope = nextScope;
    });
    const lifecycle = AppState.addEventListener("change", value => {
      if (value !== "inactive") void voice.lifecycle(value === "active", connected()).catch(() => {});
      if (value === "background" && !connected()) setVisible(false);
    });
    return () => {
      lifecycle.remove(); release(); bridge?.dispose(); car.current = undefined;
      watchBridge?.dispose(); watch.current = undefined;
      request.current?.abort(); port.current = undefined; voice.clear(); setVisible(false); setError(""); setWorking(false);
    };
  }, [client, connected, enabled, scope, voice]);

  const open = async (id: string, options?: { readonly autoStart?: boolean }) => {
    if (!enabled) return;
    if (AppState.currentState !== "active") {
      if (!options?.autoStart) return;
      request.current?.abort();
      const waiting = new AbortController();
      request.current = waiting;
      const foregrounded = await new Promise<boolean>(resolve => {
        if (AppState.currentState === "active") {
          resolve(true);
          return;
        }
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          sub.remove();
          waiting.signal.removeEventListener("abort", onAbort);
          resolve(ok);
        };
        const onAbort = () => finish(false);
        const timer = setTimeout(() => finish(AppState.currentState === "active"), 3_000);
        const sub = AppState.addEventListener("change", next => {
          if (next === "active") finish(true);
        });
        waiting.signal.addEventListener("abort", onAbort, { once: true });
      });
      if (!foregrounded || waiting.signal.aborted) return;
    }
    const transport = client.partnerVoiceTransport(connected);
    if (!transport) return;
    setVisible(true); setError("");
    if (voice.active && voice.ownerKey === transport.ownerKey) return;
    request.current?.abort(); const loading = new AbortController(); request.current = loading;
    port.current = transport; setWorking(true);
    try {
      const partner = (await transport.list(loading.signal)).find(row => row.id === id);
      loading.signal.throwIfAborted(); transport.assertCurrent();
      if (!partner) throw new Error(labels.error);
      await voice.prepare(transport, partner);
      loading.signal.throwIfAborted(); transport.assertCurrent();
      if (options?.autoStart && !voice.active && voice.state.phase === "ready") {
        await voice.start(false);
      }
    } catch (failure) { if (!loading.signal.aborted) setError(failure instanceof Error ? failure.message : labels.error); }
    finally { if (request.current === loading) setWorking(false); }
  };
  const act = async (work: () => Promise<void>) => {
    const owner = request.current;
    setError(""); setWorking(true);
    try { await work(); }
    catch (failure) { if (owner === request.current && !owner?.signal.aborted) setError(failure instanceof Error ? failure.message : labels.error); }
    finally { if (owner === request.current) setWorking(false); }
  };
  const button = (label: string, press: () => void, disabled = false, selected = false, key = label) =>
    <Pressable key={key} accessibilityRole="button" accessibilityState={{ disabled, selected }} disabled={disabled} onPress={press}
      style={[styles.button, { borderColor: selected ? colors.accent : colors.border, backgroundColor: colors.surface }]}>
      <Text style={{ color: disabled ? colors.muted : selected ? colors.accent : colors.ink }}>{label}</Text>
    </Pressable>;
  const selected = state.models.find(model => model.providerId === state.selection?.providerId && model.backendId === state.selection.backendId
    && model.modelId === state.selection.modelId);
  const protocol = state.selection?.protocol;
  const voices = protocol === "glm-realtime" ? GLM_REALTIME_VOICES : protocol === "openai-realtime" ? openAiVoices : [];
  return <Context.Provider value={{ open: (id, options) => open(id, options), active: voice.active }}>
    {children}
    {enabled && voice.active && !visible && <Pressable accessibilityRole="button" onPress={() => setVisible(true)}
      style={[styles.banner, { backgroundColor: colors.surface, borderColor: colors.accent, paddingBottom: 8 + bottom, minHeight: 44 + bottom }]}>
      <Text style={{ color: colors.ink }}>{title} · {labels[state.phase]}</Text></Pressable>}
    {enabled && visible && <Modal visible animationType="slide" onRequestClose={close}>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheet}>
          <View style={styles.row}><Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{title}</Text>
            {button(labels.close, close)}</View>
          <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{labels[state.phase]}</Text>
          {voice.active && state.speakerNotice && <Text accessibilityLiveRegion="polite"
            style={{ color: state.speakerNotice === "unavailable" ? colors.negative : colors.muted }}>{mobileSpeakerMessage(locale, state.speakerNotice)}</Text>}
          {Boolean(error || state.error) && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{error || state.error}</Text>}
          {!voice.active && state.phase === "ready" && <>
            <Text style={{ color: colors.ink }}>{labels.models}</Text>
            {!state.models.length && <Text style={{ color: colors.muted }}>{labels.noModel}</Text>}
            <View style={styles.row}>{button(labels.none, () => { void act(() => voice.select()); }, working || !state.selection, !state.selection)}
              {state.models.map(model => button(model.providerName + " · " + (model.displayName || model.modelId),
              () => { void act(() => voice.select(model)); }, working, model === selected,
              JSON.stringify([model.backendId, model.providerId, model.modelId])))}</View>
            {selected && <>{!selected.protocolLocked && <View style={styles.row}>{(["openai-realtime", "qwen-audio-realtime"] as const).map(value =>
              button(value === "openai-realtime" ? "OpenAI Realtime" : "Qwen Audio Realtime", () => { void act(() => voice.select(selected, undefined, undefined, value)); },
                working, value === protocol))}</View>}
              <Text style={{ color: colors.ink }}>{labels.voice}</Text>
              {!!voices.length && <View style={styles.row}>{voices.map(value => button(value,
                () => { void act(() => voice.select(selected, value)); }, working, state.selection?.voice === value))}</View>}
              <TextInput accessibilityLabel={labels.voice} value={voiceName} onChangeText={setVoiceName} maxLength={256} autoCapitalize="none"
                style={[styles.button, { color: colors.ink, borderColor: colors.border }]} />
              {button(labels.save, () => { void act(() => voice.select(selected, voiceName, state.selection?.speed)); },
                working || !voiceName.trim() || voiceName.trim() === state.selection?.voice)}</>}
            {button(labels.start, () => { void act(() => voice.start(false)); }, working || !selected || voiceName.trim() !== state.selection?.voice)}
          </>}
          {voice.active && <View style={styles.row}>
            {button(state.muted ? labels.unmute : labels.mute, () => { void act(() => voice.mute()); }, working)}
            {button(labels.interrupt, () => { void act(() => voice.interrupt()); }, working || !state.playbackActive)}
            {button(labels.end, () => { void voice.end(); })}
          </View>}
          {state.farewellSeconds !== undefined && button(labels.ending + " " + state.farewellSeconds + "s · " + labels.keep, () => voice.keepTalking())}
          {!voice.active && state.partner && (state.phase === "ended" || state.phase === "error") &&
            button(labels.retry, () => { void open(state.partner!.id); }, working)}
          {state.call?.turns.map(turn => <View key={turn.id} style={styles.turn}>
            <Text style={{ color: colors.muted }}>{turn.role === "user" ? labels.user : title}</Text>
            <Text selectable style={{ color: colors.ink }}>{turn.text}</Text>
            {voice.active && turn.role === "user" && turn.complete && !turn.failed && !state.call?.handoffs.some(h => h.inputId === turn.id)
              && button(labels.promote, () => { void act(() => voice.promote(turn.id)); }, working)}
          </View>)}
          {state.phase === "ready" && state.history.some(call => call.endedAtMs !== undefined) && <Text style={{ color: colors.muted }}>{labels.history}</Text>}
          {state.phase === "ready" && state.history.filter(call => call.endedAtMs !== undefined).map(call => <View key={call.callId} style={styles.turn}>
            {button(new Date(Number(call.startedAtMs)).toLocaleString(locale), () => { void act(() => voice.readHistory(call.callId)); },
              working, state.historyDetail?.callId === call.callId)}
            {state.historyDetail?.callId === call.callId && state.historyDetail.turns.map(turn =>
              <Text key={turn.id} selectable style={{ color: colors.ink }}>{turn.role === "user" ? labels.user : title} · {turn.text}</Text>)}
          </View>)}
        </ScrollView>
      </SafeAreaView>
    </Modal>}
  </Context.Provider>;
}
const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  sheet: { padding: 18, gap: 12 }, title: { flexGrow: 1, fontSize: 22, fontWeight: "600" },
  button: { minHeight: 44, justifyContent: "center", borderWidth: 1, borderRadius: 2, paddingHorizontal: 12, paddingVertical: 8 },
  banner: { minHeight: 44, justifyContent: "center", alignItems: "center", borderTopWidth: 1, padding: 8 },
  turn: { gap: 4, paddingVertical: 4 }
});
