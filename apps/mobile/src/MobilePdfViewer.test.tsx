// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobilePdfViewer } from "./MobilePdfViewer";
import { MobileFileNavigation } from "./mobile-file-navigation";
import { mobilePdfBlockBytes } from "./mobile-pdf-ranges";
import type { MobilePdfChunkFileDriver, MobilePdfChunkReader } from "./mobile-pdf-transfer";

const runtime = vi.hoisted(() => {
  const cMaps: Record<string, string> = { LICENSE: "AA==", "UniGB-UTF16-H.bcmap": "AA==" };
  for (let index = 0; index < 167; index += 1) cMaps[`Map-${index}.bcmap`] = "AA==";
  const standardFonts: Record<string, string> = {
    "FoxitSymbol.pfb": "AA==", "FoxitDingbats.pfb": "AA==", LICENSE_FOXIT: "AA==", LICENSE_LIBERATION: "AA=="
  };
  for (let index = 0; index < 12; index += 1) standardFonts[`Font-${index}.pfb`] = "AA==";
  return { version: "5.7.284", script: "var pdfjsLib={},pdfjsWorker={};" + " ".repeat(500_000),
    scriptSha256Hex: "a".repeat(64), cMaps, cMapByteSize: 1_167_747, cMapSha256Hex: "b".repeat(64),
    standardFonts, standardFontByteSize: 780_306, standardFontSha256Hex: "c".repeat(64) };
});

vi.mock("./pdfjs-runtime.pdfjs", () => ({ default: runtime }));

const bridge = vi.hoisted(() => ({
  appState: "active",
  mounts: 0,
  onAppStateChange: ((_state: string): void => undefined),
  onResourcePressure: (() => undefined) as () => void,
  props: undefined as undefined | {
    testID: string;
    allowFileAccess: boolean;
    allowFileAccessFromFileURLs: boolean;
    allowUniversalAccessFromFileURLs: boolean;
    textInteractionEnabled: boolean;
    onContentProcessDidTerminate: () => void;
    onError: () => void;
    onMessage: (event: { nativeEvent: { data: string } }) => void;
    onRenderProcessGone: () => boolean;
    source: { html: string; baseUrl: string };
  },
  postMessage: vi.fn<(value: string) => void>(),
  stopLoading: vi.fn<() => void>()
}));

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  type NativeProps = {
    children?: import("react").ReactNode; onPress?: () => void; disabled?: boolean;
    accessibilityLabel?: string; accessibilityRole?: string; accessibilityState?: { selected?: boolean };
  };
  return {
    AppState: {
      get currentState() { return bridge.appState; },
      addEventListener: (_type: string, listener: (state: string) => void) => {
        bridge.onAppStateChange = listener;
        return { remove: () => { bridge.onAppStateChange = () => undefined; } };
      }
    },
    Pressable: (props: NativeProps) => createElement("button", { disabled: props.disabled, onClick: props.onPress,
      "aria-label": props.accessibilityLabel, "aria-pressed": props.accessibilityState?.selected }, props.children),
    StyleSheet: { create: (value: unknown) => value },
    Text: (props: NativeProps) => createElement("span", { "aria-label": props.accessibilityLabel }, props.children),
    View: (props: NativeProps) => createElement("div", { "aria-label": props.accessibilityLabel, role: props.accessibilityRole }, props.children)
  };
});

vi.mock("./mobile-resource-pressure", () => ({
  mobileResourcePressureSupported: () => true,
  subscribeMobileResourcePressure: (listener: () => void) => {
    bridge.onResourcePressure = listener;
    return { remove: () => { bridge.onResourcePressure = () => undefined; } };
  }
}));

vi.mock("react-native-webview", async () => {
  const { forwardRef, useEffect, useImperativeHandle } = await import("react");
  return {
    WebView: forwardRef((props: NonNullable<typeof bridge.props>, ref) => {
      bridge.props = props;
      useImperativeHandle(ref, () => ({ postMessage: bridge.postMessage, stopLoading: bridge.stopLoading }), []);
      useEffect(() => { bridge.mounts += 1; }, []);
      return null;
    })
  };
});

let root: Root | undefined;

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  root = undefined;
  bridge.appState = "active";
  bridge.mounts = 0;
  bridge.props = undefined;
  bridge.postMessage.mockReset();
  bridge.stopLoading.mockReset();
  bridge.onAppStateChange = () => undefined;
  bridge.onResourcePressure = () => undefined;
});

describe("MobilePdfViewer", () => {
  it("redelivers Find once to the original reader until acknowledged and retires it with the viewer", async () => {
    const host = document.createElement("div"), instanceId = "find";
    root = createRoot(host);
    await act(async () => root!.render(createElement(MobilePdfViewer, {
      accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80,
      fileName: "preview-find.pdf", ink: "#111111", instanceId, locale: "en", muted: "#666666",
      sha256Hex: "a".repeat(64), surface: "#f5f5f5", title: "Proof", uri: "file:///cache/joko-pdf-preview/preview-find.pdf",
      readerDriver: { open: async () => ({ byteSize: 80, read: vi.fn(), close: vi.fn() }) }
    })));
    const status = { type: "joko-pdf-viewer/status", instanceId, state: "complete", pageCount: 1, currentPage: 1,
      renderedPages: 1, zoomPercent: 100, error: null, canFind: true };
    await message({ ...status, state: "ready", pageCount: 0, currentPage: 0, renderedPages: 0, canFind: false });
    await message(status);
    const find = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Find")!;
    const sent = () => bridge.postMessage.mock.calls.map(([text]) => JSON.parse(text))
      .filter(item => item.command === "find").map(item => item.sequence);
    vi.useFakeTimers();
    try {
      act(() => find.click());
      expect(lastCommand()).toMatchObject({ instanceId, command: "find", sequence: 1, open: true });
      await message({ ...status, instanceId: "another", findSequence: 1 });
      expect(find.getAttribute("aria-pressed")).toBe("false");
      act(() => { vi.advanceTimersByTime(1800); });
      expect(sent()).toEqual([1, 1]);
      act(() => find.click());
      expect(lastCommand()).toMatchObject({ instanceId, sequence: 2, open: true });
      await message({ ...status, findSequence: 2, findOpen: true });
      expect(find.getAttribute("aria-pressed")).toBe("true");
      act(() => { vi.advanceTimersByTime(1800); });
      expect(sent()).toEqual([1, 1, 2]);
      act(() => find.click());
      expect(lastCommand()).toMatchObject({ instanceId, sequence: 3, open: false });
      act(() => bridge.onResourcePressure());
      act(() => { vi.advanceTimersByTime(1800); });
      expect(sent()).toEqual([1, 1, 2, 3]);
    } finally { vi.useRealTimers(); }
  });

  it.each(["native", "document", "read", "ack"] as const)(
    "retires a failed PDF renderer once and rejects its late callbacks after an explicit retry (%s)", async stage => {
      const host = document.createElement("div"), close = vi.fn(), onStatusChange = vi.fn();
      const open = vi.fn(async () => ({ byteSize: 80, read: () => new Uint8Array(80), close }));
      if (stage === "read") open.mockRejectedValueOnce(new Error("private reader failure"));
      root = createRoot(host);
      await act(async () => root!.render(createElement(MobilePdfViewer, {
        accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80,
        fileName: "preview-pdf-retry.pdf", ink: "#111111", instanceId: "pdf-retry", locale: "en", muted: "#666666",
        onStatusChange, readerDriver: { open }, sha256Hex: "a".repeat(64), surface: "#f5f5f5", title: "Retry",
        uri: "file:///cache/joko-pdf-preview/preview-pdf-retry.pdf"
      })));
      const original = bridge.props!;
      expect(original.testID).toBe("files.pdf.viewer");
      const ready = { type: "joko-pdf-viewer/status", instanceId: "pdf-retry", state: "ready",
        pageCount: 0, currentPage: 0, renderedPages: 0, zoomPercent: 100, error: null };
      await message(ready);
      if (stage === "native") act(() => original.onError());
      if (stage === "document") await message({ ...ready, state: "error", error: "Cannot open document" });
      if (stage === "ack") await message({ type: "joko-pdf-viewer/ack", instanceId: "pdf-retry", command: "chunk", index: 3 });
      await vi.waitFor(() => expect(bridge.stopLoading).toHaveBeenCalledOnce());
      expect(close).toHaveBeenCalledTimes(stage === "read" ? 0 : 1);
      expect(lastCommand()).toMatchObject({ command: "dispose", instanceId: "pdf-retry" });
      expect(onStatusChange).toHaveBeenLastCalledWith(expect.objectContaining({ state: "error" }));
      expect(host.textContent).not.toContain("private reader failure");
      const late = () => {
        original.onError(); original.onContentProcessDidTerminate();
        original.onMessage({ nativeEvent: { data: JSON.stringify({ ...ready, state: "complete", pageCount: 1, currentPage: 1, renderedPages: 1 }) } });
      };
      act(late);
      act(() => { bridge.onAppStateChange("background"); bridge.onAppStateChange("active"); bridge.onResourcePressure(); });
      expect(bridge.mounts).toBe(1);
      expect(onStatusChange).toHaveBeenCalledTimes(2);
      const retry = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Retry");
      expect(retry).toBeDefined();
      act(() => retry!.click());
      expect(bridge.mounts).toBe(2);
      expect(bridge.props).not.toBe(original);
      await message(ready);
      act(late);
      expect(bridge.stopLoading).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledTimes(2);
      expect(lastCommand()).toMatchObject({ command: "begin", instanceId: "pdf-retry" });
      expect(onStatusChange).toHaveBeenLastCalledWith(expect.objectContaining({ state: "ready" }));
    });

  it("offers a retry when the offline PDF runtime is invalid without mounting or reading the file", async () => {
    const host = document.createElement("div"), onStatusChange = vi.fn(), open = vi.fn();
    const original = runtime.script;
    root = createRoot(host);
    try {
      runtime.script = "";
      await act(async () => root!.render(createElement(MobilePdfViewer, {
        accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80, fileName: "preview-pdf-runtime.pdf",
        ink: "#111111", instanceId: "pdf-runtime", locale: "en", muted: "#666666", onStatusChange, readerDriver: { open },
        sha256Hex: "a".repeat(64), surface: "#f5f5f5", title: "Runtime", uri: "file:///cache/joko-pdf-preview/preview-pdf-runtime.pdf"
      })));
      expect(onStatusChange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "error" }));
      expect(open).not.toHaveBeenCalled();
      expect(bridge.mounts).toBe(0);
    } finally { runtime.script = original; }
    const retry = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Retry")!;
    act(() => { retry.click(); retry.click(); });
    expect(bridge.mounts).toBe(1);
    expect(bridge.props?.source.html).toContain("pdfjsLib");
    expect(open).not.toHaveBeenCalled();
  });

  it("releases a late PDF reader exactly once after a failed page is replaced during open", async () => {
    const host = document.createElement("div"), close = vi.fn(), read = vi.fn(), nextClose = vi.fn();
    let resolveOpen!: (reader: MobilePdfChunkReader) => void;
    const open = vi.fn(async (): Promise<MobilePdfChunkReader> => ({ byteSize: 80, read, close: nextClose }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveOpen = resolve; }));
    root = createRoot(host);
    await act(async () => root!.render(createElement(MobilePdfViewer, {
      accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80, fileName: "preview-pdf-opening.pdf",
      ink: "#111111", instanceId: "pdf-opening", locale: "en", muted: "#666666", readerDriver: { open },
      sha256Hex: "a".repeat(64), surface: "#f5f5f5", title: "Open", uri: "file:///cache/joko-pdf-preview/preview-pdf-opening.pdf"
    })));
    const ready = { type: "joko-pdf-viewer/status", instanceId: "pdf-opening", state: "ready",
      pageCount: 0, currentPage: 0, renderedPages: 0, zoomPercent: 100, error: null };
    await message(ready);
    act(() => bridge.props!.onError());
    act(() => Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Retry")!.click());
    await message(ready);
    resolveOpen({ byteSize: 80, read, close });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(nextClose).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(bridge.postMessage.mock.calls.map(([value]) => JSON.parse(value).command)).toEqual(["dispose", "begin"]);
  });

  it("accepts only current relative file swipes outside zoom or password entry", async () => {
    const navigate = vi.fn(), instanceId = "active";
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(createElement(MobileFileNavigation.Provider, { value: navigate },
      createElement(MobilePdfViewer, { accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80,
        fileName: "preview-active.pdf", ink: "#111111", instanceId, locale: "en", muted: "#666666",
        sha256Hex: "a".repeat(64), surface: "#f5f5f5", title: "Proof", uri: "file:///cache/joko-pdf-preview/preview-active.pdf",
        readerDriver: { open: async () => ({ byteSize: 80, read: vi.fn(), close: vi.fn() }) } }))));
    const status = { type: "joko-pdf-viewer/status", instanceId, state: "complete", pageCount: 1, currentPage: 1,
      renderedPages: 1, zoomPercent: 100, error: null };
    const swipe = { type: "joko-pdf-viewer/file-swipe", instanceId, direction: "previous" };
    await message({ ...status, state: "ready", pageCount: 0, currentPage: 0, renderedPages: 0 });
    await message(swipe);
    await message({ ...status, state: "password" });
    await message(swipe);
    await message({ ...status, zoomPercent: 101 });
    await message(swipe);
    await message(status);
    for (const invalid of [{ instanceId: "stale" }, { direction: "target" }, { pageKey: "foreign" }]) await message({ ...swipe, ...invalid });
    expect(navigate).not.toHaveBeenCalled();
    await message(swipe);
    expect(navigate).toHaveBeenCalledExactlyOnceWith("previous");
    await message({ ...status, zoomPercent: 75 });
    await message({ ...swipe, direction: "next" });
    expect(navigate).toHaveBeenLastCalledWith("next");
    const old = bridge.props!;
    act(() => bridge.onResourcePressure());
    await act(async () => old.onMessage({ nativeEvent: { data: JSON.stringify(swipe) } }));
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("streams only after exact ready/acks, exposes no file authority and bounds process recovery", async () => {
    const bytes = new Uint8Array(80).fill(7);
    const close = vi.fn();
    const driver: MobilePdfChunkFileDriver = {
      async open() {
        let offset = 0;
        return { byteSize: bytes.byteLength, read(maximum) {
          const chunk = bytes.slice(offset, offset + maximum); offset += chunk.byteLength; return chunk;
        }, close };
      }
    };
    const onStatusChange = vi.fn();
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(createElement(MobilePdfViewer, {
      accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80,
      fileName: "preview-pdf-1.pdf", ink: "#111111", instanceId: "pdf-1", locale: "en", muted: "#666666",
      onStatusChange, readerDriver: driver, sha256Hex: "a".repeat(64), surface: "#f5f5f5",
      title: "Proof", uri: "file:///cache/joko-pdf-preview/preview-pdf-1.pdf"
    })));

    expect(bridge.mounts).toBe(1);
    expect(bridge.props).toMatchObject({ allowFileAccess: false, allowFileAccessFromFileURLs: false, textInteractionEnabled: true,
      allowUniversalAccessFromFileURLs: false });
    expect(bridge.props?.source.html).not.toContain("file:///cache");
    await message({ type: "joko-pdf-viewer/status", instanceId: "pdf-1", state: "ready",
      pageCount: 0, currentPage: 0, renderedPages: 0, zoomPercent: 100, error: null });
    expect(lastCommand()).toMatchObject({ command: "begin", instanceId: "pdf-1", byteSize: 80 });
    await message({ type: "joko-pdf-viewer/ack", instanceId: "pdf-1", command: "begin", index: -1 });
    expect(lastCommand()).toMatchObject({ command: "chunk", index: 0, offset: 0 });
    await message({ type: "joko-pdf-viewer/ack", instanceId: "pdf-1", command: "chunk", index: 0 });
    expect(lastCommand()).toMatchObject({ command: "commit" });
    await message({ type: "joko-pdf-viewer/ack", instanceId: "pdf-1", command: "commit", index: 0 });
    expect(close).toHaveBeenCalledOnce();

    await message({ type: "joko-pdf-viewer/status", instanceId: "forged", state: "complete",
      pageCount: 1, currentPage: 1, renderedPages: 1, zoomPercent: 100, error: null });
    expect(onStatusChange).toHaveBeenCalledTimes(1);

    act(() => { bridge.appState = "background"; bridge.onAppStateChange("background"); });
    expect(lastCommand()).toMatchObject({ command: "dispose" });
    expect(bridge.stopLoading).toHaveBeenCalled();
    act(() => { bridge.appState = "active"; bridge.onAppStateChange("active"); });
    expect(bridge.mounts).toBe(2);
    act(() => { bridge.props?.onRenderProcessGone(); });
    expect(bridge.mounts).toBe(3);
    act(() => { bridge.props?.onRenderProcessGone(); });
    expect(onStatusChange).toHaveBeenLastCalledWith(expect.objectContaining({ state: "error" }));
  });

  it.each(["pressure", "owner"])("reads just the original PDF tail and retires its handle on %s", async reason => {
    const owner = new AbortController();
    const byteSize = 8 * mobilePdfBlockBytes + 1, instanceId = "large", sha256Hex = "f".repeat(64);
    const close = vi.fn(), read = vi.fn(), readBlock = vi.fn(async () => new Uint8Array([5]));
    const rangeIndex = { fileSha256Hex: sha256Hex, leaseId: instanceId, hashes: Array.from({ length: 9 }, (_, i) => String(i).repeat(64)) };
    const ready = { type: "joko-pdf-viewer/status", instanceId, state: "ready",
      pageCount: 0, currentPage: 0, renderedPages: 0, zoomPercent: 100, error: null };
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(createElement(MobilePdfViewer, {
      accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize,
      fileName: "preview-large.pdf", ink: "#111111", instanceId, locale: "en", muted: "#666666",
      readerDriver: { open: async () => ({ byteSize, readBlock, close, read }) },
      sha256Hex, rangeIndex, readerSignal: owner.signal, surface: "#f5f5f5", title: "Large", uri: "file:///cache/joko-pdf-preview/preview-large.pdf"
    })));
    const retired = bridge.props!;
    await message(ready);
    expect(lastCommand()).toMatchObject({ command: "begin", rangeHashes: rangeIndex.hashes });
    await message({ type: "joko-pdf-viewer/ack", instanceId, command: "begin", index: -1 });
    expect(read).not.toHaveBeenCalled();
    expect(readBlock).not.toHaveBeenCalled();
    const request = { type: "joko-pdf-viewer/range", instanceId, block: 8, index: 0 };
    await message(request);
    expect(readBlock).toHaveBeenCalledExactlyOnceWith(8 * mobilePdfBlockBytes, 1, rangeIndex.hashes[8]);
    expect(lastCommand()).toMatchObject({ command: "chunk", index: 0, offset: 8 * mobilePdfBlockBytes, base64: "BQ==" });
    expect(close).not.toHaveBeenCalled();
    act(() => reason === "pressure" ? bridge.onResourcePressure() : owner.abort());
    expect(close).toHaveBeenCalledOnce();
    await act(async () => retired.onMessage({ nativeEvent: { data: JSON.stringify({ ...request, index: 1 }) } }));
    expect(readBlock).toHaveBeenCalledOnce();
    expect(lastCommand()).toMatchObject({ command: "dispose", instanceId });
  });

  it("aborts transfer on native pressure and rejects retired renderer callbacks", async () => {
    let resolveOpen!: (value: { byteSize: number; read(maximum: number): Uint8Array; close(): void }) => void;
    const close = vi.fn();
    const onStatusChange = vi.fn();
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(createElement(MobilePdfViewer, {
      accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80,
      fileName: "preview-pdf-pressure.pdf", ink: "#111111", instanceId: "pdf-pressure", locale: "en", muted: "#666666",
      onStatusChange, readerDriver: { open: async () => new Promise<MobilePdfChunkReader>((resolve) => {
        resolveOpen = resolve;
      }) },
      sha256Hex: "a".repeat(64), surface: "#f5f5f5", title: "Pressure",
      uri: "file:///cache/joko-pdf-preview/preview-pdf-pressure.pdf"
    })));
    await message({ type: "joko-pdf-viewer/status", instanceId: "pdf-pressure", state: "ready",
      pageCount: 0, currentPage: 0, renderedPages: 0, zoomPercent: 100, error: null });
    const retired = bridge.props;
    act(() => bridge.onResourcePressure());
    resolveOpen({ byteSize: 80, read: () => new Uint8Array(80), close });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    await act(async () => retired?.onMessage({ nativeEvent: { data: JSON.stringify({
      type: "joko-pdf-viewer/status", instanceId: "pdf-pressure", state: "complete",
      pageCount: 1, currentPage: 1, renderedPages: 1, zoomPercent: 100, error: null
    }) } }));
    expect(onStatusChange).not.toHaveBeenCalledWith(expect.objectContaining({ state: "complete" }));
  });

  it("seeds a recovered view with the same private file's page and exact zoom mode", async () => {
    root = createRoot(document.createElement("div"));
    const render = (sha256Hex: string) => createElement(MobilePdfViewer, {
      accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80,
      fileName: "preview-pdf.pdf", ink: "#111111", instanceId: "pdf-view", locale: "en", muted: "#666666",
      sha256Hex, surface: "#f5f5f5", title: "Proof", uri: "file:///cache/joko-pdf-preview/preview-pdf.pdf"
    });
    await act(async () => root!.render(render("a".repeat(64))));
    const initial = bridge.props?.source;
    await message({ type: "joko-pdf-viewer/position", instanceId: "pdf-view", page: 2, zoomPercent: 100, fitToWidth: false });
    expect(bridge.props?.source).toBe(initial);
    act(() => bridge.onResourcePressure());
    expect(bridge.mounts).toBe(2);
    expect(bridge.props?.source.html).toContain("var fit = false;");
    expect(bridge.props?.source.html).toContain("currentPage = Math.min(2, pageCount);");

    await act(async () => root!.render(render("b".repeat(64))));
    expect(bridge.mounts).toBe(3);
    expect(bridge.props?.source.html).toContain("var fit = true;");
    expect(bridge.props?.source.html).toContain("currentPage = Math.min(1, pageCount);");
  });

  it("disposes the exact renderer before replacing its owner presentation", () => {
    root = createRoot(document.createElement("div"));
    const render = (surface: string) => createElement(MobilePdfViewer, {
      accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80,
      fileName: "preview-pdf-owner.pdf", ink: "#111111", instanceId: "pdf-owner", locale: "en" as const,
      muted: "#666666", sha256Hex: "a".repeat(64), surface, title: "Owner",
      uri: "file:///cache/joko-pdf-preview/preview-pdf-owner.pdf"
    });
    act(() => root!.render(render("#f5f5f5")));
    act(() => root!.render(render("#eeeeee")));
    expect(lastCommand()).toMatchObject({ command: "dispose", instanceId: "pdf-owner" });
    expect(bridge.stopLoading).toHaveBeenCalledOnce();
    expect(bridge.mounts).toBe(2);
  });

  it("disposes and stops loading when the exact preview unmounts", () => {
    const driver: MobilePdfChunkFileDriver = { async open() {
      return { byteSize: 80, read: () => new Uint8Array(80), close: () => undefined };
    } };
    root = createRoot(document.createElement("div"));
    act(() => root!.render(createElement(MobilePdfViewer, {
      accent: "#3366ff", background: "#ffffff", border: "#dddddd", byteSize: 80,
      fileName: "preview-pdf-2.pdf", ink: "#111111", instanceId: "pdf-2", locale: "en", muted: "#666666",
      readerDriver: driver, sha256Hex: "a".repeat(64), surface: "#f5f5f5", title: "Proof",
      uri: "file:///cache/joko-pdf-preview/preview-pdf-2.pdf"
    })));
    act(() => root!.unmount());
    root = undefined;
    expect(lastCommand()).toMatchObject({ command: "dispose", instanceId: "pdf-2" });
    expect(bridge.stopLoading).toHaveBeenCalled();
  });
});

async function message(value: object): Promise<void> {
  await act(async () => {
    bridge.props?.onMessage({ nativeEvent: { data: JSON.stringify(value) } });
    await Promise.resolve();
  });
}

function lastCommand(): Record<string, unknown> {
  return JSON.parse(bridge.postMessage.mock.calls.at(-1)![0]) as Record<string, unknown>;
}
