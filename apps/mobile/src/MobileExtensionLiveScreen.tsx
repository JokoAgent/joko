import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator, Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View,
  type GestureResponderEvent, type LayoutRectangle
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { rejectedScreenInputGeometry } from "@joko/connection-transport";
import type { ExtensionLiveScreen, ExtensionLiveScreenInputSchema, ExtensionLiveScreenLease } from "@joko/contracts";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import { encodeMobileBase64 } from "./mobile-image-annotation";
import { mobileRadius } from "./mobile-surface-style";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobilePlainStorageDriver } from "./connection-storage";
import { AppState } from "./mobile-app-state";
import { mobileLiveScreenKey, type MobileTaskLiveScreenSource, usePluginScreenPresentationPreference } from "./mobile-extension-live-screens";
import { MobilePluginScreenPresentation, type PluginScreenPresentationStatus } from "./MobilePluginScreenPresentation";
import { usePluginScreenPicture } from "./mobile-plugin-screen-picture";
import { MOBILE_LIGHTBOX_MAX_SCALE, MOBILE_LIGHTBOX_MIN_SCALE } from "./mobile-image-lightbox";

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
  minimumGeometry: number;
  presentation: "off" | "ready" | "active";
  transition?: ReturnType<typeof setTimeout> | undefined;
}

export function MobileExtensionLiveScreen({ source, screen, locale, colors, preferences, onPresentationChange, onClose }: {
  readonly source: MobileTaskLiveScreenSource;
  readonly screen: ExtensionLiveScreen;
  readonly locale: MobileSupportedLocale;
  readonly colors: MobileInteractionSheetColors;
  readonly preferences?: Pick<MobilePlainStorageDriver, "getItem" | "setItem">;
  readonly onPresentationChange?: (active: boolean) => void;
  readonly onClose: () => void;
}) {
  const zh = locale.startsWith("zh");
  const [settings, setSettings] = useState({ control: false, attempt: 0, fps: 30, quality: "auto" });
  const [showSettings, setShowSettings] = useState(false);
  const [display, setDisplay] = useState<{ lease: ExtensionLiveScreenLease; uri: string; ratio: number; geometryRevision: number }>();
  const [failed, setFailed] = useState(false);
  const [layout, setLayout] = useState<LayoutRectangle>();
  const window = useWindowDimensions();
  const landscape = window.width > window.height;
  const [following, setFollowing] = useState(true);
  const lastDirection = useRef<string | undefined>(undefined);
  const [typed, setTyped] = useState("");
  const stream = useRef<ScreenStream | undefined>(undefined);
  const closing = useRef<Promise<void>>(Promise.resolve());
  const touches = useRef(new Set<number>());
  const key = mobileLiveScreenKey(screen);
  const supportsPresentation = !!MobilePluginScreenPresentation && !!onPresentationChange;
  const pip = usePluginScreenPresentationPreference(source.presentationScope, key, supportsPresentation ? preferences : undefined);
  const [manualStart, setManualStart] = useState(false);
  const [presentationFailed, setPresentationFailed] = useState(false);
  const identity = useRef({ source, screen, onPresentationChange });
  identity.current = { source, screen, onPresentationChange };

  const releasePresentation = (active: ScreenStream) => {
    clearTimeout(active.transition);
    if (active.presentation === "off") return;
    active.presentation = "off";
    if (stream.current === active) identity.current.onPresentationChange?.(false);
  };
  const mayPresent = (active: ScreenStream) => active.presentation !== "off" && active.lease?.control === false
    && active.source.canContinuePresentation();

  useEffect(() => {
    const owner = identity.current.source, selection = identity.current.screen;
    const active: ScreenStream = {
      controller: new AbortController(), source: owner, pending: [], frameReady: false, writing: false, sequence: 0n,
      geometryRevision: 0, minimumGeometry: 0, presentation: "off"
    };
    const { signal } = active.controller;
    const previous = closing.current;
    stream.current = active;
    touches.current.clear();
    const current = () => {
      signal.throwIfAborted();
      if (active.presentation === "off") owner.assertCurrent();
      else if (!mayPresent(active)) throw new Error("The screen presentation changed.");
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
            if (geometryRevision < active.minimumGeometry) continue;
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
        releasePresentation(active);
        if (active.lease?.leaseId) {
          await owner.api.closeExtensionLiveScreen({ leaseId: active.lease.leaseId }, { timeoutMs: 4_000 }).catch(() => undefined);
        }
      }
    })();
    const subscription = AppState.addEventListener("change", value => {
      if (value === "active") { clearTimeout(active.transition); active.transition = undefined; return; }
      if (!mayPresent(active)) {
        active.controller.abort();
        setDisplay(undefined);
        releasePresentation(active);
        return;
      }
      if (value === "background" && active.presentation === "ready" && !active.transition) {
        active.transition = setTimeout(() => {
          if (signal.aborted || active.presentation === "active") return;
          active.controller.abort();
          setDisplay(undefined);
          releasePresentation(active);
        }, 4_000);
      }
    });
    return () => {
      active.controller.abort();
      clearTimeout(active.transition);
      subscription.remove();
      closing.current = run;
      if (stream.current === active) stream.current = undefined;
    };
  }, [source.ownerKey, key, settings]);

  const restart = (control: boolean, video?: { fps?: number; quality?: string }) => {
    if (stream.current) {
      stream.current.controller.abort();
      releasePresentation(stream.current);
    }
    if (control) pip.change(false, false);
    setManualStart(false);
    setPresentationFailed(false);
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
          const geometryRevision = active.geometryRevision;
          try {
            const receipt = await active.source.api.sendExtensionLiveScreenInput({ leaseId, sequence, events,
              geometryRevision }, { signal, timeoutMs: 6_000 });
            if (receipt.sequence !== sequence) throw new Error("The live-screen input receipt changed.");
          } catch (error) {
            const minimum = rejectedScreenInputGeometry(error, leaseId, sequence, geometryRevision);
            if (!minimum) throw error;
            // Keep new input if the rotated frame arrived before the refusal.
            active.minimumGeometry = minimum;
            if (active.geometryRevision < minimum) {
              active.frameReady = false;
              active.pending.length = 0;
              touches.current.clear();
            }
            continue;
          }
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
  const presentation = supportsPresentation && pip.enabled && !!lease?.video && !lease.control;
  const instance = useMemo(() => presentation ? { lease } : undefined, [presentation, lease]);
  const latestInstance = useRef(instance);
  latestInstance.current = instance;
  const presentationStatus = (leaseId: string, status: PluginScreenPresentationStatus) => {
    const active = stream.current;
    if (!instance || latestInstance.current !== instance || !active || active.controller.signal.aborted
      || !lease || lease.leaseId !== leaseId || active.lease !== lease) return;
    if ((status === "ready" || status === "active") && active.source.canContinuePresentation()) {
      if (status === "active") clearTimeout(active.transition);
      if (active.presentation === "off") identity.current.onPresentationChange?.(true);
      active.presentation = status;
      return;
    }
    latestInstance.current = undefined;
    releasePresentation(active);
    pip.change(false, false);
    setManualStart(false);
    setPresentationFailed(status === "failed");
    try {
      if (AppState.currentState !== "active") throw new Error("No inline presentation.");
      active.source.assertCurrent();
    } catch {
      active.controller.abort();
      setDisplay(undefined);
      onClose();
    }
  };
  const picture = usePluginScreenPicture(layout, display?.ratio ?? 1,
    JSON.stringify([lease?.leaseId, display?.geometryRevision, display?.ratio, landscape]));
  const { width, height } = picture;
  const canFollow = lease?.control && ["orientation-portrait", "orientation-landscape"].every(id =>
    lease.buttons.some(button => button.buttonId === id));
  const releaseContacts = () => {
    const active = stream.current;
    if (!active || !touches.current.size) return;
    touches.current.clear();
    send({ event: { case: "release", value: true } });
  };
  useEffect(() => {
    if (!lease?.control) return;
    if (!following || !canFollow || picture.editing) return;
    const direction = landscape ? "orientation-landscape" : "orientation-portrait";
    const pose = lease.leaseId + "/" + direction;
    if (lastDirection.current === pose) return;
    releaseContacts();
    lastDirection.current = pose;
    send({ event: { case: "buttonId", value: direction } });
  }, [lease, display?.geometryRevision, canFollow, following, landscape, picture.editing]);
  const pressButton = (buttonId: string) => {
    if (["rotate-left", "rotate-right", "orientation-portrait", "orientation-landscape"].includes(buttonId)) {
      releaseContacts();
      lastDirection.current = undefined;
      setFollowing(false);
    }
    send({ event: { case: "buttonId", value: buttonId } });
  };
  const touch = (phase: TouchPhase, event: GestureResponderEvent) => {
    if (picture.editing || showSettings || !lease?.control || !lease.maxTouches || !width || !height
      || !stream.current?.frameReady || stream.current.geometryRevision !== display?.geometryRevision) return;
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
  const back = () => {
    if (showSettings) setShowSettings(false);
    else if (picture.editing) picture.done();
    else onClose();
  };
  const choosePicture = (value: "fit" | "fill" | "zoom") => {
    releaseContacts();
    setShowSettings(false);
    picture.change(value);
  };
  return <Modal visible animationType="none" presentationStyle="fullScreen" onRequestClose={back}>
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]} testID="extension.liveScreen">
      <View style={[styles.toolbar, { borderColor: colors.border }]}>
        <View style={styles.heading}>
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: colors.ink }]}>{screen.name}</Text>
          <Text numberOfLines={1} style={{ color: colors.muted }}>{screen.extensionName}</Text>
        </View>
        {lease?.video && !picture.editing && action(zh ? "显示设置" : "Display settings", () => {
          releaseContacts();
          setShowSettings(value => !value);
        })}
        {action(zh ? "完成" : "Done", back)}
      </View>
      {lease?.video && showSettings && <ScrollView style={styles.panel}
        contentContainerStyle={[styles.controls, { borderColor: colors.border }]}>
        {action(zh ? "适应屏幕" : "Fit", () => choosePicture("fit"), picture.value === "fit")}
        {action(zh ? "填满屏幕" : "Fill", () => choosePicture("fill"), picture.value === "fill")}
        {action(zh ? "缩放" : "Zoom", () => choosePicture("zoom"))}
        <Text style={{ color: colors.ink }}>{zh ? "帧率" : "Frame rate"}</Text>
        {action("30 FPS", () => restart(lease.control, { fps: 30 }), settings.fps === 30)}
        {action("60 FPS", () => restart(lease.control, { fps: 60 }), settings.fps === 60)}
        <Text style={{ color: colors.ink }}>{zh ? "画质" : "Quality"}</Text>
        {action(zh ? "自动" : "Auto", () => restart(lease.control, { quality: "auto" }), settings.quality === "auto")}
        {action(zh ? "省流" : "Data saver", () => restart(lease.control, { quality: "saver" }), settings.quality === "saver")}
        {action(zh ? "高清" : "HD", () => restart(lease.control, { quality: "hd" }), settings.quality === "hd")}
        {supportsPresentation && !presentation && action(zh ? "启用画中画" : "Enable Picture in Picture", () => {
          setPresentationFailed(false);
          pip.change(true);
          if (lease.control) restart(false);
          setShowSettings(false);
        })}
      </ScrollView>}
      {presentationFailed && <Text accessibilityRole="alert" style={{ color: colors.ink }}>
        {zh ? "无法启动画中画。可在此继续观看。" : "Picture in Picture is unavailable. Continue watching here."}
      </Text>}
      <View style={styles.viewport} testID="extension.screenViewport" onLayout={event => setLayout(event.nativeEvent.layout)}>
        {display ? <View collapsable={false} testID="extension.screenFrame" onTouchStart={event => touch("down", event)}
          onTouchMove={event => touch("move", event)} onTouchEnd={event => touch("up", event)} onTouchCancel={event => touch("cancel", event)}
          style={{ width, height, position: "absolute", left: picture.left, top: picture.top, overflow: "hidden",
            borderRadius: Math.min(width, height) * display.lease.cornerRadius }}>
          <View pointerEvents="none" style={styles.frame}>
            {presentation && MobilePluginScreenPresentation ? <MobilePluginScreenPresentation key={display.lease.leaseId}
              accessibilityLabel={screen.name} style={styles.frame}
              sample={{ leaseId: display.lease.leaseId, uri: display.uri, start: manualStart }}
              onPresentation={({ nativeEvent }) => presentationStatus(nativeEvent.leaseId, nativeEvent.status)} />
              : <Image accessibilityLabel={screen.name} resizeMode="stretch" source={{ uri: display.uri }} fadeDuration={0} style={styles.frame} />}
          </View>
        </View> : failed ? <View style={styles.failure}>
          <Text accessibilityRole="alert" style={{ color: colors.ink }}>{zh ? "插件屏幕已断开。" : "The plugin screen disconnected."}</Text>
          {action(zh ? "重新连接" : "Reconnect", () => restart(false))}
        </View> : <ActivityIndicator color={colors.accent} accessibilityLabel={zh ? "正在打开屏幕" : "Opening screen"} />}
        {display && picture.editing && <View testID="extension.screenZoom" style={StyleSheet.absoluteFill}
          onTouchStart={picture.move} onTouchMove={picture.move} onTouchEnd={picture.move} onTouchCancel={picture.cancel} />}
      </View>
      {lease && picture.editing && <View style={[styles.controls, { borderColor: colors.border }]}>
        <Text style={{ color: colors.ink }}>{zh ? "双指缩放，拖动平移" : "Pinch to zoom and drag to pan"}</Text>
        {action(zh ? "缩小" : "Zoom out", () => picture.step(-0.5), picture.scale <= MOBILE_LIGHTBOX_MIN_SCALE)}
        <Text style={{ color: colors.ink }}>{Math.round(picture.scale * 100)}%</Text>
        {action(zh ? "放大" : "Zoom in", () => picture.step(0.5), picture.scale >= MOBILE_LIGHTBOX_MAX_SCALE)}
        {action(zh ? "完成缩放" : "Finish zoom", picture.done)}
      </View>}
      {lease && !picture.editing && <ScrollView style={styles.panel} keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.controls, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        {presentation ? <>
          <Text style={{ color: colors.muted }}>{zh ? "离开应用时自动进入画中画，仅可观看" : "Automatic Picture in Picture · View only"}</Text>
          {action(zh ? "立即进入" : "Start now", () => setManualStart(true), manualStart)}
          {action(zh ? "关闭画中画" : "Turn off Picture in Picture", () => {
            latestInstance.current = undefined;
            if (stream.current) releasePresentation(stream.current);
            pip.change(false);
            setManualStart(false);
          })}
        </> : action(lease.control ? (zh ? "结束控制" : "Stop controlling") : (zh ? "控制屏幕" : "Control screen"),
          () => restart(!lease.control))}
        {canFollow && action(zh ? "跟随设备方向" : "Follow device orientation", () => setFollowing(true), following)}
        {lease.control && lease.buttons.map(button => <View key={button.buttonId}>
          {action(button.label, () => pressButton(button.buttonId))}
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
      </ScrollView>}
    </SafeAreaView>
  </Modal>;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  toolbar: { flexDirection: "row", alignItems: "center", gap: 12, padding: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  heading: { flex: 1, minWidth: 0 },
  title: { fontSize: 17, fontWeight: "600" },
  viewport: { flex: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  panel: { flexGrow: 0, maxHeight: "36%" },
  frame: { width: "100%", height: "100%" },
  failure: { alignItems: "center", gap: 10 },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, padding: 8, borderTopWidth: StyleSheet.hairlineWidth },
  keyboard: { flexDirection: "row", flexGrow: 1, minWidth: 180, gap: 8 },
  field: { flex: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control, paddingHorizontal: 10, minHeight: 44 },
  button: { minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control },
  disabled: { opacity: 0.5 }
});
