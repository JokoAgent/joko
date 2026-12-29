import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { AppState } from "./mobile-app-state";
import { allowMobileHtmlNavigation } from "./mobile-file-html";
import { snapshotDocumentAddress } from "./mobile-file-html-snapshot";
import { openShortcutDocument, type ShortcutDocument } from "./mobile-task-shortcut-document";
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
  const [covered, setCovered] = useState(false);
  const [played, setPlayed] = useState(false);
  const snapshot = useRef<AbortController | undefined>(undefined);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [confirmed, setConfirmed] = useState(false);
  const [reload, setReload] = useState(0);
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
    const live = () => !controller.signal.aborted && owner.current && AppState.currentState === "active";
    const poll = async () => {
      try {
        const response = await access.poll(revision.current, controller.signal);
        if (!live()) return;
        if (!access.current() || !response.active || revision.current && response.revision !== revision.current) {
          retire(true); return;
        }
        if (response.revision && !revision.current) {
          const resource = new AbortController();
          const cancel = () => resource.abort();
          controller.signal.addEventListener("abort", cancel, { once: true });
          let prepared: ShortcutDocument;
          try {
            prepared = await openShortcutDocument(access, response, locale, visibility, resource.signal,
              () => { if (!resource.signal.aborted) retire(true); });
            if (!live() || resource.signal.aborted || !access.current()) { resource.abort(); return; }
          } catch (error) { resource.abort(); throw error; }
          finally { controller.signal.removeEventListener("abort", cancel); }
          snapshot.current = resource;
          revision.current = response.revision;
          setCovered(!!prepared.game);
          setDocument(prepared);
        }
        setConfirmed(!minimized);
        timer = setTimeout(() => { void poll(); }, !revision.current ? 750 : minimized ? 8_000 : 3_000);
      } catch { if (live()) retire(true); }
    };
    queueMicrotask(() => { if (live()) void poll(); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [access, foreground, minimized]);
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
      {document && button(locale === "zh-CN" ? "重新载入" : "Reload", () => {
        if (!active || !access.current()) return;
        visible(false); loaded.current = false;
        if (uri) web.current?.reload(); else setReload(value => value + 1);
      })}
      {document?.immersive && button(locale === "zh-CN" ? "最小化" : "Minimize", () => {
        if (active && access.current()) { setConfirmed(false); current.current.onMinimize(); }
      })}
      {button(copy.close, () => retire(false))}
    </View>
    <View style={styles.fill}>
      <View style={styles.fill} accessibilityElementsHidden={covered} importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
        pointerEvents={covered ? "none" : "auto"}>
      {source && <WebView ref={web} key={reload} source={source} originWhitelist={["*"]} style={styles.fill}
        javaScriptEnabled javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
        mediaCapturePermissionGrantType="deny" mediaPlaybackRequiresUserAction geolocationEnabled={false}
        sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} domStorageEnabled={false} incognito cacheEnabled={false}
        onShouldStartLoadWithRequest={request => owner.current && access.current() && (uri
          ? !loaded.current && request.url === uri || snapshotDocumentAddress(request.url, uri) !== undefined
          : allowMobileHtmlNavigation(request.url, loaded.current))}
        onLoadEnd={() => { loaded.current = true; visible(showing.current && AppState.currentState === "active"); }}
        onError={() => retire(true)} onContentProcessDidTerminate={() => retire(true)} onRenderProcessGone={() => retire(true)} />}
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
      {(!document || !confirmed) && <View style={[StyleSheet.absoluteFill, styles.waiting, { backgroundColor: colors.background }]}>
        <ActivityIndicator color={colors.muted} />
        <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{locale === "zh-CN" ? "正在打开插件预览…" : "Opening plugin preview…"}</Text>
      </View>}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  root: { zIndex: 30 },
  fill: { flex: 1, minWidth: 0 },
  hidden: { opacity: 0 },
  header: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 15, fontWeight: "600" },
  caption: { fontSize: 12 },
  guide: { padding: 18, gap: 12 },
  heading: { fontSize: 20, fontWeight: "600" },
  poster: { width: "100%", aspectRatio: 16 / 9, borderRadius: mobileRadius.control },
  action: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8,
    borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth },
  waiting: { gap: 10, alignItems: "center", justifyContent: "center" }
});
