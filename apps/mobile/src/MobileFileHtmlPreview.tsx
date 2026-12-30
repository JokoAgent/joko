import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Share, StyleSheet, Text, TextInput, View } from "react-native";
import { AppState } from "./mobile-app-state";
import { WebView } from "react-native-webview";
import type { WebViewNavigation } from "react-native-webview/lib/WebViewTypes";
import type { MobileClient } from "./mobile-client";
import type { MobileFilePreview } from "./workspace-files";
import { workspaceParentPath } from "./workspace-files";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobileMarkdownColors } from "./mobile-markdown-rich-html";
import { mobileMessage } from "./mobile-messages";
import type { MobileFilesClipboard } from "./mobile-files-clipboard";
import { allowMobileHtmlNavigation, allowMobileHtmlWebsiteNavigation, isMobileHtmlDocumentPath, mobileFileHtmlComplete,
  mobileHtmlWebsiteAddress, withHtmlPreviewCsp } from "./mobile-file-html";
import { collectHtmlLocalResourceRefs, planHtmlResourceFetches } from "./mobile-file-html-resources";
import type { MobileFileHtmlDescriptor } from "./mobile-file-html-reader";
import { snapshotDocumentAddress } from "./mobile-file-html-snapshot";
import { useMobilePreviewResourceLifecycle } from "./use-mobile-preview-resource-lifecycle";
import { mobileRadius } from "./mobile-surface-style";

export type MobileFileHtmlClient = Pick<MobileClient, "filesHtmlResourceOwnerKey" | "prepareFilesHtmlResources" | "prepareFilesHtmlSnapshot"
  | "assertFilesHtmlResourcesCurrent" | "releaseFilesHtmlResources" | "subscribe">;
export interface MobileWorkspaceBrowser { readonly clipboard: MobileFilesClipboard }
interface Props {
  readonly preview: Extract<MobileFilePreview, { kind: "text" }>;
  readonly client?: MobileFileHtmlClient; readonly colors: MobileMarkdownColors; readonly locale: MobileSupportedLocale;
  readonly workspaceBrowser?: MobileWorkspaceBrowser; readonly actionsDisabled?: boolean;
  readonly onWebsiteChange?: (active: boolean) => void;
}

interface WebsiteVisit {
  readonly url: string;
  readonly owner: string;
  readonly closed: Promise<void>;
}

export function MobileFileHtmlPreview({ preview, client, colors, locale, workspaceBrowser, actionsDisabled, onWebsiteChange }: Props) {
  const sourcePath = workspaceBrowser && client && preview.workspaceEntry && isMobileHtmlDocumentPath(preview.workspaceEntry.relativePath)
    ? preview.workspaceEntry.relativePath : undefined;
  const complete = !!sourcePath && preview.pages?.byteSize === preview.byteSize && preview.startByte === 0n || mobileFileHtmlComplete(preview);
  const web = useRef<WebView>(null);
  const returnPath = useRef<{ preview: Props["preview"]; owner: string; href: string } | undefined>(undefined);
  const [navigation, setNavigation] = useState<{ address: string; back: boolean; forward: boolean }>();
  const [reload, setReload] = useState(0);
  const [website, setWebsite] = useState<WebsiteVisit>();
  const currentWebsite = useRef(website); currentWebsite.current = website;
  useLayoutEffect(() => { onWebsiteChange?.(!!website); }, [onWebsiteChange, website]);
  const plan = useMemo(() => planHtmlResourceFetches(sourcePath ? [] : collectHtmlLocalResourceRefs(preview.text,
    preview.workspaceEntry ? workspaceParentPath(preview.workspaceEntry.relativePath) : "")), [preview, sourcePath]);
  const [loaded, setLoaded] = useState<{ token: string; descriptor: MobileFileHtmlDescriptor }>();
  const [failed, setFailed] = useState(false);
  const alive = useRef(true); const current = useRef(preview); current.current = preview;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const work = useRef<{ controller: AbortController; descriptor?: MobileFileHtmlDescriptor; resume?: string } | undefined>(undefined);
  const stop = useCallback(() => {
    work.current?.controller.abort(); if (work.current?.descriptor) client?.releaseFilesHtmlResources(work.current.descriptor.leaseId);
    work.current = undefined; setLoaded(undefined); setNavigation(undefined);
  }, [client]);
  const lifecycle = useMobilePreviewResourceLifecycle({ ownerKey: JSON.stringify([preview.sourceLabel, preview.revisionKey, sourcePath, reload, website !== undefined]),
    releaseRenderer: stop, reportFailure: useCallback(() => setFailed(true), []) });
  const token = lifecycle.rendererToken;
  const prepared = loaded?.token === token ? loaded.descriptor : undefined;
  const ownsPreview = () => alive.current && current.current === preview && AppState.currentState === "active"
    && (!client || !!client.filesHtmlResourceOwnerKey(preview));
  const ownsRenderer = () => ownsPreview() && lifecycle.ownsRenderer(token) && (!sourcePath || !!prepared && work.current?.descriptor === prepared);
  useEffect(() => {
    if (website || !complete || !client || !lifecycle.rendererMounted) return;
    const owner = client.filesHtmlResourceOwnerKey(preview);
    if (!owner) { setFailed(true); return; }
    const resume = returnPath.current;
    const request = { controller: new AbortController(), descriptor: undefined as MobileFileHtmlDescriptor | undefined,
      resume: resume?.preview === preview && resume.owner === owner ? resume.href : undefined }; work.current = request;
    const unsubscribe = client.subscribe(() => {
      if (client.filesHtmlResourceOwnerKey(preview) !== owner) { stop(); if (alive.current) setFailed(true); }
      else if (request.descriptor) { try { client.assertFilesHtmlResourcesCurrent(request.descriptor.leaseId); }
        catch { stop(); if (alive.current) setFailed(true); } }
    });
    const fail = () => { if (work.current === request) { stop(); if (alive.current) setFailed(true); } };
    const preparing = sourcePath ? client.prepareFilesHtmlSnapshot(preview, request.controller.signal, fail)
      : client.prepareFilesHtmlResources(preview, request.controller.signal);
    void preparing.then((result) => {
      if (work.current !== request || request.controller.signal.aborted || current.current !== preview || AppState.currentState !== "active") {
        client.releaseFilesHtmlResources(result.leaseId); return;
      }
      try { client.assertFilesHtmlResourcesCurrent(result.leaseId); } catch { client.releaseFilesHtmlResources(result.leaseId); stop(); setFailed(true); return; }
      request.descriptor = result; setLoaded({ token, descriptor: result });
    }).catch(fail);
    return () => { unsubscribe(); stop(); };
  }, [client, complete, lifecycle.rendererMounted, preview, sourcePath, stop, token, website]);
  useEffect(() => {
    if (!website || !client) return;
    const check = () => {
      if (client.filesHtmlResourceOwnerKey(preview) !== website.owner) setWebsite(undefined);
    };
    const unsubscribe = client.subscribe(check);
    check();
    return unsubscribe;
  }, [client, preview, website]);
  const snapshotUrl = prepared?.snapshot?.uri;
  const rawHtml = sourcePath ? undefined : !plan.targets.length ? preview.text : prepared?.html ?? (!client ? preview.text : undefined);
  const html = useMemo(() => rawHtml === undefined ? undefined : withHtmlPreviewCsp(rawHtml), [rawHtml]);
  // Keep the bootstrap stable as navigation updates the native address field.
  const webSource = useMemo(() => snapshotUrl ? { uri: snapshotUrl } : html === undefined ? undefined
    : { baseUrl: "about:blank", html }, [snapshotUrl, html]);
  const documentState = useRef({ html, token, settled: false });
  if (documentState.current.html !== html || documentState.current.token !== token) documentState.current = { html, token, settled: false };
  if (!complete) return <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "files.preview.htmlCompleteRequired")}</Text>;
  if (website && workspaceBrowser) {
    return <MobileHtmlWebsitePreview visit={website} clipboard={workspaceBrowser.clipboard} colors={colors} locale={locale} disabled={actionsDisabled}
      mounted={lifecycle.rendererMounted && ownsPreview() && client?.filesHtmlResourceOwnerKey(preview) === website.owner}
      ownsSurface={() => currentWebsite.current === website && ownsPreview() && lifecycle.ownsRenderer(token)
        && client?.filesHtmlResourceOwnerKey(preview) === website.owner}
      onReady={() => lifecycle.onRendererReady(token)} onReturn={() => {
        currentWebsite.current = undefined; setFailed(false); setWebsite(undefined);
      }} />;
  }
  const failedCount = prepared?.failed ?? (!client ? plan.targets.length : 0);
  const skippedCount = (prepared?.overLimit ?? plan.skipped) + (prepared?.overBudget ?? 0);
  const address = navigation?.address ?? sourcePath ?? "";
  return <View style={styles.fill}>
    {sourcePath && <MobileHtmlBrowserControls address={address} colors={colors} locale={locale}
      disabled={actionsDisabled || lifecycle.phase === "suspended"} addressDisabled={!snapshotUrl}
      onBack={navigation?.back ? () => { if (ownsRenderer()) web.current?.goBack(); } : undefined}
      onForward={navigation?.forward ? () => { if (ownsRenderer()) web.current?.goForward(); } : undefined}
      onReload={() => {
        if (!ownsPreview()) return;
        if (snapshotUrl && ownsRenderer()) { web.current?.reload(); return; }
        stop(); setFailed(false); setReload((value) => value + 1);
      }}
      onNavigate={(input) => {
        if (!ownsPreview() || actionsDisabled) return false;
        if (input.trim() === address) return true;
        const url = mobileHtmlWebsiteAddress(input);
        const owner = client?.filesHtmlResourceOwnerKey(preview);
        if (!url || !owner || !prepared?.snapshot || !ownsRenderer()) return false;
        // Aborting revokes reads synchronously. Wait for the same native close
        // before letting a separate, untrusted website load in another WebView.
        stop();
        setFailed(false);
        setWebsite({ url, owner, closed: prepared.snapshot.close() });
        return true;
      }} />}
    {failed ? <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "files.preview.renderFailed")}</Text>
      : !lifecycle.rendererMounted ? <View style={styles.fill} />
      : webSource === undefined ? <Text accessibilityRole="progressbar" style={[styles.notice, { color: colors.muted }]}>{mobileMessage(locale, "files.preview.htmlResourcesLoading")}</Text>
      : <>
    {failedCount > 0 && <Text accessibilityRole="alert" style={[styles.notice, { color: colors.muted }]}>{mobileMessage(locale, "files.preview.htmlResourcesFailed", { count: failedCount })}</Text>}
    {skippedCount > 0 && <Text accessibilityRole="alert" style={[styles.notice, { color: colors.muted }]}>{mobileMessage(locale, "files.preview.htmlResourcesLimit", { count: skippedCount })}</Text>}
    <WebView key={token} ref={web} source={webSource} originWhitelist={["*"]} style={styles.fill}
      scrollEnabled javaScriptEnabled javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
      allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false} mediaCapturePermissionGrantType="deny"
      sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} domStorageEnabled={false} incognito cacheEnabled={false}
      onShouldStartLoadWithRequest={(request) => ownsRenderer() && (snapshotUrl
        ? !documentState.current.settled && request.url === snapshotUrl || snapshotDocumentAddress(request.url, snapshotUrl) !== undefined
        : allowMobileHtmlNavigation(request.url ?? "", documentState.current.settled))}
      onNavigationStateChange={state => {
        if (!snapshotUrl || !ownsRenderer() || !sourcePath) return;
        const path = snapshotDocumentAddress(state.url, snapshotUrl);
        if (!path) return;
        const target = new URL(state.url);
        const owner = client?.filesHtmlResourceOwnerKey(preview);
        if (owner && !work.current?.resume) returnPath.current = { preview, owner, href: target.pathname + target.search + target.hash };
        const base = workspaceParentPath(sourcePath);
        setNavigation({ address: base ? base + "/" + path : path, back: state.canGoBack, forward: state.canGoForward });
      }}
      onHttpError={event => {
        if (snapshotUrl && ownsRenderer() && (event.nativeEvent.url === snapshotUrl || snapshotDocumentAddress(event.nativeEvent.url, snapshotUrl))) {
          stop(); setFailed(true);
        }
      }}
      onLoadEnd={event => {
        if (!ownsRenderer()) return;
        documentState.current.settled = true;
        const request = work.current;
        if (snapshotUrl && request?.resume) {
          // A separate website never shares the private server. Restore only
          // the relative document under the freshly authenticated origin.
          const target = new URL(snapshotUrl).origin + request.resume;
          request.resume = undefined;
          if (target !== event.nativeEvent.url && web.current && snapshotDocumentAddress(target, snapshotUrl)) {
            web.current.injectJavaScript("location.replace(" + JSON.stringify(target) + ");true;");
            return;
          }
        }
        lifecycle.onRendererReady(token);
      }}
      onError={() => { if (ownsRenderer()) { stop(); setFailed(true); } }}
      onContentProcessDidTerminate={() => { if (ownsRenderer()) lifecycle.onRendererProcessLost(token); }}
      onRenderProcessGone={() => { if (ownsRenderer()) lifecycle.onRendererProcessLost(token); }} />
    </>}
  </View>;
}

type BrowserColors = { readonly colors: MobileMarkdownColors; readonly locale: MobileSupportedLocale };

function MobileHtmlWebsitePreview({ visit, clipboard, colors, locale, ownsSurface, mounted, disabled, onReady, onReturn }: BrowserColors & MobileWorkspaceBrowser & {
  readonly visit: WebsiteVisit; readonly mounted: boolean; readonly disabled?: boolean;
  ownsSurface(): boolean; onReady(): void; onReturn(): void;
}) {
  const web = useRef<WebView>(null);
  const [closure, setClosure] = useState<"closing" | "ready" | "failed">("closing");
  const [source, setSource] = useState({ uri: visit.url });
  const [navigation, setNavigation] = useState<WebViewNavigation>();
  const [failed, setFailed] = useState(false);
  const pending = useRef<{ uri: string; previousUrl: string } | undefined>(undefined);
  const address = navigation?.url ?? source.uri;
  const [notice, setNotice] = useState<string>();
  const [sharing, setSharing] = useState(false);
  const sharingNow = useRef(false);
  const page = useMemo(() => ({ address }), [address, mounted]);
  const currentPage = useRef(page); currentPage.current = page;
  const ownsPage = () => currentPage.current === page && ownsSurface();
  useEffect(() => {
    let active = true;
    void visit.closed.then(() => { if (active) setClosure("ready"); }, () => { if (active) setClosure("failed"); });
    return () => { active = false; };
  }, [visit]);
  useEffect(() => { setNotice(undefined); }, [page]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 2500);
    return () => clearTimeout(timer);
  }, [notice]);
  const copy = async () => {
    if (disabled || !ownsPage()) return;
    const result = await clipboard.copy({ kind: "website-address", text: address, assertCurrent() {
      if (!ownsPage()) throw new Error("The website address changed.");
    } });
    if (result === "retired" || !ownsPage()) return;
    setNotice(mobileMessage(locale, result === "copied" ? "files.preview.browserCopiedAddress"
      : result === "busy" ? "files.presentation.copyBusy" : result === "unknown" ? "files.presentation.copyUnknown" : "files.presentation.copyFailed"));
  };
  const share = async () => {
    if (disabled || sharingNow.current || !ownsPage()) return;
    sharingNow.current = true;
    setSharing(true);
    try { await Share.share(Platform.OS === "ios" ? { url: address } : { message: address }); }
    catch { if (ownsPage()) setNotice(mobileMessage(locale, "files.preview.browserShareFailed")); }
    finally { sharingNow.current = false; setSharing(false); }
  };
  const reloadPage = () => {
    if (!ownsSurface()) return;
    if (failed) { setNavigation(undefined); setSource({ uri: address }); }
    else web.current?.reload();
    setFailed(false);
  };
  const fail = () => { if (ownsSurface()) setFailed(true); };
  const leave = () => { if (ownsSurface()) onReturn(); };
  return <View style={styles.fill}>
    {closure === "ready" && <MobileHtmlBrowserControls address={address} colors={colors} locale={locale}
      disabled={disabled || !mounted}
      onBack={() => { if (ownsSurface()) { if (navigation?.canGoBack && !failed) web.current?.goBack(); else leave(); } }}
      onForward={navigation?.canGoForward && !failed ? () => { if (ownsSurface()) web.current?.goForward(); } : undefined}
      onReload={reloadPage} onNavigate={(input) => {
        const uri = mobileHtmlWebsiteAddress(input);
        if (!uri || !ownsSurface()) return false;
        if (uri === address) reloadPage();
        else {
          pending.current = { uri, previousUrl: address };
          setFailed(false); setNavigation(undefined); setSource({ uri });
        }
        return true;
      }} />}
    <View style={[styles.row, styles.websiteActions, { backgroundColor: colors.surface }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "files.preview.browserReturn")}
        disabled={!mounted} style={styles.button} onPress={leave}>
        <Text style={{ color: colors.accent }}>{mobileMessage(locale, "files.preview.browserReturn")}</Text>
      </Pressable>
      {closure === "ready" && <>
        <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "files.preview.browserCopyAddress")}
          disabled={disabled || !mounted} style={styles.button} onPress={() => void copy()}>
          <Text style={{ color: colors.accent }}>{mobileMessage(locale, "files.preview.browserCopyAddress")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "files.preview.browserShareAddress")}
          disabled={disabled || sharing || !mounted} style={styles.button} onPress={() => void share()}>
          <Text style={{ color: sharing ? colors.muted : colors.accent }}>{mobileMessage(locale, "files.preview.browserShareAddress")}</Text>
        </Pressable>
      </>}
    </View>
    {notice && <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: colors.muted }]}>{notice}</Text>}
    {closure === "closing" && <Text accessibilityRole="progressbar" style={[styles.notice, { color: colors.muted }]}>{mobileMessage(locale, "files.preview.htmlResourcesLoading")}</Text>}
    {closure === "failed" && <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "files.preview.browserCloseFailed")}</Text>}
    {failed ? <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "files.preview.websiteFailed")}</Text>
    : closure === "ready" && mounted && <WebView ref={web} source={source} incognito originWhitelist={["*"]} style={styles.fill}
      allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
      sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} cacheEnabled={false} mediaCapturePermissionGrantType="deny"
      javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={({ url }) => ownsSurface() && allowMobileHtmlWebsiteNavigation(url)}
      onNavigationStateChange={(state) => {
        if (!ownsSurface() || !allowMobileHtmlWebsiteNavigation(state.url)) return;
        if (pending.current && state.url !== pending.current.uri && state.url === pending.current.previousUrl) return;
        pending.current = undefined;
        setNavigation(state);
        setSource((current) => current.uri === state.url ? current : { uri: state.url });
      }}
      onLoadEnd={() => { if (ownsSurface()) onReady(); }}
      onError={fail} onContentProcessDidTerminate={fail} onRenderProcessGone={fail} />}
  </View>;
}

function MobileHtmlBrowserControls({ address, colors, locale, disabled, addressDisabled, onBack, onForward, onReload, onNavigate }: BrowserColors & {
  readonly address: string; readonly disabled?: boolean; readonly addressDisabled?: boolean;
  onBack?(): void; onForward?(): void; onReload(): void; onNavigate(address: string): boolean;
}) {
  const input = useRef<TextInput>(null);
  const [text, setText] = useState(address);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => { setText(address); setInvalid(false); }, [address]);
  const submit = () => {
    if (disabled || addressDisabled) return;
    if (onNavigate(text)) { setInvalid(false); input.current?.blur(); }
    else setInvalid(true);
  };
  const button = (label: string, action?: () => void) => <Pressable
    accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: disabled || !action }}
    disabled={disabled || !action} onPress={action} style={styles.button}>
    <Text style={{ color: disabled || !action ? colors.muted : colors.accent }}>{label}</Text>
  </Pressable>;
  return <View style={[styles.controls, { backgroundColor: colors.surface, borderColor: colors.border }]}>
    <View style={styles.row}>
      {button(mobileMessage(locale, "files.preview.browserBack"), onBack)}
      {button(mobileMessage(locale, "files.preview.browserForward"), onForward)}
      {button(mobileMessage(locale, "common.refresh"), onReload)}
    </View>
    <View style={styles.row}>
      <TextInput ref={input} value={text} onChangeText={(value) => { setText(value); setInvalid(false); }}
        accessibilityLabel={mobileMessage(locale, "files.preview.browserAddress")} editable={!disabled && !addressDisabled}
        keyboardType="url" returnKeyType="go" maxLength={4096} autoCorrect={false} autoCapitalize="none" onSubmitEditing={submit}
        style={[styles.address, { color: colors.ink, backgroundColor: colors.background, borderColor: colors.border }]} />
      {button(mobileMessage(locale, "common.open"), addressDisabled ? undefined : submit)}
    </View>
    {invalid && <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "files.preview.browserInvalidAddress")}</Text>}
  </View>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 }, notice: { paddingHorizontal: 16, paddingVertical: 6 },
  controls: { paddingHorizontal: 10, paddingBottom: 6, borderBottomWidth: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: 4 },
  websiteActions: { flexWrap: "wrap", justifyContent: "space-around" },
  address: { flex: 1, minHeight: 44, borderRadius: mobileRadius.control, borderWidth: 1, paddingHorizontal: 10 },
  button: { minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }
});
