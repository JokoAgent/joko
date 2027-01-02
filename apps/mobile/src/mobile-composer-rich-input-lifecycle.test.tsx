// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileComposerRichInput, type MobileComposerRichInputHandle } from "./MobileComposerRichInput";
import {
  insertMobilePastedText,
  markMobileComposerSlashCommand,
  plainTextMobileComposerDraft,
  type MobileComposerDraft
} from "./mobile-composer-document";
import type { MobileSupportedLocale } from "./mobile-locale-preference";

const bridge = vi.hoisted((): {
  instanceId: string;
  inject: ReturnType<typeof vi.fn<(script: string) => void>>;
  mounts: number;
  keyboard: Map<string, (event: { endCoordinates: { height: number } }) => void>;
  onAppStateChange: (state: string) => void;
  onContentProcessDidTerminate: () => void;
  onMessage: (event: { nativeEvent: { data: string } }) => void;
  onRenderProcessGone: () => boolean;
  state: string;
} => ({
  instanceId: "",
  inject: vi.fn<(script: string) => void>(),
  mounts: 0,
  keyboard: new Map(),
  onAppStateChange: () => undefined,
  onContentProcessDidTerminate: () => undefined,
  onMessage: (_event: { nativeEvent: { data: string } }) => undefined,
  onRenderProcessGone: () => true,
  state: "active"
}));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() { return bridge.state; },
    addEventListener: (_type: string, listener: (state: string) => void) => {
      bridge.onAppStateChange = listener;
      return { remove: () => { bridge.onAppStateChange = () => undefined; } };
    }
  },
  Keyboard: {
    addListener(event: string, handler: (event: { endCoordinates: { height: number } }) => void) {
      bridge.keyboard.set(event, handler);
      return { remove() { bridge.keyboard.delete(event); } };
    }
  },
  Platform: { OS: "ios", isPad: false },
  StyleSheet: { create: (styles: unknown) => styles },
  View: "div"
}));

vi.mock("react-native-webview", async () => {
  const { forwardRef, useEffect, useImperativeHandle } = await import("react");
  return {
    WebView: forwardRef((props: {
      readonly onContentProcessDidTerminate: () => void;
      readonly onMessage: (event: { nativeEvent: { data: string } }) => void;
      readonly onRenderProcessGone: () => boolean;
      readonly source: { readonly html: string };
    }, ref) => {
      bridge.onContentProcessDidTerminate = props.onContentProcessDidTerminate;
      bridge.onMessage = props.onMessage;
      bridge.onRenderProcessGone = props.onRenderProcessGone;
      bridge.instanceId = props.source.html.match(/"instanceId":"([^"]+)"/u)?.[1] ?? "";
      useImperativeHandle(ref, () => ({ injectJavaScript: bridge.inject }));
      useEffect(() => { bridge.mounts += 1; }, []);
      return null;
    })
  };
});

const theme = {
  background: "#fff",
  border: "#aaa",
  chip: "#eee",
  focus: "#7755cc",
  placeholder: "#777",
  text: "#111",
  textSecondary: "#555"
};

interface Page {
  document: unknown;
  documentId: number;
  readonly applyDocument: ReturnType<typeof vi.fn>;
  readonly blur: ReturnType<typeof vi.fn>;
  readonly focus: ReturnType<typeof vi.fn>;
  readonly keyboard: ReturnType<typeof vi.fn>;
  readonly resetKeyboard: ReturnType<typeof vi.fn>;
  readonly ping: ReturnType<typeof vi.fn>;
  readonly setConfig: ReturnType<typeof vi.fn>;
}

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  bridge.inject.mockReset();
  bridge.mounts = 0;
  bridge.instanceId = "";
  bridge.onAppStateChange = () => undefined;
  bridge.state = "active";
  vi.useRealTimers();
});

function mount(initialDraft: MobileComposerDraft) {
  const ref = createRef<MobileComposerRichInputHandle>();
  const onEdit = vi.fn();
  const onError = vi.fn();
  const onBlur = vi.fn();
  const onCommandPaletteKey = vi.fn();
  const onCompositionChange = vi.fn();
  const onPasteImages = vi.fn();
  const onPasteImagesCancel = vi.fn();
  const onPasteImagesStart = vi.fn(() => true);
  const onPasteText = vi.fn();
  const onSelectionChange = vi.fn();
  const page: Page = {
    document: undefined,
    documentId: 0,
    applyDocument: vi.fn((document: unknown, documentId: number) => {
      page.document = document;
      page.documentId = documentId;
    }),
    blur: vi.fn(),
    focus: vi.fn(),
    keyboard: vi.fn(), resetKeyboard: vi.fn(),
    ping: vi.fn(),
    setConfig: vi.fn()
  };
  bridge.inject.mockImplementation((script: string) => runInNewContext(script, {
    window: { jokoComposer: page }
  }));
  root = createRoot(document.createElement("div"));
  const render = (draft: MobileComposerDraft, locale: MobileSupportedLocale = "en",
    ownerKey = "profile\u001fsession", editable = true) => act(() => root!.render(createElement(MobileComposerRichInput, {
    ref,
    accessibilityLabel: "Task message",
    commandPaletteOpen: true,
    draft,
    editable,
    height: 88,
    locale,
    maxHeight: 264,
    onBlur,
    onEdit,
    onError,
    onCommandPaletteKey,
    onCompositionChange,
    onPasteImages,
    onPasteImagesCancel,
    onPasteImagesStart,
    onPasteText,
    onSelectionChange,
    ownerKey,
    placeholder: "Message Joko…",
    selection: { start: draft.text.length, end: draft.text.length },
    theme
  })));
  render(initialDraft);
  const send = (message: Record<string, unknown>, instanceId = bridge.instanceId) => act(() => bridge.onMessage({
    nativeEvent: { data: JSON.stringify({ ...message, instanceId }) }
  }));
  const ready = () => send({ type: "ready" });
  return {
    onBlur, onCommandPaletteKey, onCompositionChange, onEdit, onError,
    onPasteImages, onPasteImagesCancel, onPasteImagesStart, onPasteText,
    onSelectionChange, page, ready, ref, render, send
  };
}

describe("mobile composer rich input lifecycle", () => {
  it.each(["ready", "blur", "background", "changed owner", "read only", "new process"] as const)(
    "limits pre-load focus to the same active editable document (%s)", mode => {
      const draft = plainTextMobileComposerDraft("initial");
      const mounted = mount(draft);
      const original = mounted.ref.current!;
      original.focus();
      if (mode === "blur") original.blur();
      if (mode === "background") {
        act(() => { bridge.state = "inactive"; bridge.onAppStateChange("inactive"); });
        original.focus();
        act(() => { bridge.state = "active"; bridge.onAppStateChange("active"); });
      }
      if (mode === "changed owner") mounted.render(draft, "en", "profile\u001fother");
      if (mode === "read only") {
        mounted.render(draft, "en", undefined, false);
        mounted.ref.current!.focus();
        mounted.render(draft);
      }
      if (mode === "new process") act(() => bridge.onContentProcessDidTerminate());
      mounted.ready();
      expect(mounted.page.applyDocument).toHaveBeenLastCalledWith(expect.anything(), expect.any(Number),
        { start: 7, end: 7 }, mode === "ready");
      if (mode === "new process" || mode === "changed owner") original.focus();
      expect(mounted.page.focus).not.toHaveBeenCalled();
      mounted.ref.current!.focus();
      expect(mounted.page.focus).toHaveBeenCalledOnce();
    });

  it("keeps delayed mention and paste focus with the original active editor", () => {
    vi.useFakeTimers();
    const draft = plainTextMobileComposerDraft("saved");
    const mounted = mount(draft);
    mounted.ready();
    const original = mounted.ref.current!;
    const flush = () => act(() => { vi.advanceTimersByTime(0); });
    original.focus("after-edit");
    mounted.render(draft, "en", "another");
    flush();
    const current = mounted.ref.current!;
    current.focus("after-edit");
    current.blur();
    flush();
    current.focus("after-edit");
    act(() => { bridge.state = "background"; bridge.onAppStateChange("background"); });
    act(() => { bridge.state = "active"; bridge.onAppStateChange("active"); });
    flush();
    expect(mounted.page.focus).not.toHaveBeenCalled();
    current.focus("after-edit");
    current.focus("after-edit");
    mounted.render(plainTextMobileComposerDraft("saved edit"), "en", "another");
    expect(mounted.page.focus).not.toHaveBeenCalled();
    flush();
    expect(mounted.page.focus).toHaveBeenCalledOnce();
    expect(mounted.page.document).toEqual({ version: 1, nodes: [{ type: "text", text: "saved edit" }] });
  });

  it("updates a mounted editor document and runtime labels when the locale changes", () => {
    const draft = insertMobilePastedText(
      plainTextMobileComposerDraft(""),
      { start: 0, end: 0 },
      "first\nsecond",
      "paste-one"
    ).draft;
    const mounted = mount(draft);
    mounted.ready();
    expect(mounted.page.document).toEqual({
      version: 1,
      nodes: [expect.objectContaining({ label: "Pasted text (2 lines)" })]
    });
    const englishDocumentId = mounted.page.documentId;

    mounted.render(draft, "ja");
    expect(bridge.mounts).toBe(1);
    expect(mounted.page.documentId).toBeGreaterThan(englishDocumentId);
    expect(mounted.page.document).toEqual({
      version: 1,
      nodes: [expect.objectContaining({ label: "貼り付けたテキスト（2 行）" })]
    });
    expect(mounted.page.setConfig).toHaveBeenLastCalledWith(expect.objectContaining({ locale: "ja" }));
  });

  it("restores the latest accepted native document after process loss and ignores old callbacks", () => {
    const mounted = mount(plainTextMobileComposerDraft("initial"));
    mounted.ready();
    const firstDocumentId = mounted.page.documentId;
    const oldInstanceId = bridge.instanceId;
    const oldMessage = bridge.onMessage;
    mounted.send({
      type: "change",
      documentId: firstDocumentId,
      segments: [{ type: "text", text: "typed before reload" }],
      start: 19,
      end: 19
    });
    expect(mounted.onEdit).toHaveBeenCalledTimes(1);

    act(() => {
      bridge.onContentProcessDidTerminate();
      bridge.onContentProcessDidTerminate();
    });
    expect(bridge.mounts).toBe(2);
    expect(bridge.instanceId).not.toBe(oldInstanceId);
    mounted.ready();
    expect(mounted.page.document).toEqual({ version: 1, nodes: [{ type: "text", text: "typed before reload" }] });
    expect(mounted.page.documentId).toBeGreaterThan(firstDocumentId);

    act(() => oldMessage({ nativeEvent: { data: JSON.stringify({
      type: "change",
      instanceId: oldInstanceId,
      documentId: mounted.page.documentId,
      segments: [{ type: "text", text: "late old process" }],
      start: 16,
      end: 16
    }) } }));
    expect(mounted.onEdit).toHaveBeenCalledTimes(1);
  });

  it("increments the document fence for external updates and rejects stale edits", () => {
    const mounted = mount(plainTextMobileComposerDraft("initial"));
    mounted.ready();
    const staleDocumentId = mounted.page.documentId;
    mounted.render(plainTextMobileComposerDraft("external authority"));
    expect(mounted.page.documentId).toBeGreaterThan(staleDocumentId);
    mounted.send({
      type: "change",
      documentId: staleDocumentId,
      segments: [{ type: "text", text: "stale edit" }],
      start: 10,
      end: 10
    });
    expect(mounted.onEdit).not.toHaveBeenCalled();
  });

  it("restores an exact selected slash mark after process loss and demotes an edited mark", () => {
    const draft = markMobileComposerSlashCommand(plainTextMobileComposerDraft("/review next"), 0, "/review");
    const mounted = mount(draft);
    mounted.ready();
    act(() => bridge.onContentProcessDidTerminate());
    mounted.ready();
    expect(mounted.page.document).toEqual({
      version: 1,
      nodes: [
        { type: "text", text: "/review", slashCommand: "/review" },
        { type: "text", text: " next" }
      ]
    });
    mounted.send({
      type: "change",
      documentId: mounted.page.documentId,
      segments: [{ type: "text", text: "/revise next" }],
      start: 7,
      end: 7
    });
    expect(mounted.onEdit).toHaveBeenCalledTimes(1);
    expect(mounted.onEdit.mock.calls[0]?.[0]).toMatchObject({ draft: { slashCommands: [] } });
  });

  it("forwards composition and consumed palette keys only from the active editor instance", () => {
    const mounted = mount(plainTextMobileComposerDraft("/re"));
    mounted.ready();
    const activeInstanceId = bridge.instanceId;
    mounted.send({ type: "composition", composing: true });
    mounted.send({ type: "paletteKey", key: "ArrowDown" });
    expect(mounted.onCompositionChange).toHaveBeenCalledWith(true);
    expect(mounted.onCommandPaletteKey).toHaveBeenCalledWith("ArrowDown");

    mounted.send({ type: "composition", composing: false }, "retired-instance");
    mounted.send({ type: "paletteKey", key: "Enter" }, "retired-instance");
    expect(mounted.onCompositionChange).toHaveBeenCalledTimes(1);
    expect(mounted.onCommandPaletteKey).toHaveBeenCalledTimes(1);

    act(() => bridge.onContentProcessDidTerminate());
    expect(activeInstanceId).not.toBe(bridge.instanceId);
    expect(mounted.onCompositionChange).toHaveBeenLastCalledWith(false);
    expect(mounted.onBlur).toHaveBeenCalledTimes(1);
  });

  it("repairs background DOM changes and forwards paste with the exact accepted draft", () => {
    const draft = plainTextMobileComposerDraft("kept");
    const mounted = mount(draft);
    mounted.ready();
    const firstDocumentId = mounted.page.documentId;
    bridge.state = "background";
    mounted.send({
      type: "change",
      documentId: firstDocumentId,
      segments: [{ type: "text", text: "background edit" }],
      start: 15,
      end: 15
    });
    expect(mounted.onEdit).not.toHaveBeenCalled();
    expect(mounted.page.documentId).toBeGreaterThan(firstDocumentId);

    bridge.state = "active";
    mounted.send({
      type: "paste",
      documentId: mounted.page.documentId,
      start: 4,
      end: 4,
      text: "paste"
    });
    expect(mounted.onPasteText).toHaveBeenCalledWith({
      draft,
      selection: { start: 4, end: 4 },
      text: "paste"
    });
  });

  it("collects one exact image batch in clipboard order and cancels malformed or reclaimed batches", () => {
    const draft = plainTextMobileComposerDraft("kept");
    const mounted = mount(draft);
    mounted.ready();
    mounted.send({
      type: "pasteImagesStart", documentId: mounted.page.documentId - 1, requestId: "stale", count: 1
    });
    expect(mounted.onPasteImagesStart).not.toHaveBeenCalled();
    mounted.send({
      type: "pasteImagesStart", documentId: mounted.page.documentId, requestId: "paste-1", count: 2
    });
    expect(mounted.onPasteImagesStart).toHaveBeenCalledWith({ count: 2, draft });
    mounted.send({
      type: "pasteImage", documentId: mounted.page.documentId, requestId: "paste-1", index: 1,
      mediaType: "image/jpeg", name: "second.jpg", base64: "AgM="
    });
    mounted.send({
      type: "pasteImage", documentId: mounted.page.documentId, requestId: "paste-1", index: 0,
      mediaType: "image/png", name: "first.png", base64: "AQI="
    });
    expect(mounted.onPasteImages).toHaveBeenCalledWith({
      count: 2,
      draft,
      images: [
        { mediaType: "image/png", name: "first.png", base64: "AQI=" },
        { mediaType: "image/jpeg", name: "second.jpg", base64: "AgM=" }
      ]
    });
    expect(mounted.onPasteImagesCancel).not.toHaveBeenCalled();

    mounted.send({
      type: "pasteImagesStart", documentId: mounted.page.documentId, requestId: "paste-2", count: 1
    });
    mounted.send({
      type: "pasteImageFailed", documentId: mounted.page.documentId, requestId: "paste-2", index: 0
    });
    expect(mounted.onPasteImagesCancel).toHaveBeenCalledWith(draft);
    expect(mounted.onError).toHaveBeenCalledWith(expect.stringMatching(/batch was discarded/u));

    mounted.send({
      type: "pasteImagesStart", documentId: mounted.page.documentId, requestId: "paste-3", count: 1
    });
    act(() => bridge.onContentProcessDidTerminate());
    expect(mounted.onPasteImagesCancel).toHaveBeenCalledTimes(2);
  });

  it("retires an unfinished image batch on backgrounding or read timeout", () => {
    vi.useFakeTimers();
    const draft = plainTextMobileComposerDraft("kept");
    const mounted = mount(draft);
    mounted.ready();
    mounted.send({
      type: "pasteImagesStart", documentId: mounted.page.documentId, requestId: "background", count: 1
    });
    bridge.state = "background";
    act(() => bridge.onAppStateChange("background"));
    expect(mounted.onPasteImagesCancel).toHaveBeenCalledWith(draft);

    bridge.state = "active";
    act(() => bridge.onAppStateChange("active"));
    mounted.send({
      type: "pasteImagesStart", documentId: mounted.page.documentId, requestId: "timeout", count: 1
    });
    act(() => vi.advanceTimersByTime(15_000));
    const heartbeatId = mounted.page.ping.mock.calls.at(-1)?.[0];
    expect(heartbeatId).toEqual(expect.any(String));
    mounted.send({ type: "pong", id: heartbeatId });
    act(() => vi.advanceTimersByTime(15_000));
    expect(mounted.onPasteImagesCancel).toHaveBeenCalledTimes(2);
    expect(mounted.onError).toHaveBeenCalledWith(expect.stringMatching(/too long/u));
  });

  it("binds interrupted iOS keyboard notifications to the active editor until its backgrounding or replacement", () => {
    const mounted = mount(plainTextMobileComposerDraft("draft")), owner = bridge.instanceId;
    const show = bridge.keyboard.get("keyboardWillShow")!;
    const event = (height: number) => ({ endCoordinates: { height } });
    show(event(301));
    expect(mounted.page.keyboard).not.toHaveBeenCalled();
    mounted.ready();
    show(event(301));
    bridge.keyboard.get("keyboardDidShow")!(event(0));
    bridge.keyboard.get("keyboardDidHide")!(event(0));
    expect(mounted.page.keyboard.mock.calls).toEqual([[owner, "willShow", 301], [owner, "didShow", 0], [owner, "didHide", 0]]);
    act(() => { bridge.state = "background"; bridge.onAppStateChange("background"); });
    expect(mounted.page.resetKeyboard).toHaveBeenCalledOnce();
    show(event(200));
    act(() => { bridge.state = "active"; bridge.onAppStateChange("active"); bridge.onContentProcessDidTerminate(); });
    mounted.ready();
    expect(bridge.instanceId).not.toBe(owner);
    show(event(299));
    expect(mounted.page.keyboard).toHaveBeenCalledTimes(3);
    bridge.keyboard.get("keyboardWillShow")!(event(300));
    expect(mounted.page.keyboard).toHaveBeenLastCalledWith(bridge.instanceId, "willShow", 300);
    act(() => { root!.unmount(); root = undefined; });
    expect(bridge.keyboard.size).toBe(0);
  });

  it("defers a background process recovery until the app becomes active", () => {
    const mounted = mount(plainTextMobileComposerDraft("kept"));
    mounted.ready();
    const oldInstanceId = bridge.instanceId;
    bridge.state = "background";
    act(() => bridge.onContentProcessDidTerminate());
    expect(bridge.mounts).toBe(1);
    expect(bridge.instanceId).toBe(oldInstanceId);

    bridge.state = "active";
    act(() => bridge.onAppStateChange("active"));
    expect(bridge.mounts).toBe(2);
    expect(bridge.instanceId).not.toBe(oldInstanceId);
    mounted.ready();
    expect(mounted.page.document).toEqual({ version: 1, nodes: [{ type: "text", text: "kept" }] });
  });

  it("rebuilds one unresponsive ready editor and clears heartbeat timers on unmount", () => {
    vi.useFakeTimers();
    const mounted = mount(plainTextMobileComposerDraft("initial"));
    mounted.ready();
    act(() => vi.advanceTimersByTime(20_000));
    expect(mounted.page.ping).toHaveBeenCalledTimes(1);
    expect(bridge.mounts).toBe(2);
    expect(mounted.onError).toHaveBeenCalledWith(expect.stringMatching(/stopped responding/u));
    act(() => root?.unmount());
    root = undefined;
    expect(vi.getTimerCount()).toBe(0);
  });
});
