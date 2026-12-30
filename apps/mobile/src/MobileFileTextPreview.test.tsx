// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { FileKind, WorkspaceEntrySchema } from "@joko/contracts";
import { createRequire } from "node:module";
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mobileTextDocument } from "./mobile-text-pages";
import { MobileFileTextPreview } from "./MobileFileTextPreview";
import type { MobileMarkdownResourceDescriptor } from "./mobile-markdown-resources";
import type { MobileClient } from "./mobile-client";
import { createOnShouldStartLoadWithRequest } from "react-native-webview/src/WebViewShared";
import type { MobileFileHtmlClient } from "./MobileFileHtmlPreview";
import type { MobileFileHtmlDescriptor } from "./mobile-file-html-reader";
import { useMobileFileTextActions } from "./use-mobile-file-text-actions";
import { MobileFilesClipboard, type MobileFilesClipboardLease } from "./mobile-files-clipboard";
import { workspaceEntryRevisionKey, type MobileFilePreview } from "./workspace-files";

const native = vi.hoisted(() => ({
  staticHtml: vi.fn<typeof import("./mobile-static-html").startStaticHtml>(),
  goBack: vi.fn(), goForward: vi.fn(), reload: vi.fn(),
  write: vi.fn(async (_text: string) => true), share: vi.fn(async (_value: unknown) => undefined),
  scrollToIndex: vi.fn(), scrollToOffset: vi.fn(), inject: vi.fn(), openURL: vi.fn(async (_url: string) => undefined), canOpenURL: vi.fn(async () => true),
  platform: "android", currentState: "active", appListeners: new Set<(value: string) => void>(), pressureListeners: new Set<() => void>(),
  layout: undefined as ((event: { nativeEvent: { lines: { text: string; y: number }[] } }) => void) | undefined,
  web: undefined as { testID?: string; source: { html: string; uri?: string }; originWhitelist: readonly string[]; onLoad?(event?: { nativeEvent: { url: string } }): void; onLoadEnd?(event?: { nativeEvent: { url: string } }): void; onHttpError?(): void;
    menuItems?: readonly { key: string; label: string }[];
    onNavigationStateChange?(state: { url: string; canGoBack: boolean; canGoForward: boolean }): void;
    onMessage?(event: { nativeEvent: { data: string } }): void;
    onCustomMenuSelection?(event: { nativeEvent: { key: string; label: string; selectedText: string } }): void;
    onContentProcessDidTerminate?(): void; onRenderProcessGone?(): void; onShouldStartLoadWithRequest(request: { url: string }): boolean } | undefined,
  list: undefined as { data: readonly string[]; onScrollToIndexFailed(info: { averageItemLength: number; index: number }): void } | undefined,
  address: undefined as { value: string; accessibilityLabel: string; onChangeText(value: string): void; onSubmitEditing(): void } | undefined
}));
vi.mock("./mobile-static-html", async (original) => ({ ...await original<typeof import("./mobile-static-html")>(), startStaticHtml: native.staticHtml }));
vi.mock("./rich-markdown-runtime.richjs", () => ({ default: { mermaidScript: "", katexScript: "", katexCss: "" } }));
vi.mock("./drawio-viewer-runtime.drawiojs", () => ({ default: { script: "", scriptSha256Hex: "" } }));
vi.mock("./mobile-resource-pressure", () => ({ mobileResourcePressureSupported: () => true, subscribeMobileResourcePressure: (listener: () => void) => {
  native.pressureListeners.add(listener); return { remove: () => native.pressureListeners.delete(listener) };
} }));
const workspaceBrowser = { clipboard: new MobileFilesClipboard(native.write) };
vi.mock("react-native-webview", () => ({ WebView: forwardRef((props: NonNullable<typeof native.web>, ref) => {
  useImperativeHandle(ref, () => ({ injectJavaScript: native.inject, goBack: native.goBack, goForward: native.goForward, reload: native.reload })); native.web = props;
  return createElement("div", { "data-document": props.source.html, "data-uri": props.source.uri });
}) }));
vi.mock("react-native", () => {
  const box = ({ children }: { children?: ReactNode }) => createElement("div", {}, children);
  return { View: box, Share: { share: native.share },
    ScrollView: ({ children, horizontal }: { children?: ReactNode; horizontal?: boolean }) =>
      createElement("div", { "data-horizontal": horizontal }, children),
    FlatList: forwardRef((props: { data: readonly string[]; initialNumToRender?: number; renderItem(value: { item: string; index: number }): ReactNode;
      onScrollToIndexFailed(info: { averageItemLength: number; index: number }): void }, ref) => {
      native.list = props; useImperativeHandle(ref, () => ({ scrollToIndex: native.scrollToIndex, scrollToOffset: native.scrollToOffset }));
      // Keep the complete source in data while respecting the native list's
      // initial render window instead of mounting thousands of DOM-only rows.
      return createElement("div", {}, props.data.slice(0, props.initialNumToRender ?? props.data.length)
        .map((item, index) => createElement("div", { key: index }, props.renderItem({ item, index }))));
    }),
    Text: ({ children, onTextLayout, selectable, accessibilityRole }: { children?: ReactNode; selectable?: boolean; accessibilityRole?: string;
      onTextLayout?: typeof native.layout }) => {
      if (onTextLayout) native.layout = onTextLayout;
      return createElement("span", { role: accessibilityRole, "data-selectable": selectable }, children);
    },
    Pressable: ({ children, onPress, accessibilityLabel, accessibilityState, disabled }: { children?: ReactNode; onPress(): void; accessibilityLabel?: string; disabled?: boolean;
      accessibilityState?: { selected?: boolean } }) => createElement("button", { onClick: onPress, "aria-label": accessibilityLabel,
        disabled, "aria-pressed": accessibilityState?.selected }, children),
    TextInput: forwardRef((props: NonNullable<typeof native.address>, ref) => {
      useImperativeHandle(ref, () => ({ blur: vi.fn() })); native.address = props;
      return createElement("input", { "aria-label": props.accessibilityLabel, readOnly: true, value: props.value });
    }),
    Linking: { openURL: native.openURL, canOpenURL: native.canOpenURL },
    Platform: { get OS() { return native.platform; }, select: (options: { android: string }) => options.android },
    StyleSheet: { create: (value: unknown) => value },
    AppState: { get currentState() { return native.currentState; }, addEventListener: (_type: string, listener: (state: string) => void) => {
      native.appListeners.add(listener); return { remove: () => native.appListeners.delete(listener) };
    } }
  };
});
const colors = { ink: "#111111", muted: "#666666", accent: "#ff9800", negative: "#cc634e", surface: "#fafafa", background: "#ffffff", border: "#cccccc" };
const base = { kind: "text" as const, title: "Source", sourceLabel: "source.txt", fileName: "source.txt", mediaType: "text/plain", byteSize: 25n,
  revisionKey: "source-r1", languageId: "", startByte: 0n, endByte: 25n, totalLines: 4, truncated: false };
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("native file reading", () => {
  beforeEach(() => { native.platform = "android"; native.currentState = "active"; native.scrollToIndex.mockClear(); native.inject.mockClear(); native.openURL.mockClear();
    native.goBack.mockClear(); native.goForward.mockClear(); native.reload.mockClear(); });

  const { JSDOM } = createRequire(import.meta.url)("jsdom");
  function diagram(fileName: string, text: string) {
    const path = "docs/" + fileName; const size = BigInt(new TextEncoder().encode(text).length);
    const workspaceEntry = create(WorkspaceEntrySchema, { workspaceId: "workspace", relativePath: path, displayName: fileName,
      kind: FileKind.REGULAR, mediaType: "text/plain", revision: { opaqueRevision: "file-1", byteSize: size } });
    const preview = { ...base, fileName, text, workspaceEntry, workspacePath: path, sourceLabel: path, byteSize: size, endByte: size,
      revisionKey: workspaceEntryRevisionKey(workspaceEntry.revision) };
    let owner: string | undefined = "original-files-owner"; let update: (() => void) | undefined;
    const client = {
      filesHtmlResourceOwnerKey: vi.fn(), prepareFilesHtmlSnapshot: vi.fn(), prepareFilesHtmlResources: vi.fn(), assertFilesHtmlResourcesCurrent: vi.fn(), releaseFilesHtmlResources: vi.fn(),
      filesMarkdownResourceOwnerKey: () => owner, prepareFilesMarkdownResources: vi.fn(),
      assertMarkdownResourcesCurrent: vi.fn(), releaseMarkdownResources: vi.fn(),
      subscribe: (listener: Parameters<MobileClient["subscribe"]>[0]) => {
        update = () => listener({} as MobileClient["state"]); return () => { update = undefined; };
      }
    };
    return { props: { preview, client, colors, locale: "en" as const }, revoke(nextOwner?: string) { owner = nextOwner; update?.(); } };
  }

  it.each(["plan.mmd", "plan.MERMAID"])("mounts the isolated zoomable diagram, keeps exact source and retires the old page: %s", async (fileName) => {
    const container = document.createElement("div"); const root = createRoot(container);
    const text = "\uFEFFflowchart LR\r\nA --> B\r\n%% </script><script>window.injected=true</script>";
    const { props, revoke } = diagram(fileName, text);
    const render = vi.fn(async (_id: string, _source: string) => ({ svg: '<svg><a href="https://invalid.test">ok</a></svg>' }));
    const initialize = vi.fn(); const receipts: string[] = [];
    try {
      await act(async () => { root.render(createElement(MobileFileTextPreview, props)); });
      expect(container.querySelector('[aria-label="Rendered"]')?.getAttribute("aria-pressed")).toBe("true");
      const reader = native.web!;
      expect(reader.testID).toBe("files.diagram.viewer");
      const dom = new JSDOM(reader.source.html, { runScripts: "dangerously", beforeParse(window: Window) {
        Object.assign(window, { jokoMermaid: { render, initialize }, ReactNativeWebView: { postMessage: (data: string) => receipts.push(data) } });
      } });
      try {
        await vi.waitFor(() => expect(dom.window.document.querySelector("#root.diagram svg")).not.toBeNull());
        expect(render).toHaveBeenCalledExactlyOnceWith("diagram", text.slice(1));
        expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: "strict", startOnLoad: false }));
        expect(dom.window.document.querySelector("a[href]")).toBeNull();
        expect(dom.window.injected).toBeUndefined();
        expect(dom.window.document.querySelector('meta[name="viewport"]')?.getAttribute("content")).toContain("maximum-scale=5");
        expect(dom.window.document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")).toContain("connect-src 'none'");
        await act(async () => { for (const data of receipts) reader.onMessage!({ nativeEvent: { data } }); });
      } finally { dom.window.close(); }
      const decision = vi.fn();
      const navigate = createOnShouldStartLoadWithRequest(decision, reader.originWhitelist, reader.onShouldStartLoadWithRequest);
      for (const url of ["https://invalid.test", "file:///private", "custom://other"]) {
        navigate({ nativeEvent: { url, lockIdentifier: 1 } } as Parameters<typeof navigate>[0]);
        expect(decision).toHaveBeenLastCalledWith(false, url, 1);
      }
      expect(native.openURL).not.toHaveBeenCalled(); expect(native.canOpenURL).not.toHaveBeenCalled();
      expect(props.client.prepareFilesHtmlResources).not.toHaveBeenCalled();
      expect(props.client.prepareFilesMarkdownResources).not.toHaveBeenCalled();
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
      expect(native.list!.data).toEqual(text.split("\r\n")); expect(container.querySelector("[data-document]")).toBeNull();
      expect(reader.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(false);
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Rendered"]')!.click(); });
      const current = native.web!;
      expect(current.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(true);
      await act(async () => { revoke(); });
      expect(current.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(false);
      expect(container.querySelector("[data-document]")).toBeNull();
      expect(container.querySelector('[aria-label="Source"]')).toBeNull();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it.each(["plan.mmd", "plan.drawio"])("retires the open source and copy action with workspace authority: %s", async (fileName) => {
    const container = document.createElement("div"); const root = createRoot(container);
    const { props, revoke } = diagram(fileName, "private diagram");
    const actions = { busy: false, copySource: vi.fn(), quote: vi.fn(), cancel: vi.fn() };
    try {
      await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props, actions })); });
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
      expect(container.textContent).toContain("private diagram");
      expect(container.querySelector('[aria-label="Copy source"]')).not.toBeNull();
      await act(async () => { revoke(); });
      expect(container.textContent).not.toContain("private diagram");
      expect(container.querySelector("button")).toBeNull();
      await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props, actions, themePreference: "dark" })); });
      expect(container.textContent).toBe("Preview unavailable");
      expect(container.querySelector("[data-document],button")).toBeNull();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it.each([["plan.mmd", "flowchart LR\nA-->B"], ["plan.drawio", "<mxfile/>"]])(
    "keeps the same document while zooming, panning and refreshing unrelated state for %s", async (fileName, text) => {
      const container = document.createElement("div"); const root = createRoot(container);
      const { props } = diagram(fileName, text);
      const render = async (changed: typeof colors) => {
        await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props, colors: changed })); });
      };
      await render(colors);
      const original = native.web!.source;
      const reordered = { border: colors.border, ...Object.fromEntries(Object.entries(colors).reverse()), warning: "#aaaaaa" };
      await render({ ...colors });
      expect(native.web!.source).toBe(original);
      await render({ ...reordered, ...colors });
      expect(native.web!.source).toBe(original);
      await render({ ...colors, surface: "#141414" });
      expect(native.web!.source).not.toBe(original);
      await act(async () => { root.unmount(); });
    }
  );

  it.each([
    ["ios", "plan.mmd", "flowchart LR\nA-->B", "onContentProcessDidTerminate"],
    ["android", "plan.drawio", "<mxfile><diagram>Plan</diagram></mxfile>", "onRenderProcessGone"]
  ] as const)("retires failed %s diagram callbacks and recovers only the original %s", async (platform, fileName, text, lost) => {
    native.platform = platform;
    const container = document.createElement("div"); const root = createRoot(container);
    const { props, revoke } = diagram(fileName, text);
    const status = (view: NonNullable<typeof native.web>, state: "error" | "ready") => {
      const instanceId = view.source.html.match(/instanceId="([^"]+)"/)?.[1];
      expect(instanceId).toBeTruthy();
      view.onMessage!({ nativeEvent: { data: JSON.stringify({ type: fileName === "plan.mmd" ? "joko-rich-markdown/status" : "joko-drawio/status",
        instanceId, state, height: 48 }) } });
    };
    const retry = async () => {
      expect(container.querySelector("[data-document]")).toBeNull();
      const button = container.querySelector<HTMLButtonElement>('[aria-label="Retry"]')!;
      await act(async () => button.click());
      expect(container.querySelector("[data-document]")).not.toBeNull();
      return native.web!;
    };
    const canLoad = (view: NonNullable<typeof native.web>) => view.onShouldStartLoadWithRequest({ url: "about:blank" });
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, props)));
      const first = native.web!;
      await act(async () => first[lost]!());
      const replacement = native.web!;
      expect(replacement.source.html).not.toBe(first.source.html);
      expect(canLoad(first)).toBe(false);
      expect(canLoad(replacement)).toBe(true);
      await act(async () => { status(first, "ready"); first[lost]!(); });
      expect(native.web!.source).toBe(replacement.source);
      await act(async () => replacement[lost]!());
      const retried = await retry();
      expect(canLoad(replacement)).toBe(false);
      await act(async () => status(retried, "error"));
      expect(canLoad(retried)).toBe(false);
      const next = await retry();
      await act(async () => next.onHttpError!());
      expect(canLoad(next)).toBe(false);
      const final = await retry();
      await act(async () => { status(next, "error"); next[lost]!(); status(final, "ready"); });
      expect(canLoad(final)).toBe(true);
      await act(async () => revoke());
      await act(async () => { final[lost]!(); status(final, "ready"); });
      expect(canLoad(final)).toBe(false);
      expect(container.querySelector("[data-document],button")).toBeNull();
      expect(container.textContent).toBe("Preview unavailable");
      expect(native.inject).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
  });

  it("requires a fresh preview after workspace replacement and keeps independent draw.io attachments usable", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const { props, revoke } = diagram("plan.drawio", "<mxfile><diagram/></mxfile>");
    try {
      await act(async () => { root.render(createElement(MobileFileTextPreview, props)); });
      const old = native.web!;
      await act(async () => { revoke("replacement-files-owner"); });
      expect(container.textContent).toBe("Preview unavailable");
      expect(old.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(false);
      await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props, preview: { ...props.preview } })); });
      expect(container.querySelector("[data-document]")).not.toBeNull();
      await act(async () => { root.render(createElement(MobileFileTextPreview, {
        ...props, client: undefined, preview: { ...props.preview, workspaceEntry: undefined, workspacePath: undefined }
      })); });
      expect(container.querySelector("[data-document]")).not.toBeNull();
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
      expect(native.list!.data).toEqual([props.preview.text]);
    } finally { await act(async () => { root.unmount(); }); }
  });

  it("retains diagram source after parsing fails and ignores the old renderer after switching files", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const first = diagram("broken.mmd", "not a diagram"); const second = diagram("next.mmd", "flowchart LR\nC --> D");
    try {
      await act(async () => { root.render(createElement(MobileFileTextPreview, first.props)); });
      const old = native.web!; const receipts: string[] = [];
      const render = vi.fn(async () => { throw new Error("Unrecognized diagram"); });
      const dom = new JSDOM(old.source.html, { runScripts: "dangerously", beforeParse(window: Window) {
        Object.assign(window, { jokoMermaid: { initialize: vi.fn(), render }, ReactNativeWebView: { postMessage: (data: string) => receipts.push(data) } });
      } });
      try {
        await vi.waitFor(() => expect(receipts.some((data) => JSON.parse(data).state === "error")).toBe(true));
        expect(render).toHaveBeenCalledWith("diagram", "not a diagram");
        await act(async () => { for (const data of receipts) old.onMessage!({ nativeEvent: { data } }); });
        expect(container.textContent).toContain("Could not render this file");
        await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Retry"]')!.click(); });
        const retried = native.web!.source;
        expect(retried.html).not.toBe(old.source.html);
        await act(async () => { for (const data of receipts) old.onMessage!({ nativeEvent: { data } }); });
        expect(native.web!.source).toBe(retried);
        expect(container.textContent).not.toContain("Could not render this file");
        await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
        expect(native.list!.data).toEqual(["not a diagram"]);
      } finally { dom.window.close(); }
      await act(async () => { root.render(createElement(MobileFileTextPreview, second.props)); });
      const current = native.web!;
      await act(async () => {
        for (const data of receipts) {
          old.onMessage!({ nativeEvent: { data } }); current.onMessage!({ nativeEvent: { data } });
        }
      });
      expect(container.querySelector("[data-document]")?.getAttribute("data-document")).toContain("C --&gt; D");
      expect(current.source.html).not.toContain("not a diagram");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it("opens a verified group Mermaid without granting loose .mmd files the group renderer", async () => {
    const host = document.createElement("div"); const root = createRoot(host);
    const bytes = new TextEncoder().encode("flowchart LR\nA --> B\n%% ".padEnd(1_100_000, "x"));
    const preview = { ...base, fileName: "plan.MMD", mediaType: "application/octet-stream", byteSize: BigInt(bytes.length),
      ...await mobileTextDocument(bytes, new AbortController().signal) };
    const props = { colors, preview, locale: "en" as const };
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, props)));
      expect(host.querySelector('[aria-label="Rendered"]')).toBeNull();
      await act(async () => root.render(createElement(MobileFileTextPreview, { ...props, groupAttachment: true })));
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Rendered"]')!.click());
      expect(host.querySelector("[data-document]")?.getAttribute("data-document")).toContain("joko-diagram:part:");
    } finally { await act(async () => root.unmount()); }
  });

  it.each(["plan.mmd", "layout.drawio"])("serves only the current large %s and falls back to its original paged source", async fileName => {
    const host = document.createElement("div"); const root = createRoot(host);
    const text = "large-private-source".repeat(115_000);
    const data = await mobileTextDocument(new TextEncoder().encode(text), new AbortController().signal);
    const { props, revoke } = diagram(fileName, text);
    const preview = { ...props.preview, ...data };
    const open = async () => { await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Rendered"]')!.click()); };
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { ...props, preview })));
      const reader = native.web!;
      const instance = reader.source.html.match(/instanceId="([^"]+)"/)?.[1];
      expect(instance).toBeTruthy();
      expect(reader.source.html).not.toContain("large-private-source");
      const ask = (index: number) => reader.onMessage!({ nativeEvent: { data: "joko-diagram:part:" + instance + ":" + index } });
      await act(async () => { ask(1); ask(0); ask(0); });
      expect(native.inject).toHaveBeenCalledOnce();
      await act(async () => reader.onMessage!({ nativeEvent: { data: JSON.stringify({
        type: fileName === "plan.mmd" ? "joko-rich-markdown/status" : "joko-drawio/status",
        instanceId: instance, state: "error", height: 36
      }) } }));
      expect(host.querySelector("[data-document]")).toBeNull();
      expect(native.list!.data[0]).toContain("large-private-source");
      expect(host.querySelector('[aria-label="Next page"]')).not.toBeNull();
      await act(async () => ask(1));
      expect(native.inject).toHaveBeenCalledOnce();
      await open();
      expect(native.web!.source.html).not.toContain('instanceId="' + instance + '"');
      const current = native.web!;
      await act(async () => revoke());
      await act(async () => current.onMessage!({ nativeEvent: { data: "joko-diagram:part:" +
        current.source.html.match(/instanceId="([^"]+)"/)?.[1] + ":0" } }));
      expect(native.inject).toHaveBeenCalledOnce();
      expect(host.querySelector("[data-document]")).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });

  it("never renders partial, over-limit, unowned or mismatched diagrams; a line target opens Source", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const { props } = diagram("plan.mmd", "flowchart LR\nA --> B"); const { preview } = props;
    try {
      const limit = "flowchart LR\nA --> B\n%% ".padEnd(100_000, "x");
      await act(async () => { root.render(createElement(MobileFileTextPreview, diagram("long.mmd", limit).props)); });
      expect(container.querySelector('[aria-label="Rendered"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(new DOMParser().parseFromString(native.web!.source.html, "text/html").querySelector("#root pre")?.textContent).toBe(limit);
      for (const candidate of [{ ...preview, truncated: true }, { ...preview, startByte: 1n },
        { ...preview, endByte: preview.endByte - 1n }, { ...preview, revisionKey: "wrong" }, { ...preview, sourceLabel: "other.mmd" },
        { ...preview, workspaceEntry: undefined }, diagram("long.mmd", limit + "x").props.preview]) {
        await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props, preview: candidate })); });
        expect(container.querySelector("[data-document]")).toBeNull();
        expect(container.querySelector('[aria-label="Rendered"]')).toBeNull();
      }
      await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props, client: undefined })); });
      expect(container.querySelector('[aria-label="Rendered"]')).toBeNull();
      await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props, preview: { ...preview, focusLine: 2 } })); });
      expect(container.querySelector('[aria-label="Source"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector("[data-document]")).toBeNull();
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Rendered"]')!.click(); });
      expect(container.querySelector("[data-document]")).not.toBeNull();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it.each([
    { fileName: "architecture.drawio", mediaType: "application/xml" },
    { fileName: "architecture.drawio.svg", mediaType: "image/svg+xml" },
    { fileName: "legacy.DIO", mediaType: "application/xml" }
  ])("renders isolated offline draw.io diagram with Source toggle, retry, and authority revocation: $fileName", async ({ fileName, mediaType }) => {
    const container = document.createElement("div"); const root = createRoot(container);
    const xml = '<mxfile><diagram id="1">Architecture</diagram></mxfile>';
    const setup = diagram(fileName, xml);
    const props = { ...setup.props, preview: { ...setup.props.preview, mediaType }, themePreference: "system" as const };
    try {
      await act(async () => { root.render(createElement(MobileFileTextPreview, props)); });
      expect(container.querySelector('[aria-label="Rendered"]')?.getAttribute("aria-pressed")).toBe("true");
      const reader = native.web!;
      expect(reader.source.html).toContain("joko-drawio/status");
      expect(reader.source.html).toContain('\\"dark-mode\\":\\"auto\\"');
      const decision = vi.fn();
      const navigate = createOnShouldStartLoadWithRequest(decision, reader.originWhitelist, reader.onShouldStartLoadWithRequest);
      navigate({ nativeEvent: { url: "about:blank", lockIdentifier: 1 } } as Parameters<typeof navigate>[0]);
      expect(decision).toHaveBeenLastCalledWith(true, "about:blank", 1);
      navigate({ nativeEvent: { url: "https://example.test/leak", lockIdentifier: 2 } } as Parameters<typeof navigate>[0]);
      expect(decision).toHaveBeenLastCalledWith(false, "https://example.test/leak", 2);

      // Source toggle keeps exact raw XML.
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
      expect(native.list!.data).toEqual([xml]);
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Rendered"]')!.click(); });

      // Error state offers Retry and reloads renderer.
      await act(async () => { native.web!.onMessage!({ nativeEvent: { data: JSON.stringify({ type: "joko-drawio/status", instanceId: native.web!.source.html.match(/instanceId="([^"]+)"/)?.[1] ?? "", state: "error" }) } }); });
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      const retryButton = container.querySelector<HTMLButtonElement>('[aria-label="Retry"]')!;
      expect(retryButton).not.toBeNull();
      await act(async () => { retryButton.click(); });
      expect(container.querySelector("[data-document]")).not.toBeNull();

      // Revoking workspace authority fails closed.
      await act(async () => { setup.revoke(); });
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Retry"]')?.click(); });
      expect(container.querySelector("[data-document]")).toBeNull();
      expect(container.querySelector("button")).toBeNull();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it("preserves the ready iPhone Markdown reader across inactive and recovers an actual process loss", async () => {
    native.platform = "ios";
    const container = document.createElement("div");
    const root = createRoot(container);
    const preview = { ...base, fileName: "README.md", text: "# Heading\n\n" + "Read this paragraph.\n\n".repeat(80) };
    const transition = async (state: string) => act(async () => {
      native.currentState = state;
      native.appListeners.forEach((listener) => listener(state));
    });
    try {
      await act(async () => { root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en" })); });
      await act(async () => { native.web!.onLoad!(); });
      const reader = container.querySelector("[data-document]")!;
      const source = native.web!.source;
      reader.scrollTop = 480;
      await transition("inactive");
      expect(container.querySelector("[data-document]")).toBe(reader);
      expect(native.web!.onShouldStartLoadWithRequest({ url: "https://example.test/read" })).toBe(false);
      expect(native.openURL).not.toHaveBeenCalled();
      await transition("active");
      expect(container.querySelector("[data-document]")).toBe(reader);
      expect(native.web!.source).toBe(source);
      expect(reader.scrollTop).toBe(480);

      await transition("inactive");
      await act(async () => { native.web!.onContentProcessDidTerminate!(); });
      expect(container.querySelector("[data-document]")).toBeNull();
      await transition("active");
      expect(container.querySelector("[data-document]")).not.toBeNull();
      expect(container.querySelector("[data-document]")).not.toBe(reader);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
  it("quotes from the native Markdown selection menu, copies exact source and rejects the retired rendered menu", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const preview = { ...base, fileName: "README.md", text: "\uFEFF# Heading\r\n\r\n**[Selected 😀 text](https://example.test/read)**" };
    const quoted = vi.fn(); const add = vi.fn(async () => undefined); const write = vi.fn(async () => true);
    const clipboard = new MobileFilesClipboard(write);
    const client = { filesHtmlResourceOwnerKey: () => "owner", subscribe: () => () => undefined,
      prepareFileTextSourceCopy: vi.fn(async () => ({ kind: "source" as const, text: preview.text, assertCurrent() {} })), addFileTextQuoteToComposer: add };
    function Reader() {
      const actions = useMobileFileTextActions({ client, preview, clipboard, disabled: false, locale: "en", onQuoted: quoted });
      return createElement("div", {}, createElement("output", {}, actions.error || actions.copyResult), createElement(MobileFileTextPreview, { preview, colors, locale: "en", actions }));
    }
    await act(async () => { root.render(createElement(Reader)); });
    expect(native.web?.menuItems).toEqual([{ key: "joko-file-quote", label: "Add to conversation" }]);
    const rendered = native.web!; await act(async () => { rendered.onLoad!(); });
    expect(rendered.source.html).toContain('<strong><a href="https://example.test/read">Selected 😀 text</a></strong>');
    expect(rendered.onShouldStartLoadWithRequest({ url: "https://example.test/read" })).toBe(false);
    expect(native.openURL).toHaveBeenCalledExactlyOnceWith("https://example.test/read");
    await act(async () => { native.web!.onCustomMenuSelection!({ nativeEvent: { key: "joko-file-quote", label: "", selectedText: "x".repeat(4_001) } }); });
    expect(add).toHaveBeenNthCalledWith(1, preview, "x".repeat(4_001), expect.any(AbortSignal));
    await act(async () => { native.web!.onCustomMenuSelection!({ nativeEvent: { key: "joko-file-quote", label: "", selectedText: "Selected 😀 text" } }); });
    expect(add).toHaveBeenNthCalledWith(2, preview, "Selected 😀 text", expect.any(AbortSignal)); expect(quoted).toHaveBeenCalledTimes(2);
    await act(async () => { (container.querySelector('[aria-label="Source"]') as HTMLButtonElement).click(); });
    await act(async () => { (container.querySelector('[aria-label="Copy source"]') as HTMLButtonElement).click(); });
    expect(write).toHaveBeenCalledExactlyOnceWith(preview.text); expect(container.querySelector("output")?.textContent).toBe("copied");
    await act(async () => { rendered.onCustomMenuSelection!({ nativeEvent: { key: "joko-file-quote", label: "", selectedText: "late" } }); });
    expect(rendered.onShouldStartLoadWithRequest({ url: "https://example.test/read" })).toBe(false);
    expect(native.openURL).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledTimes(2); await act(async () => { root.unmount(); });
  });

  it("cancels old source preparation on preview and background changes, preserving a failed quotation for an explicit retry", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    let finish!: (value: MobileFilesClipboardLease) => void; let signal!: AbortSignal;
    const first = { ...base, text: "first" }; const second = { ...base, revisionKey: "second-r1", fileName: "second.md", text: "second" };
    const write = vi.fn(async () => true); const clipboard = new MobileFilesClipboard(write); const quoted = vi.fn();
    let current: MobileFilePreview = first;
    const client = { filesHtmlResourceOwnerKey: (preview: MobileFilePreview) => current === preview ? "owner" : undefined, subscribe: () => () => undefined,
      prepareFileTextSourceCopy: vi.fn((_preview: MobileFilePreview, cancellation: AbortSignal) => { signal = cancellation; return new Promise<MobileFilesClipboardLease>((resolve) => { finish = resolve; }); }),
      addFileTextQuoteToComposer: vi.fn(async () => { throw new Error("Draft changed"); }) };
    function Reader({ preview }: { preview: Extract<MobileFilePreview, { kind: "text" }> }) {
      const actions = useMobileFileTextActions({ client, preview, clipboard, disabled: false, locale: "en", onQuoted: quoted });
      return createElement("div", {}, createElement("output", {}, actions.error), createElement(MobileFileTextPreview, { preview, colors, locale: "en", actions }));
    }
    await act(async () => { root.render(createElement(Reader, { preview: first })); });
    await act(async () => { (container.querySelector('[aria-label="Copy source"]') as HTMLButtonElement).click(); });
    const old = finish; current = second;
    await act(async () => { root.render(createElement(Reader, { preview: second })); }); expect(signal.aborted).toBe(true);
    await act(async () => { old({ kind: "source", text: "old", assertCurrent() {} }); }); expect(write).not.toHaveBeenCalled();
    await act(async () => { native.web!.onLoad!(); });
    await act(async () => { native.web!.onCustomMenuSelection!({ nativeEvent: { key: "joko-file-quote", label: "", selectedText: "second" } }); });
    expect(container.querySelector("output")?.textContent).toBe("Draft changed"); expect(quoted).not.toHaveBeenCalled();
    await act(async () => { (container.querySelector('[aria-label="Source"]') as HTMLButtonElement).click(); });
    await act(async () => { (container.querySelector('[aria-label="Copy source"]') as HTMLButtonElement).click(); });
    await act(async () => { native.currentState = "background"; native.appListeners.forEach((listener) => listener("background")); });
    expect(signal.aborted).toBe(true);
    await act(async () => { finish({ kind: "source", text: "background", assertCurrent() {} }); }); expect(write).not.toHaveBeenCalled();
    await act(async () => { root.unmount(); });
  });
  it("shows real source line numbers and focuses a wrapped column, retiring old focus on a different preview", async () => {
    const container = document.createElement("div"); const root = createRoot(container); const text = "first\nwrap this line\nlast\n";
    const props = { preview: { ...base, text, focusLine: 2, focusColumn: 7 }, locale: "en" as const, colors };
    await act(async () => { root.render(createElement(MobileFileTextPreview, props)); });
    expect(Array.from(container.querySelectorAll('[data-selectable="true"]')).map((node) => node.textContent)).toEqual(["first", "wrap this line", "last", " "]);
    expect(Array.from(container.querySelectorAll('[data-selectable="false"]')).map((node) => node.textContent)).toEqual(["1", "2", "3", "4"]);
    await act(async () => { native.layout!({ nativeEvent: { lines: [{ text: "wrap ", y: 0 }, { text: "this line", y: 20 }] } }); });
    expect(native.scrollToIndex).toHaveBeenLastCalledWith({ index: 1, animated: false, viewPosition: 0.3, viewOffset: -20 });
    const oldLayout = native.layout; native.scrollToIndex.mockClear();
    await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props, preview: { ...props.preview, focusLine: 99, truncated: true } })); });
    expect(container.textContent).toContain("Line 99 is outside this preview."); expect(container.textContent).toContain("Preview is truncated");
    await act(async () => { oldLayout!({ nativeEvent: { lines: [{ text: "wrap this line", y: 0 }] } }); });
    expect(native.scrollToIndex).not.toHaveBeenCalled(); await act(async () => { root.unmount(); });
  });

  it.each([false, true])("opens Markdown with the application theme, switches source without rereading and fences retired navigation, dark=%s", async (dark) => {
    const container = document.createElement("div"); const root = createRoot(container); let finish!: (value: MobileMarkdownResourceDescriptor) => void;
    const descriptor = { leaseId: "file-resource", references: new Map([['["image","pixel.png"]', {
      key: '["image","pixel.png"]', kind: "image" as const, label: "Pixel", relativePath: "docs/pixel.png", image: { uri: "data:image/png;base64,AAAA", width: 1, height: 1 }
    }]]) };
    const client: Pick<MobileClient, "filesMarkdownResourceOwnerKey" | "prepareFilesMarkdownResources" | "assertMarkdownResourcesCurrent" | "releaseMarkdownResources" | "subscribe"> & MobileFileHtmlClient = {
      filesHtmlResourceOwnerKey: () => undefined, prepareFilesHtmlSnapshot: vi.fn(), prepareFilesHtmlResources: vi.fn(), assertFilesHtmlResourcesCurrent: vi.fn(), releaseFilesHtmlResources: vi.fn(),
      filesMarkdownResourceOwnerKey: () => "file-owner", prepareFilesMarkdownResources: vi.fn(() => new Promise<MobileMarkdownResourceDescriptor>((resolve) => { finish = resolve; })),
      assertMarkdownResourcesCurrent: vi.fn(), releaseMarkdownResources: vi.fn(), subscribe: () => () => undefined
    };
    const preview = { ...base, sourceLabel: "docs/README.md", fileName: "README.md", text: "# Heading\n\n**bold** ![Pixel](pixel.png)\n\n[web](https://example.invalid)\n", totalLines: 7 };
    const theme = { ...colors, background: dark ? "#15191d" : "#f7f6f3", surface: dark ? "#24292d" : "#ffffff",
      ink: dark ? "#f4f4f2" : "#242a2d", muted: dark ? "#adb6b7" : "#637073", border: dark ? "#394246" : "#e1e2df",
      brandBackground: dark ? "#302920" : "#fff1db", dark };
    const props = { preview, colors: theme, locale: "en" as const, client };
    await act(async () => { root.render(createElement(MobileFileTextPreview, props)); });
    expect(container.querySelector('[aria-label="Rendered"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(native.web!.source.html).toContain("<h1>Heading</h1>"); const html = native.web!.source.html;
    await act(async () => { native.web!.onLoad!(); finish(descriptor); });
    expect(native.web!.source.html).toBe(html); expect(native.inject).toHaveBeenLastCalledWith(expect.stringContaining("data:image/png;base64,AAAA"));
    const retired = native.web!; const loadRequest = vi.fn();
    const navigation = createOnShouldStartLoadWithRequest(loadRequest, retired.originWhitelist, retired.onShouldStartLoadWithRequest);
    const navigate = (url: string) => navigation({ nativeEvent: { url, lockIdentifier: 1 } } as Parameters<typeof navigation>[0]);
    navigate("https://example.invalid"); expect(loadRequest).toHaveBeenLastCalledWith(false, "https://example.invalid", 1); expect(native.openURL).toHaveBeenCalledOnce();
    navigate("file:///private"); expect(loadRequest).toHaveBeenLastCalledWith(false, "file:///private", 1); expect(native.openURL).toHaveBeenCalledOnce();
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
    expect(client.releaseMarkdownResources).toHaveBeenCalledWith(descriptor.leaseId); expect(client.prepareFilesMarkdownResources).toHaveBeenCalledOnce();
    expect(native.list!.data.join("\n")).toBe(preview.text); expect(container.querySelector("[data-document]")).toBeNull();
    navigate("https://example.invalid/late"); expect(native.openURL).toHaveBeenCalledOnce(); expect(native.canOpenURL).not.toHaveBeenCalled();
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Rendered"]')!.click(); });
    const pending = finish;
    await act(async () => { native.currentState = "background"; native.appListeners.forEach((listener) => listener("background")); });
    await act(async () => { pending({ ...descriptor, leaseId: "late-resource" }); });
    expect(container.querySelector("[data-document]")).toBeNull(); expect(client.releaseMarkdownResources).toHaveBeenCalledWith("late-resource");
    await act(async () => { root.unmount(); });
  });

  it("keeps the original Markdown focus and tail after switching to source past row 5000", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const text = "Introduction\r\n\r\n".repeat(2_500) + "## Closing note\r\nFinal paragraph";
    const byteSize = BigInt(new TextEncoder().encode(text).length);
    const preview = { ...base, sourceLabel: "docs/notes.md", fileName: "notes.md", mediaType: "text/markdown",
      text, byteSize, endByte: byteSize, totalLines: 5_002, focusLine: 5_001 };
    const props = { preview, colors, locale: "en" as const };

    await act(async () => { root.render(createElement(MobileFileTextPreview, props)); });
    const rendered = new DOMParser().parseFromString(native.web!.source.html, "text/html");
    const heading = rendered.querySelector('[data-source-line="5000"]');
    const readerScript = rendered.querySelector("script")?.textContent;
    if (!heading || !readerScript) throw new Error("The rendered preview is missing its heading or focus script.");
    expect(heading.querySelector("h2")?.textContent).toBe("Closing note");
    expect(rendered.querySelector('[data-source-line="5001"] p')?.textContent).toBe("Final paragraph");
    const scrollToHeading = vi.fn();
    Object.defineProperty(heading, "scrollIntoView", { value: scrollToHeading });
    new Function("document", "window", readerScript)(rendered, { addEventListener: vi.fn() });
    expect(scrollToHeading).toHaveBeenCalledExactlyOnceWith({ block: "center" });
    expect(container.textContent).toContain("Line 5001");
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
    expect(native.list!.data).toHaveLength(5_002);
    expect(native.list!.data.at(-1)).toBe("Final paragraph");
    expect(container.textContent).toContain("Line 5001");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector("[data-document]")).toBeNull();

    await act(async () => { root.render(createElement(MobileFileTextPreview, { ...props,
      preview: { ...preview, truncated: true, byteSize: byteSize + 20n, totalLines: 5_005, focusLine: 5_005 } })); });
    expect(container.textContent).toContain("Preview is truncated");
    expect(container.textContent).toContain("Line 5005 is outside this preview.");
    expect(container.textContent).not.toContain("Showing the first 5000 lines.");
    await act(async () => { root.unmount(); });
  });

  it.each([false, true])("disables scripts and unrelated navigations in the group HTML reader, paged=%s", async paged => {
    const host = document.createElement("div"); const root = createRoot(host);
    const bytes = new TextEncoder().encode('<p>attachment</p><script>window.injected=true</script>' + " ".repeat(paged ? 1_048_576 : 0));
    const preview = { ...base, fileName: "untrusted.xhtml", byteSize: BigInt(bytes.length), ...await mobileTextDocument(bytes, new AbortController().signal) };
    const uri = "http://127.0.0.1:44920/__joko/original", documentUrl = "http://127.0.0.1:44920/index.html";
    if (paged) native.staticHtml.mockResolvedValueOnce({ uri, documentUrl });
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { preview, groupAttachment: true, colors, locale: "en" })));
      const reader = native.web!;
      expect(reader).toMatchObject({ javaScriptEnabled: false, incognito: true, allowFileAccess: false, sharedCookiesEnabled: false });
      expect(reader).not.toHaveProperty("onMessage");
      if (paged) expect(reader.source).toEqual({ uri });
      else expect(reader.source.html).toContain("script-src 'none'");
      const allowed = paged ? documentUrl : "about:blank";
      expect(reader.onShouldStartLoadWithRequest({ url: paged ? uri : allowed })).toBe(true);
      expect(reader.onShouldStartLoadWithRequest({ url: allowed })).toBe(true);
      for (const url of ["https://outside.invalid", "file:///private", "data:text/html,test", "tel:1234", uri + "/other", documentUrl + "?x=y"]) {
        expect(reader.onShouldStartLoadWithRequest({ url })).toBe(false);
      }
      await act(async () => reader.onLoad!({ nativeEvent: { url: allowed } }));
      expect(reader.onShouldStartLoadWithRequest({ url: allowed })).toBe(false);
      await act(async () => reader.onHttpError!());
      expect(host.querySelector('[aria-label="Source"]')!.getAttribute("aria-pressed")).toBe("true");
      expect(native.list!.data[0]).toContain("attachment");
      if (paged) expect(native.staticHtml.mock.lastCall![1].aborted).toBe(true);
      expect(native.openURL).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
  });

  it("retires the large HTML snapshot before a late load can replace the selected source or a new owner", async () => {
    const host = document.createElement("div"); const root = createRoot(host);
    const bytes = new TextEncoder().encode("<p>large</p>" + " ".repeat(2_100_000));
    const preview = { ...base, fileName: "large.html", byteSize: BigInt(bytes.length), ...await mobileTextDocument(bytes, new AbortController().signal) };
    const { props, revoke } = diagram("large.html", "");
    props.client.filesHtmlResourceOwnerKey.mockReturnValue("first");
    let finish!: (value: { uri: string; documentUrl: string }) => void;
    native.staticHtml.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const snapshot = { uri: "http://127.0.0.1:44920/__joko/a", documentUrl: "http://127.0.0.1:44920/index.html" };
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { ...props, preview })));
      const signal = native.staticHtml.mock.lastCall![1];
      expect(signal.aborted).toBe(false);
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click());
      expect(signal.aborted).toBe(true);
      await act(async () => finish(snapshot));
      expect(host.querySelector('[aria-label="Source"]')!.getAttribute("aria-pressed")).toBe("true");
      native.staticHtml.mockResolvedValueOnce(snapshot);
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Rendered"]')!.click());
      const reader = native.web!;
      expect(reader.source).toEqual({ uri: snapshot.uri });
      props.client.filesHtmlResourceOwnerKey.mockReturnValue("another");
      await act(async () => revoke());
      expect(native.staticHtml.mock.lastCall![1].aborted).toBe(true);
      expect(reader.onShouldStartLoadWithRequest({ url: snapshot.uri })).toBe(false);
      expect(host.querySelector('[aria-label="Source"]')).toBeNull();
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
      expect(host.textContent).not.toContain("large");
      expect(props.client.prepareFilesHtmlResources).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
  });

  it("renders complete HTML with scripts and bounded SDK navigation, and switches the same loaded full source", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const text = '<!doctype html><p>HTML</p>\n' + '<!-- line -->\n'.repeat(5_001) + '<button onclick="this.textContent=\'Done\'">Go</button>';
    const size = BigInt(new TextEncoder().encode(text).length);
    const preview = { ...base, sourceLabel: "docs/page.htm", fileName: "page.htm", text, byteSize: size, endByte: size, totalLines: 5_003 };
    await act(async () => { root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en" })); });
    expect(container.querySelector('[aria-label="Rendered"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(native.web!.source.html).toContain(text); expect(container.textContent).not.toContain("first 5000 lines");
    expect(native.web).toMatchObject({ allowFileAccess: false, mediaCapturePermissionGrantType: "deny", setSupportMultipleWindows: false, domStorageEnabled: false, incognito: true });
    expect(native.web).not.toHaveProperty("onMessage");
    const retired = native.web!; const loadRequest = vi.fn();
    const navigation = createOnShouldStartLoadWithRequest(loadRequest, retired.originWhitelist, retired.onShouldStartLoadWithRequest);
    const navigate = (url: string) => navigation({ nativeEvent: { url, lockIdentifier: 7 } } as Parameters<typeof navigation>[0]);
    navigate("about:blank"); expect(loadRequest).toHaveBeenLastCalledWith(true, "about:blank", 7);
    await act(async () => { retired.onLoadEnd!(); });
    for (const url of ["about:blank", "about:srcdoc", "https://example.invalid/private", "data:text/html,hello", "file:///private", "javascript:alert(1)"]) {
      navigate(url); expect(loadRequest).toHaveBeenLastCalledWith(false, url, 7);
    }
    navigate("about:blank#section"); expect(loadRequest).toHaveBeenLastCalledWith(true, "about:blank#section", 7);
    expect(native.openURL).not.toHaveBeenCalled(); expect(native.canOpenURL).not.toHaveBeenCalled();
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
    expect(native.list!.data).toHaveLength(5_003);
    expect(native.list!.data.at(-1)).toContain(">Go</button>");
    expect(container.textContent).not.toContain("first 5000 lines");
    navigate("about:blank#late"); expect(loadRequest).toHaveBeenLastCalledWith(false, "about:blank#late", 7);
    await act(async () => { root.render(createElement(MobileFileTextPreview, { preview: { ...preview, truncated: true }, colors, locale: "en" })); });
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Rendered"]')!.click(); });
    expect(container.querySelector("[data-document]")).toBeNull(); expect(container.textContent).toContain("requires a complete file");
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click(); });
    expect(native.list!.data).toHaveLength(5_003);
    expect(container.textContent).toContain("Preview is truncated");
    await act(async () => { root.unmount(); });
  });

  it("waits for one complete resource batch, reports partial failure and retires background, process-loss and old-page callbacks", async () => {
    const container = document.createElement("div"); const root = createRoot(container); let finish!: (value: MobileFileHtmlDescriptor) => void;
    const text = '<img src="pixel.png"><p>HTML</p>'; const size = BigInt(new TextEncoder().encode(text).length);
    const preview = { ...base, sourceLabel: "docs/index.html", fileName: "index.html", text, byteSize: size, endByte: size };
    const client = { filesHtmlResourceOwnerKey: () => "html-owner", prepareFilesHtmlSnapshot: vi.fn(), prepareFilesHtmlResources: vi.fn(() => new Promise<MobileFileHtmlDescriptor>((resolve) => { finish = resolve; })),
      assertFilesHtmlResourcesCurrent: vi.fn(), releaseFilesHtmlResources: vi.fn(), subscribe: () => () => undefined,
      filesMarkdownResourceOwnerKey: () => undefined, prepareFilesMarkdownResources: vi.fn(), assertMarkdownResourcesCurrent: vi.fn(), releaseMarkdownResources: vi.fn() };
    await act(async () => { root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en", client })); });
    expect(container.querySelector("[data-document]")).toBeNull(); expect(container.textContent).toContain("Loading local resources");
    const descriptor = { leaseId: "html-one", html: '<p>complete</p><img src="data:image/png;base64,AAAA">', total: 2, failed: 1, overBudget: 1, overLimit: 0 };
    await act(async () => { finish(descriptor); }); expect(native.web!.source.html).toContain(descriptor.html);
    expect(container.textContent).toContain("1 local resources could not be loaded"); expect(container.textContent).toContain("preview limits");
    const old = native.web!;
    await act(async () => { old.onRenderProcessGone!(); }); expect(client.releaseFilesHtmlResources).toHaveBeenCalledWith("html-one");
    expect(old.onShouldStartLoadWithRequest({ url: "about:blank#old" })).toBe(false); expect(container.querySelector("[data-document]")).toBeNull();
    const late = finish;
    await act(async () => { native.currentState = "background"; native.appListeners.forEach((listener) => listener("background")); });
    await act(async () => { late({ ...descriptor, leaseId: "html-late" }); }); expect(client.releaseFilesHtmlResources).toHaveBeenCalledWith("html-late");
    expect(container.querySelector("[data-document]")).toBeNull();
    await act(async () => { root.unmount(); });
  });

  it.each(["ios", "android"])("retires the private snapshot before visiting a website and acts on its current address on %s", async platform => {
    native.platform = platform; native.share.mockClear(); native.write.mockClear();
    const host = document.createElement("div"), root = createRoot(host);
    const { props } = diagram("index.html", "<p>Private file</p>");
    const preview = { ...props.preview, mediaType: "text/html" };
    const snapshotUrl = "http://127.0.0.1:58431/__joko/" + "a".repeat(48);
    const stopping = Promise.withResolvers<void>();
    const close = vi.fn(() => stopping.promise);
    const descriptor = { leaseId: "private", snapshot: { uri: snapshotUrl, close }, html: "", failed: 0, total: 0, overBudget: 0, overLimit: 0 };
    const prepareFilesHtmlSnapshot = vi.fn<MobileClient["prepareFilesHtmlSnapshot"]>().mockResolvedValue(descriptor);
    const client = { ...props.client, prepareFilesHtmlSnapshot };
    client.filesHtmlResourceOwnerKey.mockReturnValue("current");
    const view = vi.fn();
    const button = (label: string) => host.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]');
    const click = (name: string) => act(async () => button(name)!.click());
    const visit = "https://example.invalid/start", redirected = "https://example.invalid/final?q=1#article";
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { ...props, preview, client, workspaceBrowser, onViewChange: view })));
      expect(host.querySelector("[data-uri]")?.getAttribute("data-uri")).toBe(snapshotUrl);
      await act(async () => native.address!.onChangeText(visit));
      await click("Open");
      expect(prepareFilesHtmlSnapshot.mock.calls[0]![1].aborted).toBe(true);
      expect(host.querySelector("[data-uri]")).toBeNull();
      expect(close).toHaveBeenCalledOnce();
      expect(view).toHaveBeenLastCalledWith("website");
      expect(button("Source")).toBeNull();
      await act(async () => stopping.resolve());
      expect(native.web?.source).toEqual({ uri: visit });
      await act(async () => native.web!.onNavigationStateChange!({ url: redirected, canGoBack: true, canGoForward: false }));
      await act(async () => native.address!.onChangeText("https://unsent.invalid/"));
      await click("Copy address");
      expect(native.write).toHaveBeenCalledExactlyOnceWith(redirected);
      expect(host.textContent).toContain("Address copied");
      await click("Share address");
      expect(native.share).toHaveBeenCalledExactlyOnceWith(platform === "ios" ? { url: redirected } : { message: redirected });
      const late = Promise.withResolvers<boolean>();
      native.write.mockImplementationOnce(() => late.promise);
      await click("Copy address");
      await act(async () => native.web!.onNavigationStateChange!({ url: visit, canGoBack: true, canGoForward: false }));
      await act(async () => late.resolve(true));
      expect(host.textContent).not.toContain("Address copied");
      const website = native.web!;
      await click("Back to file");
      expect(native.goBack).not.toHaveBeenCalled();
      expect(website.onShouldStartLoadWithRequest({ url: visit })).toBe(false);
      expect(view).toHaveBeenLastCalledWith("rendered");
      expect(button("Copy address")).toBeNull();
      expect(host.textContent).not.toContain("Address copied");
      expect(prepareFilesHtmlSnapshot).toHaveBeenCalledTimes(2);
    } finally { await act(async () => root.unmount()); }
  });

  it.each(["close failure", "return", "owner change"])("never starts a deferred website after %s", async outcome => {
    const host = document.createElement("div"), root = createRoot(host);
    const { props, revoke } = diagram("index.html", "<p>Private file</p>");
    const preview = { ...props.preview, mediaType: "text/html" };
    const stopping = Promise.withResolvers<void>();
    const snapshot = { uri: "http://127.0.0.1:58431/__joko/" + "a".repeat(48), close: () => stopping.promise };
    const client = props.client;
    client.prepareFilesHtmlSnapshot.mockResolvedValue({ leaseId: "private", snapshot, html: "", failed: 0, total: 0, overBudget: 0, overLimit: 0 });
    client.filesHtmlResourceOwnerKey.mockReturnValue("current");
    const click = (name: string) => act(async () => host.querySelector<HTMLButtonElement>('[aria-label="' + name + '"]')!.click());
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { ...props, preview, workspaceBrowser })));
      const visit = "https://example.invalid/start";
      await act(async () => native.address!.onChangeText(visit));
      await click("Open");
      expect(host.querySelector("[data-uri]")).toBeNull();
      if (outcome === "close failure") {
        await act(async () => stopping.reject(new Error("Native close failed")));
        expect(host.textContent).toContain("Could not close the file preview");
        expect(host.querySelector('[aria-label="Open"]')).toBeNull();
        expect(host.querySelector('[aria-label="Refresh"]')).toBeNull();
      } else {
        if (outcome === "return") await click("Back to file");
        else await act(async () => { client.filesHtmlResourceOwnerKey.mockReturnValue(undefined); revoke(); });
        await act(async () => stopping.resolve());
      }
      expect(host.querySelector('[aria-label="Share address"]')).toBeNull();
      expect(native.web?.source.uri).not.toBe(visit);
      expect(host.querySelector("[data-uri]")?.getAttribute("data-uri")).toBe(outcome === "return" ? snapshot.uri : undefined);
    } finally { await act(async () => root.unmount()); }
  });

  it.each([true, false])("opens a paged Workspace HTML or small page in the authenticated origin and retires native navigation on source switch (paged %s)", async paged => {
    const host = document.createElement("div"), root = createRoot(host);
    const body = paged ? "<!--" + "x".repeat(2_100_000) + "--><p>last page</p>" : '<a href="./examples/intro.htm#section">Details</a>';
    const { props } = diagram("index.html", body);
    const pages = paged ? await mobileTextDocument(new TextEncoder().encode(body), new AbortController().signal) : {};
    const preview = { ...props.preview, ...pages, mediaType: "text/html" };
    const origin = "http://127.0.0.1:58431", snapshotUrl = origin + "/__joko/" + "a".repeat(48);
    const prepareFilesHtmlSnapshot = vi.fn<MobileClient["prepareFilesHtmlSnapshot"]>().mockResolvedValue({
      leaseId: "archive", snapshot: { uri: snapshotUrl, close: async () => {} }, html: "", failed: 0, total: 0, overBudget: 0, overLimit: 0
    });
    const client = { ...props.client, prepareFilesHtmlSnapshot };
    client.filesHtmlResourceOwnerKey.mockReturnValue("current");
    const click = (name: string) => act(async () => host.querySelector<HTMLButtonElement>('[aria-label="' + name + '"]')!.click());
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { ...props, preview, client, workspaceBrowser })));
      const reader = native.web!;
      expect(reader.source).toEqual({ uri: snapshotUrl });
      expect(reader).toMatchObject({ javaScriptEnabled: true, incognito: true, allowFileAccess: false, sharedCookiesEnabled: false,
        javaScriptCanOpenWindowsAutomatically: false, mediaCapturePermissionGrantType: "deny" });
      expect(reader).not.toHaveProperty("onMessage");
      expect(client.prepareFilesHtmlResources).not.toHaveBeenCalled();
      expect(native.address?.value).toBe("docs/index.html");
      expect(prepareFilesHtmlSnapshot).toHaveBeenCalledOnce();
      expect(reader.onShouldStartLoadWithRequest({ url: snapshotUrl })).toBe(true);
      await act(async () => reader.onLoadEnd!());
      const next = origin + "/examples/intro.htm#section";
      expect(reader.onShouldStartLoadWithRequest({ url: next })).toBe(true);
      for (const url of [snapshotUrl, origin + "/.hidden/page.htm", origin + "/image.svg", "https://example.invalid", "file:///private", "about:blank"]) {
        expect(reader.onShouldStartLoadWithRequest({ url })).toBe(false);
      }
      await act(async () => reader.onNavigationStateChange!({ url: next, canGoBack: true, canGoForward: false }));
      expect(native.address?.value).toBe("docs/examples/intro.htm#section");
      await click("Previous page"); expect(native.goBack).toHaveBeenCalledOnce();
      await act(async () => reader.onNavigationStateChange!({ url: origin + "/index.html", canGoBack: false, canGoForward: true }));
      await click("Next page"); expect(native.goForward).toHaveBeenCalledOnce();
      await click("Refresh"); expect(native.reload).toHaveBeenCalledOnce();
      await act(async () => reader.onNavigationStateChange!({ url: next, canGoBack: true, canGoForward: false }));
      await act(async () => native.address?.onChangeText("https://example.invalid/read"));
      await click("Open");
      expect(native.web).toMatchObject({ source: { uri: "https://example.invalid/read" }, incognito: true, sharedCookiesEnabled: false, allowFileAccess: false });
      expect(native.web).not.toHaveProperty("onMessage");
      expect(reader.onShouldStartLoadWithRequest({ url: next })).toBe(false);
      expect(prepareFilesHtmlSnapshot.mock.calls[0]![1].aborted).toBe(true);
      expect(native.inject).not.toHaveBeenCalled();
      const restored = "http://127.0.0.1:58432";
      prepareFilesHtmlSnapshot.mockResolvedValueOnce({ snapshot: { uri: restored + "/__joko/" + "b".repeat(48), close: async () => {} }, leaseId: "restored",
        html: "", failed: 0, total: 0, overBudget: 0, overLimit: 0 });
      await click("Previous page");
      const reloaded = native.web!;
      expect(reloaded.onShouldStartLoadWithRequest({ url: next })).toBe(false);
      await act(async () => reloaded.onLoadEnd!({ nativeEvent: { url: restored + "/index.html" } }));
      expect(native.inject).toHaveBeenCalledExactlyOnceWith('location.replace("' + restored + '/examples/intro.htm#section");true;');
      expect(reloaded.onShouldStartLoadWithRequest({ url: restored + "/examples/intro.htm#section" })).toBe(true);
      await click("Source");
      expect(prepareFilesHtmlSnapshot.mock.calls[1]![1].aborted).toBe(true);
      expect(client.releaseFilesHtmlResources).toHaveBeenCalledWith("restored");
      expect(client.releaseFilesHtmlResources).toHaveBeenCalledWith("archive");
      expect(reader.onShouldStartLoadWithRequest({ url: next })).toBe(false);
      expect(host.querySelector('[aria-label="Source"]')!.getAttribute("aria-pressed")).toBe("true");
    } finally { await act(async () => root.unmount()); }
  });

  it("copies only an explicit inline group source and retires it when returning to rendered HTML", async () => {
    const text = "<p>Original group</p>\r\n";
    const bytes = new TextEncoder().encode(text);
    const preview = { ...base, ...await mobileTextDocument(bytes, new AbortController().signal), fileName: "garden.html",
      mediaType: "text/html", byteSize: BigInt(bytes.length) };
    const host = document.createElement("div"), root = createRoot(host);
    const button = (label: string) => host.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]');
    const press = async (label: string) => { await act(async () => button(label)!.click()); };
    let finish!: (value: "copied") => void;
    const copyText = vi.fn((_page: number | undefined, _signal: AbortSignal) => new Promise<"copied">(resolve => { finish = resolve; }));
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { preview, groupAttachment: true, colors, locale: "en", copyText })));
      expect(button("Copy source")).toBeNull();
      await press("Source");
      expect(button("Copy source")).not.toBeNull();
      expect(button("Copy this page")).toBeNull();
      expect(copyText).not.toHaveBeenCalled();
      await press("Copy source");
      expect(copyText).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(AbortSignal));
      await press("Rendered");
      expect(copyText.mock.calls[0]![1].aborted).toBe(true);
      await act(async () => finish("copied"));
      await press("Source");
      expect(host.textContent).not.toContain("Copied.");
      await press("Copy source");
      await act(async () => finish("copied"));
      expect(host.textContent).toContain("Copied.");
    } finally { await act(async () => root.unmount()); }
  });

  it("searches all pages, keeps absolute line numbers and retires a late copy after turning the page", async () => {
    const bytes = new TextEncoder().encode("hit\n" + ("x".repeat(1_023) + "\n").repeat(1_024) + "HIT😀");
    const documentText = await mobileTextDocument(bytes, new AbortController().signal);
    const preview = { ...base, ...documentText, byteSize: BigInt(bytes.length) };
    const host = document.createElement("div"); const root = createRoot(host);
    const press = async (label: string) => { await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click(); }); };
    let finish!: (value: "copied") => void;
    const copyText = vi.fn((_page: number | undefined, _signal: AbortSignal) => new Promise<"copied">(resolve => { finish = resolve; }));
    vi.useFakeTimers();
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en", copyText })));
      expect(host.textContent).toContain("1 / 16");
      await press("Next page");
      expect(host.querySelector('[data-selectable="false"]')?.textContent).toBe("66");
      await press("Copy this page");
      expect(copyText).toHaveBeenLastCalledWith(1, expect.any(AbortSignal));
      await press("Previous page");
      expect(copyText.mock.calls[0]![1].aborted).toBe(true);
      await act(async () => finish("copied"));
      expect(host.textContent).not.toContain("Copied page");
      await press("Find");
      await act(async () => native.address!.onChangeText("x"));
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(host.textContent).toContain("1/200+");
      await act(async () => native.address!.onChangeText("hit"));
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(host.textContent).toContain("1/2");
      await press("Previous match");
      expect(host.textContent).toContain("16 / 16");
      expect(native.list!.data.at(-1)).toBe("HIT😀");
      await press("Copy this page");
      await act(async () => finish("copied"));
      expect(host.textContent).toContain("Copied page 16 of 16.");
      await act(async () => vi.advanceTimersByTimeAsync(2_400));
      expect(host.textContent).not.toContain("Copied page");
      await press("Next match");
      expect(host.textContent).toContain("1 / 16");
      await act(async () => native.address!.onChangeText("HIT😀"));
      await act(async () => root.render(createElement(MobileFileTextPreview, {
        preview: { ...base, text: "new", revisionKey: "new" }, colors, locale: "en" })));
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(native.list!.data).toEqual(["new"]);
      expect(host.querySelector("input")).toBeNull();
    } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
  });

  it("keeps the original Markdown line distinct from the folded source row on a later page", async () => {
    const bytes = new TextEncoder().encode("a".repeat(65_535) + "\n" + "b".repeat(7_500) + "\n## Selected\n## Next\n" + "c".repeat(1_048_576));
    const preview = { ...base, fileName: "lines.md", ...await mobileTextDocument(bytes, new AbortController().signal),
      byteSize: BigInt(bytes.length), focusLine: 3 };
    const host = document.createElement("div"); const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en" })));
      const doc = new DOMParser().parseFromString(native.web!.source.html, "text/html");
      const headings: string[] = [];
      for (const element of Array.from(doc.querySelectorAll("[data-source-line]"))) {
        Object.defineProperty(element, "scrollIntoView", { value: () => headings.push(element.textContent ?? "") });
      }
      new Function("document", "window", doc.querySelector("script")!.textContent!)(doc, { addEventListener: vi.fn() });
      expect(headings).toEqual(["Selected"]);
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click());
      expect(native.list!.data[2]).toBe("## Selected");
      expect(host.textContent).toContain("Line 3");
    } finally { await act(async () => root.unmount()); }
  });

  it("shows a first off-page match before advancing, including the source row before a hard break", async () => {
    const bytes = new TextEncoder().encode("a".repeat(131_070) + "Needle" + "b".repeat(68_000) + "needle" + "x".repeat(1_048_576));
    const preview = { ...base, ...await mobileTextDocument(bytes, new AbortController().signal), byteSize: BigInt(bytes.length) };
    const host = document.createElement("div"); const root = createRoot(host);
    const press = async (label: string) => { await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click()); };
    vi.useFakeTimers();
    try {
      await act(async () => root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en" })));
      await press("Find");
      await act(async () => native.address!.onChangeText("needle"));
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(host.textContent).toContain("1/2");
      expect(host.textContent).toContain("1 / " + preview.pages!.count);
      await press("Next match");
      expect(native.list!.data[15]!.endsWith("Ne")).toBe(true);
      expect(native.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index: 15 }));
      await press("Next match");
      expect(host.textContent).toContain("2/2");
      expect(native.list!.data[0]).toContain("needle");
    } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
  });

  it("finds distant rows in both directions and keeps the selected match as wrap and numbers change", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const rows = ["a Match", ...Array.from({ length: 5_003 }, () => "b"), "MATCH"];
    const preview = { ...base, text: rows.join("\n"), totalLines: rows.length };
    await act(async () => { root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en" })); });
    const button = (label: string) => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!;
    const press = async (label: string) => { await act(async () => { button(label).click(); }); };
    await press("Find");
    expect(native.address!.accessibilityLabel).toBe("Find in file");
    await act(async () => { native.address!.onChangeText("match"); });
    expect(container.textContent).toContain("1/2");
    expect(native.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index: 0 }));
    await press("Previous match");
    expect(container.textContent).toContain("2/2");
    expect(native.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index: 5_004 }));
    await press("Lines");
    expect(button("Lines").getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[data-selectable="false"]')).toBeNull();
    await press("Wrap");
    expect(container.querySelector('[data-horizontal="true"]')).not.toBeNull();
    expect(native.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index: 5_004 }));
    await press("Next match");
    expect(native.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index: 0 }));
    await act(async () => { native.address!.onSubmitEditing(); });
    expect(native.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index: 5_004 }));
    await act(async () => { native.address!.onChangeText("nothing"); });
    expect(container.textContent).toContain("0/0");
    expect(button("Next match").disabled).toBe(true);
    await press("Close");
    expect(container.querySelector("input")).toBeNull();
    expect(native.list!.data).toEqual(rows);
    await act(async () => { root.unmount(); });
  });

  it("keeps all supplied lines past 100k characters and limits only oversized native rows without splitting emoji", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const rows = Array.from({ length: 10_005 }, (_, i) => "Line with content " + i);
    const render = async () => { await act(async () => { root.render(createElement(MobileFileTextPreview, {
      preview: { ...base, text: rows.join("\r\n"), totalLines: rows.length, focusLine: rows.length }, colors, locale: "en"
    })); }); };
    await render();
    expect(native.list!.data).toEqual(rows);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    rows[0] = "A".repeat(4_095) + "😀B";
    rows[1] = "B".repeat(5_000);
    await render();
    expect(native.list!.data).toHaveLength(rows.length);
    expect(native.list!.data.slice(0, 2)).toEqual(["A".repeat(4_095), "B".repeat(4_096)]);
    expect(native.list!.data.at(-1)).toBe(rows.at(-1));
    expect(container.textContent).toContain("4096");
    expect(container.textContent).not.toContain("Preview is truncated");
    await act(async () => { root.unmount(); });
  });

  it("shows all source rows with a valid deep focus and uses the canonical filename rather than a display title", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const preview = { ...base, title: "spoof.md", text: Array.from({ length: 5_002 }, (_, i) => "row " + i).join("\n"), totalLines: 5_002, focusLine: 5_001 };
    await act(async () => { root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en" })); });
    expect(native.list!.data).toHaveLength(5_002);
    expect(native.list!.data.at(-1)).toBe("row 5001");
    expect(container.textContent).toContain("Line 5001");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[aria-label="Rendered"]')).toBeNull();
    await act(async () => { root.render(createElement(MobileFileTextPreview, { preview: { ...base, text: "", totalLines: 0 }, colors, locale: "en" })); });
    expect(container.textContent).toContain("(empty file)"); await act(async () => { root.unmount(); });
  });

  it("renders XHTML documents in the isolated HTML preview and strips leading XML declarations before CSP", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    const xhtml = '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Mobile XHTML</p></body></html>';
    const size = BigInt(new TextEncoder().encode(xhtml).length);
    const preview = { ...base, sourceLabel: "docs/report.xhtml", fileName: "report.xhtml", mediaType: "application/xhtml+xml", text: xhtml, byteSize: size, endByte: size };
    await act(async () => { root.render(createElement(MobileFileTextPreview, { preview, colors, locale: "en" })); });
    expect(native.web?.source.html).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/u);
    expect(native.web?.source.html).not.toContain("<?xml");
    expect(native.web?.source.html).toContain("Mobile XHTML");
    expect(container.querySelector('[aria-label="Source"]')).not.toBeNull();
    await act(async () => { root.unmount(); });
  });
});
