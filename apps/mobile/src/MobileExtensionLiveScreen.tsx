import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, Image, Modal, Pressable, StyleSheet, Text, TextInput, View,
  type GestureResponderEvent, type LayoutRectangle
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ExtensionLiveScreen, ExtensionLiveScreenInputSchema, ExtensionLiveScreenLease } from "@joko/contracts";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import { encodeMobileBase64 } from "./mobile-image-annotation";
import { mobileRadius } from "./mobile-surface-style";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { AppState } from "./mobile-app-state";
import { mobileLiveScreenKey, type MobileTaskLiveScreenSource } from "./mobile-extension-live-screens";

type ScreenEvent = MessageInitShape<typeof ExtensionLiveScreenInputSchema>;
type TouchPhase = "down" | "move" | "up" | "cancel";

interface ScreenStream {
  readonly controller: AbortController;
  readonly source: MobileTaskLiveScreenSource;
  readonly pending: ScreenEvent[];
  lease?: ExtensionLiveScreenLease;
  frameReady: boolean;
  writing: boolean;
  sequence: bigint;
  geometryRevision: number;
}

export function MobileExtensionLiveScreen({ source, screen, locale, colors, onClose }: {
  readonly source: MobileTaskLiveScreenSource;
  readonly screen: ExtensionLiveScreen;
  readonly locale: MobileSupportedLocale;
  readonly colors: MobileInteractionSheetColors;
  readonly onClose: () => void;
}) {
  const zh = locale.startsWith("zh");
  const [settings, setSettings] = useState({ control: false, attempt: 0, fps: 30, quality: "auto" });
  const [showSettings, setShowSettings] = useState(false);
  const [display, setDisplay] = useState<{ lease: ExtensionLiveScreenLease; uri: string; ratio: number; geometryRevision: number }>();
  const [failed, setFailed] = useState(false);
  const [layout, setLayout] = useState<LayoutRectangle>();
  const [typed, setTyped] = useState("");
  const stream = useRef<ScreenStream | undefined>(undefined);
  const closing = useRef<Promise<void>>(Promise.resolve());
  const touches = useRef(new Set<number>());
  const key = mobileLiveScreenKey(screen);
  const identity = useRef({ source, screen });
  identity.current = { source, screen };

  useEffect(() => {
    const owner = identity.current.source, selection = identity.current.screen;
    const active: ScreenStream = {
      controller: new AbortController(), source: owner, pending: [], frameReady: false, writing: false, sequence: 0n, geometryRevision: 0
    };
    const { signal } = active.controller;
    const previous = closing.current;
    stream.current = active;
    touches.current.clear();
    const current = () => {
      signal.throwIfAborted();
      owner.assertCurrent();
    };
    const run = (async () => {
      try {
        await previous;
        current();
        const { lease } = await owner.api.openExtensionLiveScreen({
          sessionId: owner.sessionId, expectedSessionGeneration: owner.generation,
          extensionId: selection.extensionId, expectedRevision: selection.extensionRevision,
          screenId: selection.screenId, control: settings.control, video: { fps: settings.fps, quality: settings.quality }
        }, { signal, timeoutMs: 16_000 });
        active.lease = lease;
        current();
        if (!lease?.screen || lease.sessionId !== owner.sessionId || lease.control !== settings.control
          || mobileLiveScreenKey(lease.screen) !== key || lease.width < 16 || lease.height < 16
          || lease.video && (lease.video.fps !== settings.fps || lease.video.quality !== settings.quality)) throw new Error("The live-screen receipt changed.");
        const firstFrame = setTimeout(() => {
          if (!signal.aborted && !active.frameReady) {
            setFailed(true);
            active.controller.abort();
          }
        }, 12_000);
        try {
          for await (const frame of owner.api.watchExtensionLiveScreen({ leaseId: lease.leaseId }, { signal })) {
            current();
            if (!frame.frame.length || frame.frame.length > 2 * 1024 * 1024 || !frame.width || !frame.height
              || frame.width * frame.height > 16_777_216 || (frame.mediaType !== "image/jpeg" && frame.mediaType !== "image/png")) continue;
            const geometryRevision = lease.video ? frame.geometryRevision : 0;
            if (lease.video && (!geometryRevision || geometryRevision < active.geometryRevision)) throw new Error("Invalid screen geometry.");
            if (geometryRevision !== active.geometryRevision) {
              active.geometryRevision = geometryRevision;
              active.pending.length = 0;
              touches.current.clear();
            }
            clearTimeout(firstFrame);
            active.frameReady = true;
            setDisplay({ lease, geometryRevision, uri: "data:" + frame.mediaType + ";base64," + encodeMobileBase64(frame.frame), ratio: frame.width / frame.height });
          }
        } finally {
          clearTimeout(firstFrame);
        }
        current();
        throw new Error("The live-screen stream ended.");
      } catch {
        if (!signal.aborted) { setFailed(true); setDisplay(undefined); }
      } finally {
        active.controller.abort();
        if (active.lease?.leaseId) {
          await owner.api.closeExtensionLiveScreen({ leaseId: active.lease.leaseId }, { timeoutMs: 4_000 }).catch(() => undefined);
        }
      }
    })();
    const subscription = AppState.addEventListener("change", value => {
      if (value !== "active") active.controller.abort();
    });
    return () => {
      active.controller.abort();
      subscription.remove();
      closing.current = run;
      if (stream.current === active) stream.current = undefined;
    };
  }, [source.ownerKey, key, settings]);

  const restart = (control: boolean, video?: { fps?: number; quality?: string }) => {
    stream.current?.controller.abort();
    setDisplay(undefined);
    setFailed(false);
    setTyped("");
    setShowSettings(false);
    setSettings(previous => ({ ...previous, ...video, control, attempt: previous.attempt + 1 }));
  };
  const send = (input: ScreenEvent, motion = false) => {
    const active = stream.current;
    const signal = active?.controller.signal;
    if (!active?.lease?.control || !active.frameReady || !signal || signal.aborted
      || display?.lease !== active.lease || display.geometryRevision !== active.geometryRevision) return;
    if (motion && active.pending.length >= 4) return;
    if (active.pending.length >= 24) {
      active.controller.abort();
      setFailed(true);
      setDisplay(undefined);
      return;
    }
    active.pending.push(input);
    if (active.writing) return;
    const { leaseId } = active.lease;
    active.writing = true;
    void (async () => {
      try {
        while (active.pending.length) {
          signal.throwIfAborted();
          active.source.assertCurrent();
          const events = active.pending.splice(0, 16);
          const sequence = active.sequence + 1n;
          const receipt = await active.source.api.sendExtensionLiveScreenInput({ leaseId, sequence, events,
            geometryRevision: active.geometryRevision }, { signal, timeoutMs: 6_000 });
          if (receipt.sequence !== sequence) throw new Error("The live-screen input receipt changed.");
          active.sequence = sequence;
        }
      } catch {
        if (!signal.aborted && stream.current === active) {
          setFailed(true);
          setDisplay(undefined);
        }
        active.controller.abort();
      } finally { active.writing = false; }
    })();
  };
  const lease = display?.lease;
  const width = display && layout ? Math.min(layout.width, layout.height * display.ratio) : 0;
  const height = display ? width / display.ratio : 0;
  const touch = (phase: TouchPhase, event: GestureResponderEvent) => {
    if (!lease?.control || !lease.maxTouches || !width || !height) return;
    const tracked = touches.current;
    const points = event.nativeEvent.changedTouches.flatMap(point => {
      const pointerId = Number(point.identifier);
      if (phase === "down" && tracked.size < lease.maxTouches && Number.isInteger(pointerId) && pointerId >= 0 && pointerId <= 0xffffffff) {
        tracked.add(pointerId);
      }
      if (!tracked.has(pointerId)) return [];
      if (phase === "up" || phase === "cancel") tracked.delete(pointerId);
      return [{ pointerId, phase, x: Math.max(0, Math.min(1, point.locationX / width)),
        y: Math.max(0, Math.min(1, point.locationY / height)) }];
    });
    if (points.length) send({ event: { case: "touch", value: { touches: points } } }, phase === "move");
  };
  const action = (label: string, onPress: () => void, disabled = false) => <Pressable
    accessibilityRole="button" disabled={disabled} onPress={onPress}
    style={[styles.button, { borderColor: colors.border }, disabled && styles.disabled]}>
    <Text style={{ color: colors.ink }}>{label}</Text>
  </Pressable>;
  return <Modal visible animationType="none" presentationStyle="fullScreen" onRequestClose={onClose}>
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]} testID="extension.liveScreen">
      <View style={[styles.toolbar, { borderColor: colors.border }]}>
        <View style={styles.heading}>
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: colors.ink }]}>{screen.name}</Text>
          <Text numberOfLines={1} style={{ color: colors.muted }}>{screen.extensionName}</Text>
        </View>
        {lease?.video && action(zh ? "显示设置" : "Display settings", () => setShowSettings(value => !value))}
        {action(zh ? "完成" : "Done", onClose)}
      </View>
      {lease?.video && showSettings && <View style={[styles.controls, { borderColor: colors.border }]}>
        <Text style={{ color: colors.ink }}>{zh ? "帧率" : "Frame rate"}</Text>
        {action("30 FPS", () => restart(lease.control, { fps: 30 }), settings.fps === 30)}
        {action("60 FPS", () => restart(lease.control, { fps: 60 }), settings.fps === 60)}
        <Text style={{ color: colors.ink }}>{zh ? "画质" : "Quality"}</Text>
        {action(zh ? "自动" : "Auto", () => restart(lease.control, { quality: "auto" }), settings.quality === "auto")}
        {action(zh ? "省流" : "Data saver", () => restart(lease.control, { quality: "saver" }), settings.quality === "saver")}
        {action(zh ? "高清" : "HD", () => restart(lease.control, { quality: "hd" }), settings.quality === "hd")}
      </View>}
      <View style={styles.viewport} onLayout={event => setLayout(event.nativeEvent.layout)}>
        {display ? <View collapsable={false} onTouchStart={event => touch("down", event)}
          onTouchMove={event => touch("move", event)} onTouchEnd={event => touch("up", event)} onTouchCancel={event => touch("cancel", event)}
          style={{ width, height, overflow: "hidden", borderRadius: Math.min(width, height) * display.lease.cornerRadius }}>
          <View pointerEvents="none" style={styles.frame}>
            <Image accessibilityLabel={screen.name} resizeMode="stretch" source={{ uri: display.uri }} fadeDuration={0} style={styles.frame} />
          </View>
        </View> : failed ? <View style={styles.failure}>
          <Text accessibilityRole="alert" style={{ color: colors.ink }}>{zh ? "插件屏幕已断开。" : "The plugin screen disconnected."}</Text>
          {action(zh ? "重新连接" : "Reconnect", () => restart(false))}
        </View> : <ActivityIndicator color={colors.accent} accessibilityLabel={zh ? "正在打开屏幕" : "Opening screen"} />}
      </View>
      {lease && <View style={[styles.controls, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        {action(lease.control ? (zh ? "结束控制" : "Stop controlling") : (zh ? "控制屏幕" : "Control screen"),
          () => restart(!lease.control))}
        {lease.control && lease.buttons.map(button => <View key={button.buttonId}>
          {action(button.label, () => send({ event: { case: "buttonId", value: button.buttonId } }))}
        </View>)}
        {lease.control && lease.keyboard && <>
          <View style={styles.keyboard}>
            <TextInput value={typed} onChangeText={setTyped} maxLength={2048} returnKeyType="send" autoCorrect={false}
              accessibilityLabel={zh ? "输入到屏幕" : "Type on screen"} placeholder={zh ? "输入到屏幕" : "Type on screen"}
              placeholderTextColor={colors.muted} style={[styles.field, { color: colors.ink, borderColor: colors.border }]}
              onSubmitEditing={() => {
                if (!typed) return;
                send({ event: { case: "text", value: typed } });
                setTyped("");
              }} />
            {action(zh ? "发送" : "Send", () => { send({ event: { case: "text", value: typed } }); setTyped(""); }, !typed)}
          </View>
          {action(zh ? "回车" : "Enter", () => send({ event: { case: "key", value: { code: "Enter" } } }))}
          {action(zh ? "退格" : "Backspace", () => send({ event: { case: "key", value: { code: "Backspace" } } }))}
        </>}
      </View>}
    </SafeAreaView>
  </Modal>;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  toolbar: { flexDirection: "row", alignItems: "center", gap: 12, padding: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  heading: { flex: 1, minWidth: 0 },
  title: { fontSize: 17, fontWeight: "600" },
  viewport: { flex: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  frame: { width: "100%", height: "100%" },
  failure: { alignItems: "center", gap: 10 },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, padding: 8, borderTopWidth: StyleSheet.hairlineWidth },
  keyboard: { flexDirection: "row", flexGrow: 1, minWidth: 180, gap: 8 },
  field: { flex: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control, paddingHorizontal: 10, minHeight: 44 },
  button: { minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control },
  disabled: { opacity: 0.5 }
});
