// @vitest-environment jsdom
import { act, createElement, forwardRef, useContext, useImperativeHandle, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { ArtifactSchema, FileKind, WorkspaceEntrySchema } from "@joko/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileFilesPreviewPager } from "./MobileFilesPreviewPager";
import { MobileFileNavigation } from "./mobile-file-navigation";
import { MobileFileTextPreview, type MobileFileTextView } from "./MobileFileTextPreview";
import { mobileFilesPreviewCanSwipe, mobileGeneratedPreviewPages, mobileWorkspacePreviewPages, type MobileFilesPreviewPager as Pager } from "./mobile-files-preview-pager";
import type { MobileFilePreview } from "./workspace-files";

interface ListProps {
  horizontal?: boolean; data: readonly unknown[]; scrollEnabled?: boolean;
  renderItem(value: { item: unknown; index: number }): ReactNode;
  getItemLayout(data: unknown, index: number): { length: number; offset: number; index: number };
  onMomentumScrollEnd(event: { nativeEvent: { layoutMeasurement: { width: number }; contentOffset: { x: number } } }): void;
}
const native = vi.hoisted(() => ({
  width: 360, scroll: vi.fn(),
  presses: new Map<string, () => void>(),
  pager: undefined as ListProps | undefined,
  layout: undefined as ((event: { nativeEvent: { layout: { width: number } } }) => void) | undefined
}));
vi.mock("./rich-markdown-runtime.richjs", () => ({ default: { mermaidScript: "", katexScript: "", katexCss: "" } }));
vi.mock("./drawio-viewer-runtime.drawiojs", () => ({ default: { script: "", scriptSha256Hex: "" } }));
vi.mock("./mobile-resource-pressure", () => ({ mobileResourcePressureSupported: () => true,
  subscribeMobileResourcePressure: () => ({ remove() {} }) }));
vi.mock("react-native-webview", () => ({ WebView: forwardRef(({ source }: { source: { html: string } }, ref) => {
  useImperativeHandle(ref, () => ({ injectJavaScript() {} }));
  return createElement("div", { "data-html": source.html });
}) }));
vi.mock("react-native", () => ({
  View: ({ children, onLayout }: { children?: ReactNode; onLayout?: typeof native.layout }) => {
    if (onLayout) native.layout = onLayout; return createElement("div", {}, children);
  },
  Text: ({ children }: { children?: ReactNode }) => createElement("span", {}, children),
  Pressable: ({ children, onPress, accessibilityLabel, disabled }: {
    children?: ReactNode; onPress(): void; accessibilityLabel?: string; disabled?: boolean
  }) => {
    if (accessibilityLabel) native.presses.set(accessibilityLabel, onPress);
    return createElement("button", { onClick: onPress, "aria-label": accessibilityLabel, disabled }, children);
  },
  FlatList: forwardRef((props: ListProps, ref) => {
    if (props.horizontal) native.pager = props;
    useImperativeHandle(ref, () => ({ scrollToOffset: native.scroll, scrollToIndex() {} }));
    return createElement("div", { "data-horizontal": props.horizontal }, props.data.map((item, index) =>
      createElement("div", { key: index }, props.renderItem({ item, index }))));
  }),
  useWindowDimensions: () => ({ width: native.width, height: 800, scale: 1, fontScale: 1 }),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Platform: { select: (options: { android: string }) => options.android },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) }, Linking: { openURL: vi.fn(), canOpenURL: vi.fn() }
}));
const colors = { ink: "#111111", muted: "#666666", accent: "#ff9800", negative: "#cc634e", surface: "#fafafa", background: "#ffffff", border: "#cccccc" };
const pages = mobileGeneratedPreviewPages(["gamma", "alpha", "beta"].map((name) => create(ArtifactSchema, {
  artifactId: name, sessionId: "session", title: name,
  blob: { blobId: name, fileName: name + ".txt", mediaType: "text/plain", byteSize: 4n, sha256Hex: "a".repeat(64) }
})), "name", "beta");
const pager: Pager = { id: "window", pages, index: 1, sort: "name" };
const momentum = (list: ListProps, index: number, width: number) =>
  list.onMomentumScrollEnd({ nativeEvent: { layoutMeasurement: { width }, contentOffset: { x: index * width } } });

describe("native Files preview paging", () => {
  beforeEach(() => {
    native.width = 360; native.scroll.mockClear(); native.presses.clear(); native.pager = undefined; native.layout = undefined;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => { callback(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the active reader mounted but retires file actions and swipes during a website visit", async () => {
    const node = document.createElement("div"), root = createRoot(node);
    const copy = vi.fn(), navigate = vi.fn();
    const render = (hideControls: boolean) => createElement(MobileFilesPreviewPager, {
      pager, colors, locale: "en", disabled: false, hideControls, canSwipe: true, copyLabel: "Copy path", copyStatus: "Copied.",
      onCopy: copy, onNavigate: navigate, children: createElement("div", { "data-reader": true })
    });
    try {
      await act(async () => root.render(render(false)));
      const reader = node.querySelector("[data-reader]"), oldCopy = native.presses.get("Copy path")!;
      expect(reader).toBeTruthy();
      await act(async () => root.render(render(true)));
      expect(node.querySelector("[data-reader]")).toBe(reader);
      expect(node.querySelector("button")).toBeNull();
      expect(node.textContent).not.toContain("Copied.");
      expect(native.pager!.scrollEnabled).toBe(false);
      await act(async () => { oldCopy(); momentum(native.pager!, 0, 360); });
      expect(copy).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
      await act(async () => root.render(render(false)));
      expect(node.querySelector("[data-reader]")).toBe(reader);
      expect(node.querySelector('[aria-label="Copy path"]')).toBeTruthy();
    } finally { await act(async () => root.unmount()); }
  });

  it("mounts only the selected reader, synchronizes controls and anchors its source through layout, rotation and retired native callbacks", async () => {
    const node = document.createElement("div"); const root = createRoot(node); const navigate = vi.fn(); const copy = vi.fn();
    const render = (value: Pager, disabled = false) => createElement(MobileFilesPreviewPager, {
      pager: value, colors, locale: "en", disabled, canSwipe: true, copyLabel: "Copy filename", copyStatus: "Copied.", onCopy: copy, onNavigate: navigate,
      children: createElement("div", { "data-reader": true }, value.pages[value.index]!.title)
    });
    await act(async () => { root.render(render(pager)); });
    expect(node.querySelectorAll("[data-reader]")).toHaveLength(1); expect(node.textContent).toContain("2 of 3"); expect(node.textContent).toContain("Copied.");
    expect(native.scroll).toHaveBeenLastCalledWith({ offset: 360, animated: false });
    const old = native.pager!; const oldLayout = native.layout!; const oldCopy = native.presses.get("Copy filename")!;
    await act(async () => oldCopy()); expect(copy).toHaveBeenCalledOnce();
    await act(async () => { node.querySelector<HTMLButtonElement>('[aria-label="Next file"]')!.click(); });
    expect(navigate).toHaveBeenLastCalledWith("window", pages[2]!.key);
    await act(async () => { root.render(render({ ...pager, index: 2 })); });
    await act(async () => oldCopy()); expect(copy).toHaveBeenCalledOnce();
    expect(node.textContent).toContain("3 of 3"); expect(node.querySelector<HTMLButtonElement>('[aria-label="Next file"]')!.disabled).toBe(true);
    expect(native.scroll).toHaveBeenLastCalledWith({ offset: 720, animated: false });
    navigate.mockClear(); await act(async () => { momentum(old, 0, 360); oldLayout({ nativeEvent: { layout: { width: 20 } } }); });
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => { native.layout!({ nativeEvent: { layout: { width: 320 } } }); });
    expect(native.pager!.getItemLayout(null, 2)).toEqual({ length: 320, offset: 640, index: 2 });
    const beforeRotation = native.pager!;
    native.width = 640; await act(async () => { root.render(render({ ...pager, index: 2 })); });
    expect(native.scroll).toHaveBeenLastCalledWith({ offset: 1280, animated: false });
    await act(async () => { momentum(beforeRotation, 0, 320); momentum(native.pager!, 1, 320); });
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => { momentum(native.pager!, 1, 640); }); expect(navigate).toHaveBeenLastCalledWith("window", pages[1]!.key);
    navigate.mockClear(); await act(async () => { root.render(render({ ...pager, index: 2 }, true)); });
    expect(native.pager!.scrollEnabled).toBe(false);
    expect(node.querySelector<HTMLButtonElement>('[aria-label="Copy filename"]')!.disabled).toBe(true);
    await act(async () => { momentum(native.pager!, 0, 640); });
    expect(navigate).not.toHaveBeenCalled();
    const retired = native.pager!; await act(async () => { root.unmount(); momentum(retired, 0, 640); });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("resolves reader swipes against the active file window and discards old or blocked destinations", async () => {
    const root = createRoot(document.createElement("div")), navigate = vi.fn();
    let turn: ((direction: "next" | "previous") => void) | undefined;
    function Reader() { turn = useContext(MobileFileNavigation); return null; }
    const render = (index: number, disabled = false) => act(async () => root.render(createElement(MobileFilesPreviewPager, {
      pager: { ...pager, index }, colors, locale: "en", disabled, canSwipe: false, onNavigate: navigate,
      children: createElement(Reader)
    })));
    await render(1);
    const old = turn!;
    expect(native.pager?.scrollEnabled).toBe(false);
    old("next");
    expect(navigate).toHaveBeenCalledExactlyOnceWith("window", pages[2]!.key);
    await render(2);
    navigate.mockClear();
    old("previous"); turn!("next");
    expect(navigate).not.toHaveBeenCalled();
    turn!("previous");
    expect(navigate).toHaveBeenCalledExactlyOnceWith("window", pages[1]!.key);
    const last = turn!;
    await render(2, true);
    last("previous");
    expect(turn).toBeUndefined();
    expect(navigate).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
  });

  it("gives rendered HTML and PDF their inner gestures while Source and explicit file buttons remain usable", async () => {
    const text = "<button>HTML</button>"; const size = BigInt(new TextEncoder().encode(text).length);
    const html: MobileFilePreview = { kind: "text", title: "Page", sourceLabel: "page.html", fileName: "page.html", mediaType: "text/html",
      byteSize: size, revisionKey: "html-r1", text, languageId: "", startByte: 0n, endByte: size, totalLines: 1, truncated: false };
    const pdf: MobileFilePreview = { kind: "pdf", title: "PDF", sourceLabel: "page.pdf", mediaType: "application/pdf", byteSize: 1n, revisionKey: "pdf-r1",
      leaseId: "pdf", profileId: "profile", uri: "file:///pdf/page.pdf", fileName: "page.pdf", localByteSize: 1, sha256Hex: "a".repeat(64) };
    const navigate = vi.fn(); const node = document.createElement("div"); const root = createRoot(node);
    function Reader({ preview }: { preview: MobileFilePreview }) {
      const [mode, setMode] = useState<MobileFileTextView>("rendered");
      return createElement(MobileFilesPreviewPager, { pager, colors, locale: "en", disabled: false,
        canSwipe: mobileFilesPreviewCanSwipe(preview, mode === "source"), onNavigate: navigate,
        children: preview.kind === "text" ? createElement(MobileFileTextPreview, { preview, colors, locale: "en", onViewChange: setMode })
          : createElement("div", { "data-pdf": true })
      });
    }
    await act(async () => { root.render(createElement(Reader, { preview: html })); });
    expect(native.pager!.scrollEnabled).toBe(false); expect(node.querySelector("[data-html]")).toBeTruthy();
    await act(async () => { momentum(native.pager!, 0, 360); }); expect(navigate).not.toHaveBeenCalled();
    await act(async () => { node.querySelector<HTMLButtonElement>('[aria-label="Next file"]')!.click(); });
    expect(navigate).toHaveBeenLastCalledWith("window", pages[2]!.key); navigate.mockClear();
    await act(async () => { node.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
    expect(native.pager!.scrollEnabled).toBe(true); expect(node.querySelector("[data-html]")).toBeNull();
    await act(async () => { momentum(native.pager!, 0, 360); }); expect(navigate).toHaveBeenLastCalledWith("window", pages[0]!.key);
    await act(async () => { root.render(createElement(Reader, { preview: pdf })); });
    expect(native.pager!.scrollEnabled).toBe(false); expect(node.querySelector("[data-pdf]")).toBeTruthy();
    navigate.mockClear(); await act(async () => { momentum(native.pager!, 0, 360); });
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => { root.unmount(); });
  });

  it("keeps .drawio.svg in regular preview pages and locks swipe only while rendered draw.io owns gestures", () => {
    const drawioSvgEntry = create(WorkspaceEntrySchema, {
      workspaceId: "workspace", relativePath: "docs/arch.drawio.svg", displayName: "arch.drawio.svg",
      kind: FileKind.REGULAR, mediaType: "image/svg+xml", revision: { opaqueRevision: "r1", byteSize: 42n }
    });
    const plainSvgEntry = create(WorkspaceEntrySchema, {
      workspaceId: "workspace", relativePath: "docs/icon.svg", displayName: "icon.svg",
      kind: FileKind.REGULAR, mediaType: "image/svg+xml", revision: { opaqueRevision: "r2", byteSize: 42n }
    });
    const workspacePages = mobileWorkspacePreviewPages([drawioSvgEntry, plainSvgEntry], "name", drawioSvgEntry, { kind: "workspace-entry", entry: drawioSvgEntry });
    expect(workspacePages.map(page => page.title)).toEqual(["arch.drawio.svg"]);
    const preview: MobileFilePreview = {
      kind: "text", title: "arch.drawio.svg", sourceLabel: "docs/arch.drawio.svg", workspacePath: "docs/arch.drawio.svg",
      fileName: "arch.drawio.svg", mediaType: "image/svg+xml", byteSize: 42n, revisionKey: "r1",
      workspaceEntry: drawioSvgEntry, text: "<svg/>", languageId: "xml", startByte: 0n, endByte: 42n, totalLines: 1, truncated: false
    };
    expect(mobileFilesPreviewCanSwipe(preview, false)).toBe(false);
    expect(mobileFilesPreviewCanSwipe(preview, true)).toBe(true);
  });
});
