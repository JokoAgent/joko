import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { AppState } from "./mobile-app-state";
import { allowMobileHtmlNavigation } from "./mobile-file-html";
import { snapshotDocumentAddress } from "./mobile-file-html-snapshot";
import { openShortcutDocument, type ShortcutDocument, type ShortcutTransfer } from "./mobile-task-shortcut-document";
import { formatMobileAttachmentBytes } from "./mobile-attachments";
import { mobileExtensionCardMessages } from "./mobile-extension-card-messages";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { OpenTaskShortcut } from "./use-mobile-task-shortcuts";
import { mobileRadius } from "./mobile-surface-style";

interface Props {
  readonly preview: OpenTaskShortcut;
  readonly locale: MobileSupportedLocale;
  readonly colors: { readonly background: string; readonly border: string; readonly ink: string; readonly muted: string };
  onClose(): void;
  onMinimize(): void;
  onError(message: string): void;
}

export function MobileMinimizedShortcutBar({ title, disabled, onResume, onClose, locale, colors }:
  Pick<Props, "locale" | "colors" | "onClose"> & { title: string; disabled: boolean; onResume(): void }) {
  const resume = locale === "zh-CN" ? "继续 " + title : "Resume " + title;
  const end = locale === "zh-CN" ? "结束预览" : "End preview";
  return <View testID="task.shortcut.minimized" style={[styles.minimized, { backgroundColor: colors.background, borderColor: colors.border }]}>
    <Pressable accessibilityRole="button" accessibilityLabel={resume} accessibilityState={{ disabled }} disabled={disabled}
      onPress={onResume} style={[styles.fill, styles.barAction]}>
      <Text style={{ color: disabled ? colors.muted : colors.ink }} numberOfLines={1}>{resume}</Text>
    </Pressable>
    <Pressable accessibilityRole="button" accessibilityLabel={end} onPress={onClose} style={styles.barAction}>
      <Text style={{ color: colors.ink }}>{end}</Text>
    </Pressable>
  </View>;
}

// Keep the same document while covered. Pause animation frames and playing
// media, and let the page suspend any other work through its visibility event.
const visibility = '<meta name="viewport" content="width=device-width, initial-scale=1"><script>(() => {' +
  'let visible=false, sequence=0; const frames=new Map(), playing=new Set();' +
  'const schedule=requestAnimationFrame.bind(window), cancel=cancelAnimationFrame.bind(window);' +
  'function queue(id,entry){entry.handle=schedule(t=>{if(visible&&frames.delete(id))entry.fn(t)})}' +
  'window.requestAnimationFrame=fn=>{const id=++sequence,entry={fn};frames.set(id,entry);if(visible)queue(id,entry);return id};' +
  'window.cancelAnimationFrame=id=>{const entry=frames.get(id);if(entry){cancel(entry.handle);frames.delete(id)}};' +
  'function pause(media){if(!media.paused){playing.add(media);media.pause()}}' +
  'document.addEventListener("play",event=>{if(!visible&&event.target instanceof HTMLMediaElement)pause(event.target)},true);' +
  'Object.defineProperty(window,"__jokoShortcutVisible",{value:next=>{' +
  'if(next===visible)return;visible=next;' +
  'if(next){frames.forEach((v,k)=>queue(k,v));for(const media of playing)if(media.isConnected)media.play().catch(()=>{});playing.clear()}' +
  'else{frames.forEach(v=>cancel(v.handle));document.querySelectorAll("audio,video").forEach(pause)}' +
  'window.dispatchEvent(new CustomEvent("joko:visibility",{detail:{visible}}));}});})();</script>';

export function MobileTaskShortcutPreview(props: Props) {
  const { preview: { access, item, minimized }, locale, colors } = props;
  const [document, setDocument] = useState<ShortcutDocument>();
  const [missing, setMissing] = useState<string>();
  const [transfer, setTransfer] = useState<ShortcutTransfer>();
  const [covered, setCovered] = useState(false);
  const [played, setPlayed] = useState(false);
  const snapshot = useRef<AbortController | undefined>(undefined);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [confirmed, setConfirmed] = useState(false);
  const [renderer, setRenderer] = useState({ id: 0, failed: false });
  const latest = useRef(renderer);
  const web = useRef<WebView>(null), loaded = useRef(false), revision = useRef("");
  const current = useRef(props);
  current.current = props;
  const copy = mobileExtensionCardMessages(locale);
  const active = foreground && !minimized && confirmed;
  const visiblePage = active && !covered;
  const showing = useRef(visiblePage);
  showing.current = visiblePage;
  const owner = useRef(true);
  const visible = (value: boolean) => web.current?.injectJavaScript("window.__jokoShortcutVisible?.(" + value + ");true;");
  const retire = (failed: boolean) => {
    if (!owner.current) return;
    owner.current = false;
    snapshot.current?.abort();
    visible(false);
    current.current.onClose();
    if (failed && !current.current.preview.minimized) current.current.onError(copy.actionUnconfirmed);
  };
  const ownsRenderer = () => owner.current && latest.current === renderer;
  const replaceRenderer = (failed: boolean) => {
    if (!ownsRenderer()) return;
    if (!access.current()) { retire(true); return; }
    // Retire this WebView and its private server together. Keep the click
    // and pinned revision so a fresh read cannot silently switch content.
    latest.current = { id: renderer.id + 1, failed };
    loaded.current = false;
    snapshot.current?.abort();
    snapshot.current = undefined;
    setDocument(undefined);
    setMissing(undefined);
    setTransfer(undefined);
    setCovered(false);
    setPlayed(false);
    setConfirmed(false);
    setRenderer(latest.current);
  };
  const reclaim = () => replaceRenderer(!current.current.preview.minimized);
  const reload = () => {
    if (!ownsRenderer() || current.current.preview.minimized || AppState.currentState !== "active") return;
    if (loaded.current) visible(false);
    replaceRenderer(false);
  };
  useLayoutEffect(() => {
    owner.current = true;
    const subscription = AppState.addEventListener("change", value => {
      if (value !== "active") { visible(false); setConfirmed(false); }
      setForeground(value === "active");
    });
    return () => { subscription.remove(); owner.current = false; snapshot.current?.abort(); };
  }, []);
  useLayoutEffect(() => { if (loaded.current) visible(visiblePage); }, [visiblePage]);
  useEffect(() => {
    if (!foreground || minimized) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (covered && played) setCovered(false); else retire(false);
      return true;
    });
    return () => subscription.remove();
  }, [foreground, minimized, covered, played]);
  useEffect(() => {
    if (!foreground) return;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const live = () => !controller.signal.aborted && ownsRenderer() && AppState.currentState === "active";
    const poll = async () => {
      try {
        const needsDocument = !snapshot.current && !renderer.failed;
        const response = await access.poll(needsDocument ? "" : revision.current, controller.signal);
        if (!live()) return;
        if (!access.current() || !response.active || revision.current && response.revision !== revision.current) {
          retire(true); return;
        }
        if (response.revision && needsDocument) {
          const resource = new AbortController();
          const cancel = () => resource.abort();
          controller.signal.addEventListener("abort", cancel, { once: true });
          let prepared: ShortcutDocument;
          try {
            prepared = await openShortcutDocument(access, response, locale, visibility, resource.signal,
              () => { if (!resource.signal.aborted) retire(true); }, {
                progress(value) {
                  if (!resource.signal.aborted && ownsRenderer() && !loaded.current && access.current()) setTransfer(value);
                },
                missing(filename) {
                  if (!resource.signal.aborted && ownsRenderer()) setMissing(previous => previous ?? filename);
                }
              });
            if (!live() || resource.signal.aborted || !access.current()) { resource.abort(); return; }
          } catch (error) { resource.abort(); throw error; }
          finally { controller.signal.removeEventListener("abort", cancel); }
          snapshot.current = resource;
          revision.current = response.revision;
          setCovered(!!prepared.game);
          setDocument(prepared);
        }
        setConfirmed(!minimized && !renderer.failed);
        timer = setTimeout(() => { void poll(); }, !revision.current ? 750 : minimized ? 8_000 : 3_000);
      } catch { if (live()) retire(true); }
    };
    queueMicrotask(() => { if (live()) void poll(); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [access, foreground, minimized, renderer]);
  const source = document?.source, game = document?.game;
  const uri = source && "uri" in source ? source.uri : undefined;
  const zh = locale === "zh-CN";
  const hidden = minimized || !foreground;
  const button = (label: string, press: () => void) => <Pressable key={label} accessibilityRole="button" accessibilityLabel={label}
    onPress={press} style={[styles.action, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{label}</Text></Pressable>;
  return <View style={[StyleSheet.absoluteFill, styles.root, { backgroundColor: colors.background }, hidden && styles.hidden]}
    accessibilityViewIsModal={!hidden} accessibilityElementsHidden={hidden} importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
    pointerEvents={hidden ? "none" : "auto"} testID="task.shortcut.preview">
    <View style={[styles.header, { borderColor: colors.border }]}>
      <View style={styles.fill}>
        <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>{game?.title || item.label}</Text>
        {!!document?.extensionName && <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>{document.extensionName}</Text>}
      </View>
      {game && !covered && button(zh ? "玩法" : "Guide", () => {
        if (active && access.current()) setCovered(true);
      })}
      {document && button(zh ? "重新载入" : "Reload", () => { if (active) reload(); })}
      {document?.immersive && button(locale === "zh-CN" ? "最小化" : "Minimize", () => {
        if (active && access.current()) { setConfirmed(false); current.current.onMinimize(); }
      })}
      {button(copy.close, () => retire(false))}
    </View>
    {active && missing && <View style={[styles.header, { borderColor: colors.border }]}>
      <Text accessibilityLiveRegion="polite" style={[styles.fill, { color: colors.ink }]} numberOfLines={3}>
        {zh ? "无法加载 " + missing : "Could not load " + missing}
      </Text>
      {button(zh ? "重试" : "Retry", reload)}
      {button(zh ? "关闭提示" : "Dismiss", () => setMissing(undefined))}
    </View>}
    <View style={styles.fill}>
      <View style={styles.fill} accessibilityElementsHidden={covered} importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
        pointerEvents={covered ? "none" : "auto"}>
      {source && <WebView ref={web} key={renderer.id} source={source} originWhitelist={["*"]} style={styles.fill}
        javaScriptEnabled javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
        mediaCapturePermissionGrantType="deny" mediaPlaybackRequiresUserAction geolocationEnabled={false}
        sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} domStorageEnabled={false} incognito cacheEnabled={false}
        onShouldStartLoadWithRequest={request => ownsRenderer() && access.current() && (uri
          ? !loaded.current && request.url === uri || snapshotDocumentAddress(request.url, uri) !== undefined
          : allowMobileHtmlNavigation(request.url, loaded.current))}
        onLoadEnd={() => {
          if (!ownsRenderer() || !access.current()) return;
          loaded.current = true;
          setTransfer(undefined);
          visible(showing.current && AppState.currentState === "active");
        }}
        onError={() => replaceRenderer(true)} onContentProcessDidTerminate={reclaim} onRenderProcessGone={reclaim} />}
      </View>
      {game && covered && <ScrollView style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]}
        contentContainerStyle={styles.guide} testID="task.shortcut.game">
        {game.poster && <Image source={{ uri: game.poster }} style={styles.poster} resizeMode="contain" />}
        <Text style={[styles.heading, { color: colors.ink }]}>{game.title || item.label}</Text>
        {!!game.author && <Text style={{ color: colors.muted }}>{game.author}</Text>}
        {!!game.tags && <Text style={{ color: colors.muted }}>{game.tags}</Text>}
        {!!game.description && <Text style={{ color: colors.ink }}>{game.description}</Text>}
        {!!game.instructions && <>
          <Text style={[styles.title, { color: colors.ink }]}>{zh ? "玩法说明" : "How to play"}</Text>
          <Text style={{ color: colors.ink }}>{game.instructions}</Text>
        </>}
        {button(played ? zh ? "继续" : "Resume" : zh ? "开始" : "Start", () => {
          if (active && access.current()) { setPlayed(true); setCovered(false); }
        })}
      </ScrollView>}
      {renderer.failed ? <View style={[StyleSheet.absoluteFill, styles.waiting, { backgroundColor: colors.background }]}>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.ink }}>
          {zh ? "无法显示插件预览。" : "Could not display the plugin preview."}
        </Text>
        {button(zh ? "重新载入" : "Reload", reload)}
      </View> : (!document || !confirmed) && <View style={[StyleSheet.absoluteFill, styles.waiting, { backgroundColor: colors.background }]}>
        <ActivityIndicator color={colors.muted} />
        <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{locale === "zh-CN" ? "正在打开插件预览…" : "Opening plugin preview…"}</Text>
      </View>}
      {transfer && !missing && !hidden && <View pointerEvents="none" style={[styles.transfer, { backgroundColor: colors.background }]}>
        <Text accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: transfer.total, now: transfer.loaded }}
          numberOfLines={1} style={[styles.caption, { color: colors.muted }]}>
          {Math.floor(transfer.loaded * 100 / transfer.total)}%
          {transfer.bytesPerSecond !== undefined && " · " + formatMobileAttachmentBytes(transfer.bytesPerSecond) + "/s"}
          {" · " + formatMobileAttachmentBytes(transfer.loaded) + " / " + formatMobileAttachmentBytes(transfer.total)}
        </Text>
      </View>}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  root: { zIndex: 30 },
  fill: { flex: 1, minWidth: 0 },
  hidden: { opacity: 0 },
  minimized: { flexDirection: "row", marginHorizontal: 12, marginBottom: 4, borderRadius: mobileRadius.control,
    borderWidth: StyleSheet.hairlineWidth },
  barAction: { paddingHorizontal: 10, minHeight: 44, justifyContent: "center" },
  header: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 15, fontWeight: "600" },
  caption: { fontSize: 12 },
  transfer: { position: "absolute", bottom: 8, alignSelf: "center", maxWidth: "95%", paddingHorizontal: 8, paddingVertical: 4, borderRadius: mobileRadius.control },
  guide: { padding: 18, gap: 12 },
  heading: { fontSize: 20, fontWeight: "600" },
  poster: { width: "100%", aspectRatio: 16 / 9, borderRadius: mobileRadius.control },
  action: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8,
    borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth },
  waiting: { gap: 10, alignItems: "center", justifyContent: "center" }
});
