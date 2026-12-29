import { useCallback, useEffect, useRef, useState } from "react";
import { Text } from "react-native";
import { WebView } from "react-native-webview";
import type { MobileFileHtmlClient } from "./MobileFileHtmlPreview";
import { mobileFileHtmlComplete } from "./mobile-file-html";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobileMarkdownColors } from "./mobile-markdown-rich-html";
import { mobileMessage } from "./mobile-messages";
import { startStaticHtml, staticHtmlInline, type StaticHtmlSnapshot } from "./mobile-static-html";
import { useMobilePreviewResourceLifecycle } from "./use-mobile-preview-resource-lifecycle";
import type { MobileFilePreview } from "./workspace-files";

interface Props {
  readonly preview: Extract<MobileFilePreview, { kind: "text" }>;
  readonly client?: MobileFileHtmlClient;
  readonly locale: MobileSupportedLocale;
  readonly colors: MobileMarkdownColors;
  readonly showSource: () => void;
}

export function MobileStaticHtmlPreview({ preview, client, colors, locale, showSource }: Props) {
  const [owner] = useState(() => client ? client.filesHtmlResourceOwnerKey(preview) : preview.revisionKey);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState<{ token: string; signal: AbortSignal; snapshot?: StaticHtmlSnapshot;
    source: { uri: string } | { baseUrl: string; html: string } }>();
  const work = useRef<AbortController | undefined>(undefined);
  const stop = useCallback(() => { work.current?.abort(); work.current = undefined; }, []);
  const fail = useCallback(() => { stop(); setFailed(true); }, [stop]);
  const lifecycle = useMobilePreviewResourceLifecycle({ ownerKey: owner ?? "", releaseRenderer: stop, reportFailure: fail });
  const { rendererToken: token, rendererMounted, ownsRenderer } = lifecycle;
  const settled = useRef<string | undefined>(undefined);
  const authorized = useCallback(() => !!owner && (!client || client.filesHtmlResourceOwnerKey(preview) === owner), [owner, client, preview]);

  useEffect(() => {
    if (failed || !rendererMounted) return;
    if (!authorized()) { fail(); return; }
    const controller = new AbortController();
    work.current = controller;
    const { signal } = controller;
    const pages = preview.pages;
    if (pages && pages.byteSize === preview.byteSize && preview.startByte === 0n) {
      void startStaticHtml(pages, signal).then(snapshot => {
        if (signal.aborted) return;
        if (!authorized() || !ownsRenderer(token)) { fail(); return; }
        setLoaded({ token, signal, snapshot, source: { uri: snapshot.uri } });
      }).catch(() => { if (!signal.aborted) fail(); });
    } else if (!pages && mobileFileHtmlComplete(preview)) {
      setLoaded({ token, signal, source: { baseUrl: "about:blank", html: staticHtmlInline(preview.text) } });
    } else fail();
    return () => controller.abort();
  }, [authorized, fail, failed, ownsRenderer, preview, rendererMounted, token]);
  useEffect(() => { if (failed) showSource(); }, [failed, showSource]);
  if (failed || !rendererMounted || loaded?.token !== token || loaded.signal.aborted) {
    return <Text accessibilityRole="progressbar" style={{ color: colors.muted }}>{mobileMessage(locale, "files.preview.htmlResourcesLoading")}</Text>;
  }
  const current = () => !loaded.signal.aborted && authorized() && ownsRenderer(token);
  const onError = () => { if (current()) fail(); };
  const lost = () => { if (current()) lifecycle.onRendererProcessLost(token); };
  const { snapshot } = loaded;
  // An unstyled document uses the WebView's default ink and matching canvas.
  return <WebView key={token} source={loaded.source} style={{ flex: 1 }}
    javaScriptEnabled={false} javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
    incognito cacheEnabled={false} domStorageEnabled={false} mixedContentMode="never" mediaCapturePermissionGrantType="deny"
    allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
    sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} originWhitelist={["*"]}
    onShouldStartLoadWithRequest={({ url }) => current() && settled.current !== token
      && (snapshot ? url === snapshot.uri || url === snapshot.documentUrl : url === "about:blank")}
    onLoad={({ nativeEvent }) => {
      if (!current()) return;
      if (snapshot && nativeEvent.url !== snapshot.documentUrl) { fail(); return; }
      settled.current = token;
      lifecycle.onRendererReady(token);
    }}
    onError={onError} onHttpError={onError} onRenderProcessGone={lost} onContentProcessDidTerminate={lost} />;
}
