import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ForwardRefExoticComponent,
  type RefAttributes
} from "react";
import { StyleSheet, Text, View, type AccessibilityValue, type StyleProp, type ViewStyle } from "react-native";
import { WebView, type WebViewMessageEvent, type WebViewProps } from "react-native-webview";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { MobileFileNavigation } from "./mobile-file-navigation";
import pdfJsRuntime from "./pdfjs-runtime.pdfjs";
import { MobilePdfTransferSession, type MobilePdfChunkFileDriver } from "./mobile-pdf-transfer";
import type { MobilePdfRangeIndex } from "./mobile-pdf-ranges";
import {
  buildMobilePdfViewerCommand,
  buildMobilePdfViewerHtml,
  parseMobilePdfViewerMessage,
  type MobilePdfReadingPosition,
  type MobilePdfViewerStatus
} from "./mobile-pdf-viewer";
import { MobilePreviewControlBar, MobilePreviewControlButton } from "./MobilePreviewControls";
import { MobilePdfFindButton } from "./MobilePdfFindButton";
import { useMobilePreviewResourceLifecycle } from "./use-mobile-preview-resource-lifecycle";

interface MobilePdfWebViewHandle {
  postMessage(value: string): void;
  stopLoading(): void;
}

const PdfWebView = WebView as unknown as ForwardRefExoticComponent<
  WebViewProps & RefAttributes<MobilePdfWebViewHandle>
>;

const pdfViewerBaseUrl = "https://joko-pdf.invalid";

export function MobilePdfViewer({
  accent,
  background,
  border,
  byteSize,
  fileName,
  ink,
  instanceId,
  locale,
  muted,
  onStatusChange,
  rangeIndex,
  readerSignal,
  readerDriver,
  sha256Hex,
  style,
  surface,
  title,
  uri
}: {
  readonly accent: string;
  readonly background: string;
  readonly border: string;
  readonly byteSize: number;
  readonly fileName: string;
  readonly ink: string;
  readonly instanceId: string;
  readonly locale: MobileSupportedLocale;
  readonly muted: string;
  readonly onStatusChange?: (status: MobilePdfViewerStatus) => void;
  readonly rangeIndex?: MobilePdfRangeIndex;
  readonly readerSignal?: AbortSignal;
  readonly readerDriver?: MobilePdfChunkFileDriver;
  readonly sha256Hex: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly surface: string;
  readonly title: string;
  readonly uri: string;
}) {
  const webViewRef = useRef<MobilePdfWebViewHandle | null>(null);
  const findSequence = useRef(0);
  const findRetry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const transferRef = useRef<MobilePdfTransferSession | undefined>(undefined);
  const mountedRef = useRef(true);
  const statusRef = useRef(onStatusChange);
  const navigate = useContext(MobileFileNavigation);
  const lastStatus = useRef<MobilePdfViewerStatus | undefined>(undefined);
  const readingPosition = useRef<{ readonly ownerKey: string; readonly position: MobilePdfReadingPosition } | undefined>(undefined);
  const [viewerStatus, setViewerStatus] = useState<MobilePdfViewerStatus>();
  statusRef.current = onStatusChange;

  const publishStatus = useCallback((status: MobilePdfViewerStatus) => {
    if (!mountedRef.current) return;
    lastStatus.current = status;
    setViewerStatus(status);
    statusRef.current?.(status);
  }, []);

  const emitFailure = useCallback((_error: unknown, message = mobileMessage(locale, "preview.pdfError")) => {
    const text = message.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 512)
      || mobileMessage(locale, "preview.pdfError");
    publishStatus({ type: "joko-pdf-viewer/status", instanceId, state: "error",
      pageCount: 0, currentPage: 0, renderedPages: 0, zoomPercent: 100, error: text });
  }, [instanceId, locale, publishStatus]);

  const stopViewer = useCallback(() => {
    clearTimeout(findRetry.current);
    findRetry.current = undefined;
    lastStatus.current = undefined;
    const transfer = transferRef.current;
    transferRef.current = undefined;
    void transfer?.abort().catch(() => undefined);
    const handle = webViewRef.current;
    webViewRef.current = null;
    try { handle?.postMessage(buildMobilePdfViewerCommand(instanceId, { command: "dispose" })); } catch {}
    try { handle?.stopLoading(); } catch { /* The native process may already be gone. */ }
  }, [instanceId]);

  const attachWebView = useCallback((handle: MobilePdfWebViewHandle | null) => {
    if (handle) webViewRef.current = handle;
    else stopViewer();
  }, [stopViewer]);

  const handleResourceFailure = useCallback((failure: "unavailable" | "recovery-exhausted") => {
    emitFailure(undefined, mobileMessage(locale, failure === "unavailable"
      ? "preview.resourcePressureUnavailable" : "preview.pdfFailure"));
  }, [emitFailure, locale]);

  const ownerKey = [instanceId, uri, fileName, byteSize, sha256Hex, locale,
    background, surface, ink, muted, accent, border, title].join("\u0000");
  if (readingPosition.current?.ownerKey !== ownerKey) readingPosition.current = undefined;
  const resource = useMobilePreviewResourceLifecycle({
    ownerKey,
    releaseRenderer: stopViewer,
    reportFailure: handleResourceFailure
  });
  const source = useMemo(() => {
    if (!resource.rendererMounted) return undefined;
    try {
      return { baseUrl: pdfViewerBaseUrl, html: buildMobilePdfViewerHtml({
        instanceId, locale, title, background, surface, ink, muted, accent, border,
        resumeAt: readingPosition.current?.position
      }, pdfJsRuntime) };
    } catch { return undefined; }
  }, [accent, background, border, ink, instanceId, locale, muted, ownerKey,
    resource.rendererGeneration, resource.rendererMounted, surface, title]);

  const failRenderer = useCallback(() => {
    if (resource.finishRenderer(resource.rendererToken)) emitFailure(undefined);
  }, [emitFailure, resource.finishRenderer, resource.rendererToken]);

  useEffect(() => {
    if (!readerSignal) return;
    const retire = () => { resource.finishRenderer(resource.rendererToken); };
    if (readerSignal.aborted) retire();
    else readerSignal.addEventListener("abort", retire, { once: true });
    return () => readerSignal.removeEventListener("abort", retire);
  }, [readerSignal, resource.finishRenderer, resource.rendererToken]);

  useEffect(() => {
    if (resource.rendererMounted && !source) failRenderer();
  }, [failRenderer, resource.rendererMounted, source]);

  const startTransfer = useCallback((rendererToken: string) => {
    if (transferRef.current || !resource.ownsRenderer(rendererToken)) return;
    let transfer!: MobilePdfTransferSession;
    transfer = new MobilePdfTransferSession({
      instanceId,
      uri,
      fileName,
      byteSize,
      sha256Hex,
      rangeIndex,
      driver: readerDriver,
      send(message) {
        if (!mountedRef.current || readerSignal?.aborted || !resource.ownsRenderer(rendererToken)
          || transferRef.current !== transfer) return;
        webViewRef.current?.postMessage(message);
      }
    });
    transferRef.current = transfer;
    void transfer.start().catch(() => {
      if (transferRef.current !== transfer) return;
      failRenderer();
    });
  }, [byteSize, failRenderer, fileName, instanceId, rangeIndex, readerDriver, readerSignal, resource, sha256Hex, uri]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopViewer();
    };
  }, [stopViewer]);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    const rendererToken = resource.rendererToken;
    if (!mountedRef.current || readerSignal?.aborted || !resource.ownsRenderer(rendererToken)) return;
    const message = parseMobilePdfViewerMessage(event.nativeEvent.data, instanceId);
    if (!message) return;
    if (message.type === "joko-pdf-viewer/file-swipe") {
      const current = lastStatus.current;
      if (current?.instanceId === instanceId && current.pageCount > 0 && current.zoomPercent <= 100
        && (current.state === "document" || current.state === "rendering" || current.state === "complete")) {
        navigate?.(message.direction);
      }
      return;
    }
    if (message.type === "joko-pdf-viewer/position") {
      readingPosition.current = { ownerKey, position: { page: message.page, zoomPercent: message.zoomPercent,
        fitToWidth: message.fitToWidth } };
      return;
    }
    if (message.type === "joko-pdf-viewer/status") {
      if (message.findSequence === findSequence.current) {
        clearTimeout(findRetry.current);
        findRetry.current = undefined;
      }
      if (message.state === "error") {
        if (resource.finishRenderer(rendererToken)) publishStatus(message);
        return;
      }
      publishStatus(message);
      if (message.state === "ready") {
        resource.onRendererReady(rendererToken);
        try { startTransfer(rendererToken); } catch { failRenderer(); }
      }
      return;
    }
    const transfer = transferRef.current;
    if (!transfer) return;
    void transfer.accept(message).catch(() => {
      if (transferRef.current !== transfer) return;
      failRenderer();
    });
  }, [failRenderer, instanceId, navigate, ownerKey, publishStatus, readerSignal, resource, startTransfer]);

  useEffect(() => {
    if (resource.phase !== "suspended" && resource.phase !== "recovering") return;
    publishStatus({ type: "joko-pdf-viewer/status", instanceId, state: resource.phase,
      pageCount: 0, currentPage: 0, renderedPages: 0, zoomPercent: 100, error: null });
  }, [instanceId, publishStatus, resource.phase]);

  const sendControl = useCallback((command: "fit" | "zoom-in" | "zoom-out" | "page-previous" | "page-next" | "find") => {
    const handle = webViewRef.current;
    if (!handle || readerSignal?.aborted || !resource.ownsRenderer(resource.rendererToken)) return;
    if (command !== "find") {
      handle.postMessage(buildMobilePdfViewerCommand(instanceId, { command }));
      return;
    }
    if (!lastStatus.current?.canFind) return;
    const sequence = ++findSequence.current;
    // Until the reader acknowledges an open, another activation still means
    // open. Never toggle a search form that native hasn't observed yet.
    const message = buildMobilePdfViewerCommand(instanceId, { command, sequence, open: !lastStatus.current.findOpen });
    clearTimeout(findRetry.current);
    // Redeliver one unacknowledged request only to the same mounted reader.
    findRetry.current = setTimeout(() => {
      if (findSequence.current !== sequence || webViewRef.current !== handle || !mountedRef.current
        || readerSignal?.aborted || !resource.ownsRenderer(resource.rendererToken)
        || !lastStatus.current?.canFind || lastStatus.current.findSequence === sequence) return;
      handle.postMessage(message);
    }, 750);
    handle.postMessage(message);
  }, [instanceId, readerSignal, resource]);

  const controllable = resource.phase === "active" && (viewerStatus?.pageCount ?? 0) > 0
    && viewerStatus?.state !== "error";
  const releasedLabel = resource.phase === "failed" ? viewerStatus?.error || mobileMessage(locale, "preview.pdfError")
    : mobileMessage(locale, resource.phase === "recovering" ? "preview.status.pdfRecovering" : "preview.status.pdfSuspended");

  if (readerSignal?.aborted) return null;
  if (resource.phase === "failed") return <View style={[style, styles.placeholder, { backgroundColor: background }]}>
    <Text accessibilityRole="alert" style={[styles.placeholderText, { color: ink }]}>{releasedLabel}</Text>
    {resource.retryRenderer && <MobilePreviewControlButton accessibilityLabel={mobileMessage(locale, "common.retry")} disabled={false}
      ink={ink} label={mobileMessage(locale, "common.retry")} surface={surface} onPress={resource.retryRenderer} />}
  </View>;

  return <View style={style}>
    <MobilePreviewControlBar accessibilityLabel={mobileMessage(locale, "preview.pdfControls")}
      background={surface} border={border}>
      <MobilePreviewControlButton accessibilityLabel={mobileMessage(locale, "preview.pdfPrevious")}
        disabled={!controllable || (viewerStatus?.currentPage ?? 0) <= 1} ink={ink} label="‹"
        onPress={() => sendControl("page-previous")} surface={background} />
      <MobilePreviewControlButton accessibilityLabel={mobileMessage(locale, "preview.pdfNext")}
        disabled={!controllable || (viewerStatus?.currentPage ?? 0) >= (viewerStatus?.pageCount ?? 0)} ink={ink} label="›"
        onPress={() => sendControl("page-next")} surface={background} />
      <MobilePreviewControlButton accessibilityLabel={mobileMessage(locale, "preview.pdfFitLabel")}
        disabled={!controllable} ink={ink} label={mobileMessage(locale, "preview.pdfFit")}
        onPress={() => sendControl("fit")} surface={background} />
      <MobilePreviewControlButton accessibilityLabel={mobileMessage(locale, "preview.pdfZoomOut")}
        disabled={!controllable || (viewerStatus?.zoomPercent ?? 100) <= 50} ink={ink} label="−"
        onPress={() => sendControl("zoom-out")} surface={background} />
      <MobilePreviewControlButton accessibilityLabel={mobileMessage(locale, "preview.pdfZoomIn")}
        disabled={!controllable || (viewerStatus?.zoomPercent ?? 100) >= 500} ink={ink} label="+"
        onPress={() => sendControl("zoom-in")} surface={background} />
      <MobilePdfFindButton accessibilityLabel={mobileMessage(locale, "preview.pdfFind")}
        selected={viewerStatus?.findOpen === true && viewerStatus.findSequence === findSequence.current}
        disabled={!controllable || !viewerStatus?.canFind} ink={ink} label={mobileMessage(locale, "preview.pdfFindButton")}
        onPress={() => sendControl("find")} surface={background} />
    </MobilePreviewControlBar>
    {source !== undefined ? <PdfWebView
      key={`${instanceId}:${resource.rendererGeneration}`}
      ref={attachWebView}
      testID="files.pdf.viewer"
      accessibilityLabel={mobileMessage(locale, "preview.pdfLabel", { title })}
      accessibilityState={{ busy: resource.phase === "recovering"
        || viewerStatus?.state === "receiving" || viewerStatus?.state === "rendering",
        disabled: viewerStatus?.state === "error" }}
      accessibilityValue={pdfAccessibilityValue(viewerStatus)}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      domStorageEnabled={false}
      incognito
      javaScriptCanOpenWindowsAutomatically={false}
      javaScriptEnabled
      mixedContentMode="never"
      onContentProcessDidTerminate={() => resource.onRendererProcessLost(resource.rendererToken)}
      onError={failRenderer}
      onMessage={handleMessage}
      onRenderProcessGone={() => resource.onRendererProcessLost(resource.rendererToken)}
      onShouldStartLoadWithRequest={(request: { readonly url: string }) => request.url === "about:blank"
        || request.url === pdfViewerBaseUrl || request.url === `${pdfViewerBaseUrl}/`}
      originWhitelist={["about:blank", pdfViewerBaseUrl]}
      scrollEnabled={false}
      setSupportMultipleWindows={false}
      sharedCookiesEnabled={false}
      source={source}
      style={{ backgroundColor: "transparent", flex: 1 }}
      textInteractionEnabled
      thirdPartyCookiesEnabled={false}
    /> : <View accessible accessibilityRole="text" accessibilityLabel={releasedLabel}
      accessibilityState={{ busy: resource.phase === "recovering", disabled: resource.phase !== "recovering" }}
      style={[styles.placeholder, { backgroundColor: background }]}>
      <Text style={[styles.placeholderText, { color: ink }]}>{releasedLabel}</Text>
    </View>}
  </View>;
}

function pdfAccessibilityValue(status: MobilePdfViewerStatus | undefined): AccessibilityValue | undefined {
  if (!status || status.pageCount < 1 || status.currentPage < 1) return undefined;
  return { min: 1, now: status.currentPage, max: status.pageCount,
    text: `${status.currentPage}/${status.pageCount} · ${status.zoomPercent}%` };
}

const styles = StyleSheet.create({
  placeholder: { flex: 1, minHeight: 200, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 },
  placeholderText: { fontSize: 14, lineHeight: 20, textAlign: "center" }
});
