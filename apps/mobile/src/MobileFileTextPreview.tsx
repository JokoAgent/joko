import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { FileKind, isHtmlFilePath, isHtmlMediaType } from "@joko/contracts";
import { FlatList, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextLayoutEvent } from "react-native";
import { AppState } from "./mobile-app-state";
import { WebView } from "react-native-webview";
import { isMobileWorkspaceDrawio, isMobileWorkspaceMermaid, workspaceEntryRevisionKey, type MobileFilePreview } from "./workspace-files";
import type { MobileClient } from "./mobile-client";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { buildMobileFileMarkdownHtml, mobileFileMarkdownImagesScript } from "./mobile-file-markdown-html";
import { buildMobileMarkdownRichHtml, parseMobileMarkdownRichStatus, type MobileMarkdownColors } from "./mobile-markdown-rich-html";
import { buildMobileDrawioHtml, MOBILE_DRAWIO_MAX_SOURCE_CHARS, parseMobileDrawioStatus } from "./mobile-drawio-html";
import type { MobileMarkdownResourceDescriptor } from "./mobile-markdown-resources";
import { useMobilePreviewResourceLifecycle } from "./use-mobile-preview-resource-lifecycle";
import { useMobileRichDocumentColors } from "./use-mobile-rich-document-colors";
import richRuntime from "./rich-markdown-runtime.richjs";
import drawioRuntime from "./drawio-viewer-runtime.drawiojs";
import { mobileFileTextLineCharacters, mobileFileTextSource } from "./mobile-file-text-source";
import { MobileFileHtmlPreview, type MobileFileHtmlClient } from "./MobileFileHtmlPreview";
import { mobileRadius } from "./mobile-surface-style";

type TextPreview = Extract<MobileFilePreview, { kind: "text" }>;
type ResourceClient = Pick<MobileClient, "filesMarkdownResourceOwnerKey" | "prepareFilesMarkdownResources" | "assertMarkdownResourcesCurrent" | "releaseMarkdownResources" | "subscribe"> & MobileFileHtmlClient;
interface Props { readonly preview: TextPreview; readonly locale: MobileSupportedLocale; readonly colors: MobileMarkdownColors; readonly client?: ResourceClient;
  readonly themePreference?: "system" | "light" | "dark";
  readonly workspaceHtmlNavigation?: boolean;
  readonly actions?: { readonly busy: boolean; quote(text: string): void; copySource(): void; cancel(): void };
  readonly onViewChange?: (view: "rendered" | "source") => void }

export function MobileFileTextPreview(props: Props) {
  const p = props.preview;
  const key = JSON.stringify([p.sourceLabel, p.fileName, p.revisionKey, p.focusLine, p.focusColumn, p.startByte.toString(), p.text]);
  return p.workspaceEntry && (isMobileWorkspaceMermaid(p) || isMobileWorkspaceDrawio(p))
    ? <WorkspaceDiagramPage key={key} {...props} /> : <FileTextPage key={key} {...props} />;
}

function WorkspaceDiagramPage(props: Props) {
  const { client, preview, locale, colors } = props;
  // Source, copy and retry belong to the same workspace preview as the renderer.
  const owner = useMemo(() => client?.filesMarkdownResourceOwnerKey(preview), [client, preview]);
  const subscribe = useCallback((notify: () => void) => client?.subscribe(notify) ?? (() => {}), [client]);
  const current = useSyncExternalStore(subscribe, () => client?.filesMarkdownResourceOwnerKey(preview));
  if (!owner || current !== owner) {
    return <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "preview.unavailable")}</Text>;
  }
  return <FileTextPage key={owner} {...props} workspaceDiagramOwner={owner} />;
}

function FileTextPage({ preview, locale, colors, client, themePreference, onViewChange, actions, workspaceHtmlNavigation, workspaceDiagramOwner }:
  Props & { readonly workspaceDiagramOwner?: string }) {
  const mermaid = isMobileWorkspaceMermaid(preview);
  const drawio = !mermaid && isMobileWorkspaceDrawio(preview);
  const entry = preview.workspaceEntry;
  const name = preview.fileName ?? entry?.relativePath ?? preview.sourceLabel;
  const markdown = !mermaid && !drawio && (/\.(?:md|mdx|markdown)$/iu.test(name) || /^text\/(?:markdown|x-markdown)(?:;|$)/iu.test(preview.mediaType));
  const html = !mermaid && !drawio && (isHtmlFilePath(name) || isHtmlMediaType(preview.mediaType));
  const validWorkspaceDiagram = entry?.kind === FileKind.REGULAR && entry.revision?.opaqueRevision
    && entry.relativePath === preview.sourceLabel && entry.relativePath === preview.workspacePath
    && workspaceEntryRevisionKey(entry.revision) === preview.revisionKey && entry.revision.byteSize === preview.byteSize
    && !preview.truncated && preview.startByte === 0n && preview.endByte === preview.byteSize;
  const diagramOwner = mermaid && validWorkspaceDiagram
    && preview.text.length > 0 && preview.text.length <= 100_000 ? workspaceDiagramOwner : undefined;
  const drawioOwner = drawio
    && !preview.truncated && preview.startByte === 0n && preview.endByte === preview.byteSize
    && preview.text.length > 0 && preview.text.length <= MOBILE_DRAWIO_MAX_SOURCE_CHARS
    ? (entry !== undefined
        ? (validWorkspaceDiagram ? workspaceDiagramOwner : undefined)
        : preview.revisionKey)
    : undefined;
  const renderable = markdown || html || !!diagramOwner || !!drawioOwner;
  const diagramColors = useMobileRichDocumentColors(colors);
  const [selectedView, setView] = useState<"rendered" | "source">(renderable && !((mermaid || drawio) && preview.focusLine) ? "rendered" : "source");
  const view = renderable ? selectedView : "source";
  useEffect(() => { onViewChange?.(view); }, [onViewChange, view]);
  const visibleSource = useMemo(() => mobileFileTextSource(preview.text), [preview.text]); const lines = visibleSource.lines;
  const initialIndex = preview.startByte === 0n && preview.focusLine && Number.isSafeInteger(preview.focusLine)
    && preview.focusLine > 0 && preview.focusLine <= lines.length ? preview.focusLine - 1 : undefined;
  const [query, setQuery] = useState<string>();
  const [match, setMatch] = useState(0);
  const [wrap, setWrap] = useState(true);
  const [numbers, setNumbers] = useState(true);
  const needle = view === "source" ? query?.toLowerCase() : undefined;
  const hits = useMemo(() => {
    const indexes: number[] = [];
    if (needle) lines.forEach((line, index) => { if (line.toLowerCase().includes(needle)) indexes.push(index); });
    return indexes;
  }, [needle, lines]);
  const active = hits.length ? match % hits.length : 0;
  const focusIndex = needle ? hits[active] : initialIndex;
  const move = (step: number) => { if (hits.length) setMatch((active + step + hits.length) % hits.length); };
  const toggleFind = () => { setMatch(0); setQuery(previous => previous === undefined ? "" : undefined); };
  const list = useRef<FlatList<string>>(null); const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const alive = useRef(true); const jumped = useRef(false); const retries = useRef(0); const focusY = useRef(0);
  const focus = useCallback(() => { if (alive.current && focusIndex !== undefined) list.current?.scrollToIndex({
    index: focusIndex, animated: false, viewPosition: 0.3, viewOffset: -focusY.current }); }, [focusIndex]);
  useEffect(() => {
    alive.current = true;
    if (needle && focusIndex !== undefined) focus();
    return () => {
      alive.current = false;
      for (const timer of timers.current.splice(0)) clearTimeout(timer);
      jumped.current = false;
      retries.current = 0;
      focusY.current = 0;
    };
  }, [focus, focusIndex, needle, numbers, view, wrap]);
  const onFocusLayout = (event: TextLayoutEvent) => {
    if (focusIndex === undefined || jumped.current) return;
    const text = lines[focusIndex]!; const column = needle ? text.toLowerCase().indexOf(needle) : Math.min(text.length, Math.max(0, (preview.focusColumn ?? 1) - 1));
    let cursor = 0;
    for (const line of event.nativeEvent.lines) {
      const start = line.text ? text.indexOf(line.text, cursor) : cursor;
      if (start < 0 || start > column) break;
      focusY.current = line.y; cursor = start + line.text.length;
    }
    jumped.current = true; focus();
  };
  const sourceList = <FlatList ref={list} data={lines} initialNumToRender={40} maxToRenderPerBatch={40} windowSize={9}
    keyExtractor={(_line, index) => String(index)} style={styles.fill} contentContainerStyle={styles.sourceContent}
    onLayout={() => { if (focusIndex !== undefined && !jumped.current) timers.current.push(setTimeout(focus, 60)); }}
    onScrollToIndexFailed={(info) => {
      if (!alive.current || retries.current >= 2 || info.index !== focusIndex) return;
      retries.current += 1; list.current?.scrollToOffset({ animated: false, offset: info.averageItemLength * info.index });
      timers.current.push(setTimeout(focus, 220));
    }} renderItem={({ item, index }) => <View style={[styles.line, index === focusIndex && { backgroundColor: colors.surface }]}>
      {numbers && <Text accessible={false} selectable={false} style={[styles.lineNumber, { color: colors.muted, minWidth: String(lines.length).length * 9 + 12 }]}>{index + 1}</Text>}
      <Text selectable onTextLayout={index === focusIndex ? onFocusLayout : undefined} style={[styles.text, { color: colors.ink, flex: wrap ? 1 : 0 }]}>{item || " "}</Text>
    </View>} />;
  return <View style={styles.fill}>
    {preview.truncated && <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "preview.truncated")}</Text>}
    {visibleSource.shortenedLines && view === "source" && <Text accessibilityRole="alert" style={[styles.notice, { color: colors.muted }]}>
      {mobileMessage(locale, "files.preview.longLines", { count: mobileFileTextLineCharacters })}</Text>}
    {preview.focusLine && !needle && <Text accessibilityRole={focusIndex === undefined ? "alert" : "text"} style={[styles.notice, { color: colors.muted }]}>
      {mobileMessage(locale, focusIndex === undefined ? "preview.lineOutsideWindow" : "preview.focusLine", { line: preview.focusLine })}</Text>}
    {renderable && <View style={[styles.toolbar, { borderColor: colors.border }]}>
      {(["rendered", "source"] as const).map((mode) => <Pressable key={mode} accessibilityRole="button"
        accessibilityLabel={mobileMessage(locale, mode === "rendered" ? "files.preview.rendered" : "files.preview.source")} accessibilityState={{ selected: view === mode }} onPress={() => { actions?.cancel(); setView(mode); }}
        style={[styles.mode, { backgroundColor: view === mode ? colors.surface : colors.background }]}>
        <Text style={{ color: view === mode ? colors.ink : colors.muted }}>{mobileMessage(locale, mode === "rendered" ? "files.preview.rendered" : "files.preview.source")}</Text>
      </Pressable>)}
    </View>}
    {view === "source" && lines.length > 0 && <>
      <View style={[styles.toolbar, styles.sourceActions, { borderColor: colors.border }]}>
        {([
          ["files.preview.find", query !== undefined, toggleFind],
          ["files.preview.wrap", wrap, () => setWrap(!wrap)],
          ["files.preview.numbers", numbers, () => setNumbers(!numbers)]
        ] as const).map(([label, selected, onPress]) => <Pressable key={label} accessibilityRole="button"
          accessibilityLabel={mobileMessage(locale, label)} accessibilityState={{ selected }} onPress={onPress}
          style={[styles.sourceAction, { backgroundColor: selected ? colors.surface : colors.background }]}>
          <Text style={{ color: selected ? colors.ink : colors.muted }}>{mobileMessage(locale, label)}</Text>
        </Pressable>)}
        {actions && <Pressable accessibilityRole="button" disabled={actions.busy} accessibilityState={{ disabled: actions.busy }}
          accessibilityLabel={mobileMessage(locale, preview.truncated ? "files.preview.copyPreviewSource" : "files.preview.copySource")}
          onPress={actions.copySource} style={styles.sourceAction}>
          <Text style={{ color: actions.busy ? colors.muted : colors.accent }}>
            {mobileMessage(locale, preview.truncated ? "files.preview.copyPreviewSource" : "files.preview.copySource")}
          </Text>
        </Pressable>}
      </View>
      {query !== undefined && <View style={[styles.toolbar, styles.search, { borderColor: colors.border }]}>
        <TextInput autoFocus accessibilityLabel={mobileMessage(locale, "files.preview.search")} value={query}
          onChangeText={value => { setQuery(value); setMatch(0); }} onSubmitEditing={() => move(1)}
          autoCapitalize="none" autoCorrect={false} returnKeyType="search" submitBehavior="submit"
          placeholder={mobileMessage(locale, "files.preview.search")} placeholderTextColor={colors.muted}
          style={[styles.findInput, { color: colors.ink, borderColor: colors.border }]} />
        <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{hits.length ? active + 1 : 0}/{hits.length}</Text>
        {([["files.preview.previousMatch", "↑", -1], ["files.preview.nextMatch", "↓", 1]] as const).map(([label, symbol, step]) =>
          <Pressable key={label} accessibilityRole="button" accessibilityLabel={mobileMessage(locale, label)}
            disabled={!hits.length} accessibilityState={{ disabled: !hits.length }} onPress={() => move(step)} style={styles.sourceAction}>
            <Text style={{ color: hits.length ? colors.ink : colors.muted }}>{symbol}</Text>
          </Pressable>)}
        <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "common.close")} onPress={toggleFind} style={styles.sourceAction}>
          <Text style={{ color: colors.ink }}>×</Text>
        </Pressable>
      </View>}
    </>}
    {view === "rendered" && lines.length === 0 && <Text style={[styles.notice, { color: colors.muted }]}>{mobileMessage(locale, "preview.emptyFile")}</Text>}
    {view === "rendered" && diagramOwner && client ? <FileMermaidReader key={diagramOwner} owner={diagramOwner}
      preview={preview} colors={diagramColors} client={client} locale={locale} />
      : view === "rendered" && drawioOwner ? <FileDrawioReader key={drawioOwner} owner={drawioOwner}
        isWorkspace={entry !== undefined} preview={preview} colors={diagramColors} client={client} locale={locale}
        themePreference={themePreference} />
      : view === "rendered" && html ? <MobileFileHtmlPreview preview={preview} locale={locale} colors={colors} client={client}
      workspaceNavigation={workspaceHtmlNavigation} actionsDisabled={actions?.busy} /> : view === "rendered" ? <FileMarkdownReader preview={preview} text={visibleSource.normalizedText} locale={locale} colors={colors} client={client}
      actions={actions}
      focusLine={focusIndex === undefined ? undefined : preview.focusLine} /> : lines.length === 0 ? <Text style={[styles.notice, { color: colors.muted }]}>
        {mobileMessage(locale, "preview.emptyFile")}</Text> : wrap ? sourceList : <ScrollView horizontal style={styles.fill} contentContainerStyle={styles.unwrapped}
        keyboardShouldPersistTaps="handled">{sourceList}</ScrollView>}
  </View>;
}

function DiagramFailure({ colors, locale, retry }: Pick<Props, "colors" | "locale"> & { readonly retry: () => void }) {
  return <View style={styles.fill}>
    <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "files.preview.renderFailed")}</Text>
    <View style={styles.toolbar}>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "common.retry")}
        onPress={retry}
        style={[styles.mode, { borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface }]}>
        <Text style={{ color: colors.ink }}>{mobileMessage(locale, "common.retry")}</Text>
      </Pressable>
    </View>
  </View>;
}

function FileMermaidReader({ preview, colors, locale, client, owner }: Props & { client: ResourceClient; owner: string }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lifecycle = useMobilePreviewResourceLifecycle({ ownerKey: JSON.stringify([owner, colors, attempt]),
    releaseRenderer: useCallback(() => undefined, []), reportFailure: useCallback(() => setFailed(true), []) });
  const token = lifecycle.rendererToken;
  const instanceId = "file-diagram:" + useId().replace(/[^a-z0-9._:-]/giu, "") + ":" + lifecycle.rendererGeneration;
  const current = () => lifecycle.ownsRenderer(token) && client.filesMarkdownResourceOwnerKey(preview) === owner;
  const source = useMemo(() => ({ baseUrl: "about:blank", html: buildMobileMarkdownRichHtml({
    instanceId, kind: "mermaid", source: preview.text.replace(/^\uFEFF/u, ""), colors, zoomable: true
  }, richRuntime) }), [colors, instanceId, preview.text]);
  if (failed) return <DiagramFailure colors={colors} locale={locale} retry={() => {
    setFailed(false);
    setAttempt(count => count + 1);
  }} />;
  if (!lifecycle.rendererMounted) return <View style={styles.fill} />;
  // Route every URL to the deny-by-default callback instead of the native Linking fallback.
  return <WebView key={token} source={source} originWhitelist={["*"]} style={[styles.fill, { backgroundColor: colors.surface }]}
    javaScriptEnabled scrollEnabled nestedScrollEnabled incognito cacheEnabled={false} domStorageEnabled={false}
    mixedContentMode="never" allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
    sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
    onShouldStartLoadWithRequest={(request) => current() && request.url === "about:blank"}
    onMessage={(event) => {
      if (!current()) return;
      const status = parseMobileMarkdownRichStatus(event.nativeEvent.data, instanceId);
      if (status?.state === "ready") lifecycle.onRendererReady(token);
      else if (status?.state === "error") setFailed(true);
    }}
    onError={() => { if (current()) setFailed(true); }}
    onContentProcessDidTerminate={() => { lifecycle.onRendererProcessLost(token); }}
    onRenderProcessGone={() => { lifecycle.onRendererProcessLost(token); }} />;
}

function FileDrawioReader({ preview, colors, locale, client, owner, isWorkspace, themePreference }: Props & {
  readonly owner: string;
  readonly isWorkspace: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lifecycle = useMobilePreviewResourceLifecycle({
    ownerKey: JSON.stringify([owner, colors, themePreference ?? "", attempt]),
    releaseRenderer: useCallback(() => undefined, []),
    reportFailure: useCallback(() => setFailed(true), [])
  });
  const token = lifecycle.rendererToken;
  const instanceId = "file-drawio:" + useId().replace(/[^a-z0-9._:-]/giu, "") + ":" + lifecycle.rendererGeneration;
  const current = () => lifecycle.ownsRenderer(token)
    && (!isWorkspace || client?.filesMarkdownResourceOwnerKey(preview) === owner);
  const source = useMemo(() => {
    try {
      return {
        baseUrl: "about:blank",
        html: buildMobileDrawioHtml({
          instanceId,
          xml: preview.text.replace(/^\uFEFF/u, ""),
          colors,
          ...(themePreference === undefined ? {} : { themePreference })
        }, drawioRuntime)
      };
    } catch {
      return undefined;
    }
  }, [colors, instanceId, preview.text, themePreference]);
  if (failed || source === undefined) return <DiagramFailure colors={colors} locale={locale} retry={() => {
    setFailed(false);
    setAttempt(count => count + 1);
  }} />;
  if (!lifecycle.rendererMounted) return <View style={styles.fill} />;
  return <WebView key={token} source={source} originWhitelist={["*"]} style={[styles.fill, { backgroundColor: colors.surface }]}
    javaScriptEnabled scrollEnabled nestedScrollEnabled incognito cacheEnabled={false} domStorageEnabled={false}
    mixedContentMode="never" allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
    sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
    onShouldStartLoadWithRequest={(request) => current() && request.url === "about:blank"}
    onMessage={(event) => {
      if (!current()) return;
      const status = parseMobileDrawioStatus(event.nativeEvent.data, instanceId);
      if (status?.state === "ready") lifecycle.onRendererReady(token);
      else if (status?.state === "error") setFailed(true);
    }}
    onError={() => { if (current()) setFailed(true); }}
    onContentProcessDidTerminate={() => { lifecycle.onRendererProcessLost(token); }}
    onRenderProcessGone={() => { lifecycle.onRendererProcessLost(token); }} />;
}

function FileMarkdownReader({ preview, text, colors, locale, client, focusLine, actions }: Props & { readonly text: string; readonly focusLine?: number }) {
  const [resources, setResources] = useState<MobileMarkdownResourceDescriptor>(); const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState(""); const [readyToken, setReadyToken] = useState<string>(); const webView = useRef<WebView>(null);
  const actionRef = useRef(actions); actionRef.current = actions;
  const current = useRef(preview); current.current = preview;
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const work = useRef<{ controller: AbortController; descriptor?: MobileMarkdownResourceDescriptor } | undefined>(undefined);
  const stop = useCallback(() => {
    work.current?.controller.abort(); if (work.current?.descriptor) client?.releaseMarkdownResources(work.current.descriptor.leaseId);
    work.current = undefined; setResources(undefined);
  }, [client]);
  const ownerKey = JSON.stringify([preview.sourceLabel, preview.revisionKey]);
  const retainOnInactive = Platform.OS === "ios";
  const lifecycle = useMobilePreviewResourceLifecycle({ ownerKey, releaseRenderer: stop,
    reportFailure: useCallback(() => setFailed(true), []), retainReadyRendererOnInactive: retainOnInactive });
  const token = lifecycle.rendererToken;
  useEffect(() => () => actionRef.current?.cancel(), [token]);
  const ownsRenderer = (candidate: string) => alive.current && current.current === preview && AppState.currentState === "active" && lifecycle.ownsRenderer(candidate);
  const onProcessLost = () => {
    if (!alive.current || current.current !== preview) return;
    if (ownsRenderer(token)) actionRef.current?.cancel();
    lifecycle.onRendererProcessLost(token);
  };
  useEffect(() => {
    const owner = client?.filesMarkdownResourceOwnerKey(preview);
    if (!client || !owner || !lifecycle.rendererMounted) return;
    const request = { controller: new AbortController(), descriptor: undefined as MobileMarkdownResourceDescriptor | undefined }; work.current = request;
    const unsubscribe = client.subscribe(() => {
      if (client.filesMarkdownResourceOwnerKey(preview) !== owner) stop();
      else if (request.descriptor?.references.size) { try { client.assertMarkdownResourcesCurrent(request.descriptor.leaseId); } catch { stop(); } }
    });
    void client.prepareFilesMarkdownResources(preview, request.controller.signal).then((result) => {
      const state = AppState.currentState;
      if (work.current !== request || request.controller.signal.aborted || current.current !== preview ||
        (state !== "active" && !(retainOnInactive && state === "inactive"))) {
        client.releaseMarkdownResources(result.leaseId); return;
      }
      try { if (result.references.size) client.assertMarkdownResourcesCurrent(result.leaseId); }
      catch { client.releaseMarkdownResources(result.leaseId); return; }
      request.descriptor = result; setResources(result);
    }).catch(() => { if (work.current === request) stop(); });
    return () => { unsubscribe(); stop(); };
  }, [client, lifecycle.rendererGeneration, lifecycle.rendererMounted, preview, retainOnInactive, stop]);
  const html = useMemo(() => buildMobileFileMarkdownHtml({ text, colors, focusLine, label: preview.title }, richRuntime),
    [colors, focusLine, preview.title, text]);
  const source = useMemo(() => ({ baseUrl: "about:blank", html }), [html]);
  useEffect(() => {
    if (alive.current && readyToken === token && lifecycle.ownsRenderer(token)) {
      webView.current?.injectJavaScript(mobileFileMarkdownImagesScript(resources));
    }
  }, [lifecycle.ownsRenderer, lifecycle.phase, readyToken, resources, token]);
  if (failed) return <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{mobileMessage(locale, "files.preview.renderFailed")}</Text>;
  if (!lifecycle.rendererMounted) return <View style={styles.fill} />;
  return <View style={styles.fill}>{notice && <Text accessibilityRole="alert" style={[styles.notice, { color: colors.negative }]}>{notice}</Text>}
    <WebView ref={webView} key={token} source={source} originWhitelist={["*"]} style={[styles.fill, { backgroundColor: colors.background }]}
    scrollEnabled javaScriptEnabled allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
    sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} domStorageEnabled={false} setSupportMultipleWindows={false}
    menuItems={actions && !actions.busy ? [{ key: "joko-file-quote", label: mobileMessage(locale, "files.preview.quoteSelection") }] : undefined}
    onCustomMenuSelection={(event) => {
      if (!actions || actions.busy || readyToken !== token || !ownsRenderer(token) || event.nativeEvent.key !== "joko-file-quote") return;
      const text = event.nativeEvent.selectedText;
      if (typeof text !== "string" || !text.trim()) return;
      setNotice(""); actions.quote(text);
    }}
    onShouldStartLoadWithRequest={(request) => {
      if (!ownsRenderer(token)) return false;
      if (request.url === "about:blank") return true;
      try { const url = new URL(request.url); if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
        void Linking.openURL(request.url).catch(() => { if (ownsRenderer(token)) setNotice(mobileMessage(locale, "markdown.linkFailed")); });
      } } catch { /* Only explicit web links can leave this document. */ }
      return false;
    }} onLoad={() => { if (ownsRenderer(token)) { lifecycle.onRendererReady(token); setReadyToken(token); } }}
    onError={() => { if (ownsRenderer(token)) { actionRef.current?.cancel(); stop(); setFailed(true); } }}
    onContentProcessDidTerminate={onProcessLost}
    onRenderProcessGone={onProcessLost} />
  </View>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 }, notice: { paddingHorizontal: 16, paddingVertical: 6 }, toolbar: { flexDirection: "row", gap: 6, paddingHorizontal: 16, borderBottomWidth: 1 },
  mode: { minHeight: 44, justifyContent: "center", paddingHorizontal: 14, borderRadius: mobileRadius.control, marginBottom: 8 },
  sourceActions: { flexWrap: "wrap", alignItems: "center", paddingHorizontal: 8, gap: 2 },
  sourceAction: { minWidth: 44, minHeight: 44, justifyContent: "center", alignItems: "center", paddingHorizontal: 6, borderRadius: mobileRadius.control },
  search: { gap: 2, alignItems: "center", paddingHorizontal: 8, paddingVertical: 4 },
  findInput: { flex: 1, minWidth: 48, minHeight: 44, paddingHorizontal: 8, borderRadius: mobileRadius.control, borderWidth: 1, marginRight: 4 },
  unwrapped: { minWidth: "100%" },
  sourceContent: { paddingHorizontal: 12, paddingBottom: 36 }, line: { flexDirection: "row", alignItems: "flex-start", minHeight: 20 },
  lineNumber: { fontSize: 12, lineHeight: 20, textAlign: "right", paddingRight: 12, fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }) },
  text: { flex: 1, fontSize: 13, lineHeight: 20, fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }) }
});
