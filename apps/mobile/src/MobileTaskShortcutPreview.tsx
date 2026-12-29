import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Pressable, StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { AppState } from "./mobile-app-state";
import { allowMobileHtmlNavigation, withHtmlPreviewCsp } from "./mobile-file-html";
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
interface Document { readonly revision: string; readonly extensionName: string; readonly html: string; readonly immersive: boolean }

// Keep the same document while covered. Pause animation frames and playing
// media, and let the page suspend any other work through its visibility event.
const visibility = '<meta name="viewport" content="width=device-width, initial-scale=1"><script>(() => {' +
  'let visible=true, sequence=0; const frames=new Map(), playing=new Set();' +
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
  const [document, setDocument] = useState<Document>();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [confirmed, setConfirmed] = useState(false);
  const [reload, setReload] = useState(0);
  const web = useRef<WebView>(null), loaded = useRef(false), revision = useRef("");
  const current = useRef(props);
  current.current = props;
  const copy = mobileExtensionCardMessages(locale);
  const active = foreground && !minimized && confirmed;
  const showing = useRef(active);
  showing.current = active;
  const owner = useRef(true);
  const visible = (value: boolean) => web.current?.injectJavaScript("window.__jokoShortcutVisible?.(" + value + ");true;");
  const retire = (failed: boolean) => {
    if (!owner.current) return;
    owner.current = false;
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
    return () => { subscription.remove(); owner.current = false; };
  }, []);
  useLayoutEffect(() => { if (loaded.current) visible(active); }, [active]);
  useEffect(() => {
    if (!foreground || minimized) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { retire(false); return true; });
    return () => subscription.remove();
  }, [foreground, minimized]);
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
          if (!/^[a-f0-9]{64}$/u.test(response.revision) || !response.html || response.html.length > 1024 * 1024
            || new TextEncoder().encode(response.html).length > 1024 * 1024) { retire(true); return; }
          const { extensionName, html, immersive } = response;
          revision.current = response.revision;
          setDocument({ extensionName, html, immersive, revision: response.revision });
        }
        setConfirmed(!minimized);
        timer = setTimeout(() => { void poll(); }, !revision.current ? 750 : minimized ? 8_000 : 3_000);
      } catch { if (live()) retire(true); }
    };
    queueMicrotask(() => { if (live()) void poll(); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [access, foreground, minimized]);
  const source = useMemo(() => document ? { baseUrl: "about:blank", html: withHtmlPreviewCsp(visibility + document.html) } : undefined, [document]);
  const hidden = minimized || !foreground;
  const button = (label: string, press: () => void) => <Pressable key={label} accessibilityRole="button" accessibilityLabel={label}
    onPress={press} style={[styles.action, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{label}</Text></Pressable>;
  return <View style={[StyleSheet.absoluteFill, styles.root, { backgroundColor: colors.background }, hidden && styles.hidden]}
    accessibilityViewIsModal={!hidden} accessibilityElementsHidden={hidden} importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
    pointerEvents={hidden ? "none" : "auto"} testID="task.shortcut.preview">
    <View style={[styles.header, { borderColor: colors.border }]}>
      <View style={styles.fill}>
        <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>{item.label}</Text>
        {!!document?.extensionName && <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>{document.extensionName}</Text>}
      </View>
      {document && button(locale === "zh-CN" ? "重新载入" : "Reload", () => {
        if (!active || !access.current()) return;
        visible(false); loaded.current = false; setReload(value => value + 1);
      })}
      {document?.immersive && button(locale === "zh-CN" ? "最小化" : "Minimize", () => {
        if (active && access.current()) { setConfirmed(false); current.current.onMinimize(); }
      })}
      {button(copy.close, () => retire(false))}
    </View>
    <View style={styles.fill}>
      {source && <WebView ref={web} key={reload} source={source} originWhitelist={["*"]} style={styles.fill}
        javaScriptEnabled javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
        mediaCapturePermissionGrantType="deny" mediaPlaybackRequiresUserAction geolocationEnabled={false}
        sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} domStorageEnabled={false} incognito cacheEnabled={false}
        onShouldStartLoadWithRequest={request => owner.current && access.current() && allowMobileHtmlNavigation(request.url, loaded.current)}
        onLoadEnd={() => { loaded.current = true; visible(showing.current && AppState.currentState === "active"); }}
        onError={() => retire(true)} onContentProcessDidTerminate={() => retire(true)} onRenderProcessGone={() => retire(true)} />}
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
  action: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8,
    borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth },
  waiting: { gap: 10, alignItems: "center", justifyContent: "center" }
});
