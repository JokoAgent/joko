// @vitest-environment jsdom
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { act, createElement, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { ExtensionCardPreviewResourceSchema, ExtensionCardServicePollShortcutPreviewResponseSchema,
  ExtensionCardServiceReadShortcutResourceResponseSchema, shortcutPreviewLimits, ExtensionCardTaskShortcutSchema, shortcutPreviewIndex } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { MobileMinimizedShortcutBar, MobileTaskShortcutPreview } from "./MobileTaskShortcutPreview";
import * as snapshots from "./mobile-file-html-snapshot";
import { useMobileTaskShortcuts } from "./use-mobile-task-shortcuts";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const native = vi.hoisted(() => ({
  listeners: new Set<(value: string) => void>(), state: "active", web: {} as Record<string, any>,
  inject: vi.fn(), back: vi.fn(), remove: vi.fn()
}));
vi.mock("react-native", () => {
  const box = ({ children, pointerEvents }: { children?: ReactNode; pointerEvents?: string }) => createElement("div", { "data-events": pointerEvents }, children);
  return { View: box, Text: box, ScrollView: box, Image: box, ActivityIndicator: box, Keyboard: { dismiss: vi.fn() },
    StyleSheet: { create: (rules: object) => rules, hairlineWidth: 1, absoluteFill: {} },
    BackHandler: { addEventListener: (_: string, handler: () => void) => { native.back = vi.fn(handler); return { remove: native.remove }; } },
    Pressable: ({ children, onPress, disabled, accessibilityLabel }: {
      children?: ReactNode; onPress?: () => void; disabled?: boolean; accessibilityLabel?: string
    }) => createElement("button", { onClick: onPress, "aria-label": accessibilityLabel, disabled }, children),
    AppState: { get currentState() { return native.state; }, addEventListener: (_: string, listener: (state: string) => void) => {
      native.listeners.add(listener); return { remove: () => native.listeners.delete(listener) };
    } } };
});
vi.mock("react-native-webview", async () => {
  const { useImperativeHandle } = await import("react");
  return { WebView: (props: Record<string, any>) => {
    useImperativeHandle(props.ref, () => ({ injectJavaScript: native.inject }));
    native.web = props;
    return createElement("section", { "data-preview": "page" });
  } };
});

const hint = create(ExtensionCardTaskShortcutSchema, { cardId: "card", actionId: "play", revision: "a".repeat(64), label: "Play", icon: "gamepad" });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const html = '<button onclick="this.textContent=2">One</button><script>window.addEventListener("joko:visibility",e=>document.title=String(e.detail.visible))</script>';
const entrySha256 = digest(html), revision = digest(shortcutPreviewIndex(entrySha256, true, false, []));
const body = (immersive = true, play = false) => create(ExtensionCardServicePollShortcutPreviewResponseSchema, {
  active: true, extensionName: "Example", html, entrySha256, immersive, play,
  revision: digest(shortcutPreviewIndex(entrySha256, immersive, play, []))
});
const colors = { background: "#fff", border: "#aaa", ink: "#111", muted: "#666" };
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.(); dispose = undefined; native.inject.mockReset(); native.listeners.clear(); native.state = "active";
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

async function mount(entry = hint) {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let live = "original", focused = true;
  const element = document.body.appendChild(document.createElement("main")), root = createRoot(element);
  dispose = () => { act(() => root.unmount()); element.remove(); };
  const poll = vi.fn(async (known: string, _signal: AbortSignal) => known
    ? create(ExtensionCardServicePollShortcutPreviewResponseSchema, { active: true, revision }) : body());
  const close = vi.fn(), failed = vi.fn(), owner = new AbortController(), resource = vi.fn();
  const dispatch = vi.fn(async () => ({ accepted: true, clickId: "click",
    preview: { poll, resource, current: () => live === "original", sessionId: "task", clickId: "click", close } }));
  const client = {
    taskHeaderSourceKey: () => live,
    taskShortcuts: (sessionId: string) => ({ sessionId, list: async () => [entry], dispatch, owner: owner.signal })
  };
  function Host() {
    const shortcuts = useMobileTaskShortcuts({ client, sessionId: "task", sourceKey: focused ? live : undefined, events: [],
      locale: "en", disabled: false, onError: failed, retainMinimized: true });
    return <>
      <button onClick={shortcuts.actions[0]?.onPress}>Header</button>
      <button onClick={() => shortcuts.launch(hint)}>Card</button>
      <button onClick={() => shortcuts.launch({ ...hint, revision: "old" })}>Stale</button>
      {shortcuts.minimized && <MobileMinimizedShortcutBar {...shortcuts.minimized} colors={colors} locale="en" />}
      {shortcuts.preview && <MobileTaskShortcutPreview preview={shortcuts.preview} colors={colors} locale="en"
        onClose={shortcuts.close} onMinimize={shortcuts.minimize} onError={failed}/>}
    </>;
  }
  const render = async (source: string, focus = true) => act(async () => {
    live = source; focused = focus; root.render(<StrictMode><Host /></StrictMode>);
  });
  await render("original");
  const click = async (title: string) => act(async () => {
    const button = Array.from(element.querySelectorAll("button")).find(node => node.textContent === title);
    expect(button, title).toBeDefined(); button!.click();
  });
  const state = async (value: string) => act(async () => { native.state = value; for (const listener of native.listeners) listener(value); });
  return { element, render, click, dispatch, failed, poll, close, state, resource };
}

it("resumes the original click by its card title and can end it without reopening or a live shortcut list", async () => {
  const f = await mount({ ...hint, title: "Night · Map", label: "Play · Night · Map" });
  await f.click("Card");
  const page = f.element.querySelector("[data-preview]");
  expect(page).toBeTruthy();
  await f.click("Minimize");
  const resume = () => f.element.querySelector<HTMLButtonElement>('[aria-label="Resume Night · Map"]');
  expect(resume()?.disabled).toBe(false);
  await f.state("background");
  await f.click("Resume Night · Map");
  expect(resume()).toBeTruthy();
  await f.state("active");
  await f.click("Resume Night · Map");
  expect(resume()).toBeNull();
  expect(f.element.querySelector("[data-preview]")).toBe(page);
  await f.click("Minimize");
  await f.render("original", false);
  expect(resume()?.disabled).toBe(true);
  await f.click("End preview");
  expect(resume()).toBeNull();
  expect(f.element.querySelector("[data-preview]")).toBeNull();
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.failed).not.toHaveBeenCalled();
});

it("uses the full button label without a title and retires the minimized row with its original connection", async () => {
  const f = await mount({ ...hint, label: "Play · Now" });
  await f.click("Header");
  await f.click("Minimize");
  expect(f.element.textContent).toContain("Resume Play · Now");
  await f.render("other");
  expect(f.element.textContent).not.toContain("Resume Play · Now");
  expect(f.element.textContent).not.toContain("End preview");
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it("runs an isolated interactive document and restores the original minimized page without repeating the click", async () => {
  const f = await mount();
  await f.click("Stale");
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.click("Card");
  const source = native.web.source;
  expect(f.element.textContent).toContain("Example");
  expect(native.web).toMatchObject({ incognito: true, allowFileAccess: false, domStorageEnabled: false,
    mediaCapturePermissionGrantType: "deny", javaScriptCanOpenWindowsAutomatically: false, geolocationEnabled: false });
  expect(native.web.onMessage).toBeUndefined();
  expect(source.html.indexOf("Content-Security-Policy")).toBeLessThan(source.html.indexOf(html));
  expect(source.html).toContain("connect-src 'none'");
  for (const url of ["https://example.com", "file:///data", "http://127.0.0.1:9700", "joko://task/other"]) {
    expect(native.web.onShouldStartLoadWithRequest({ url })).toBe(false);
  }
  const page = f.element.querySelector("[data-preview]");
  const dom = new JSDOM(source.html, { pretendToBeVisual: true, runScripts: "dangerously" });
  native.inject.mockImplementation((script: string) => dom.window.eval(script));
  try {
    await act(async () => { native.web.onLoadEnd(); });
    dom.window.document.querySelector("button").click();
    expect(dom.window.document.querySelector("button").textContent).toBe("2");
    await f.click("Minimize");
    expect(dom.window.document.title).toBe("false");
    expect(f.element.querySelector('[data-events="none"]')).toBeTruthy();
    await f.state("background"); await f.state("active");
    expect(dom.window.document.title).toBe("false");
    await f.click("Header");
    expect(dom.window.document.title).toBe("true");
    expect(dom.window.document.querySelector("button").textContent).toBe("2");
    expect(f.element.querySelector("[data-preview]")).toBe(page);
    expect(native.web.source).toBe(source);
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.poll).toHaveBeenLastCalledWith(revision, expect.any(AbortSignal));
    await f.click("Reload");
    expect(f.element.querySelector("[data-preview]")).not.toBe(page);
    expect(f.dispatch).toHaveBeenCalledOnce();
    await act(async () => { native.back(); });
    expect(f.element.querySelector("[data-preview]")).toBeNull();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.failed).not.toHaveBeenCalled();
  } finally { dom.window.close(); }
});

it("keeps the original game behind the native guide and retires a changed entry before showing it", async () => {
  const f = await mount();
  f.poll.mockResolvedValueOnce(body(true, true));
  await f.click("Header");
  const page = f.element.querySelector("[data-preview]");
  expect(page).toBeTruthy();
  await act(async () => { native.web.onLoadEnd(); });
  expect(native.inject).toHaveBeenLastCalledWith(expect.stringContaining("(false)"));
  await f.click("Start");
  expect(native.inject).toHaveBeenLastCalledWith(expect.stringContaining("(true)"));
  await f.click("Guide");
  expect(native.inject).toHaveBeenLastCalledWith(expect.stringContaining("(false)"));
  await f.click("Resume");
  expect(f.element.querySelector("[data-preview]")).toBe(page);
  expect(f.dispatch).toHaveBeenCalledOnce();
  await act(async () => { native.back(); });
  f.poll.mockResolvedValueOnce({ ...body(), html: "replacement" });
  await f.click("Header");
  expect(f.failed).toHaveBeenCalledOnce();
  expect(f.element.querySelector("[data-preview]")).toBeNull();
});

it.each(["onContentProcessDidTerminate", "onRenderProcessGone"])(
  "rebuilds a minimized game on the same click only in the foreground after %s", async event => {
    const f = await mount();
    const game = body(true, true);
    f.poll.mockImplementation(async known => known
      ? create(ExtensionCardServicePollShortcutPreviewResponseSchema, { active: true, revision: game.revision }) : game);
    await f.click("Header");
    await f.click("Start");
    await f.click("Minimize");
    await f.state("background");
    const old = native.web;
    f.poll.mockClear();
    await act(async () => { old[event](); });
    expect(f.element.querySelector("[data-preview]")).toBeNull();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.poll).not.toHaveBeenCalled();
    await f.state("active");
    expect(f.poll).toHaveBeenCalledExactlyOnceWith("", expect.any(AbortSignal));
    expect(f.element.querySelector("[data-preview]")).not.toBeNull();
    expect(native.web.source).not.toBe(old.source);
    await act(async () => { native.web.onLoadEnd(); });
    expect(native.inject).toHaveBeenLastCalledWith(expect.stringContaining("(false)"));
    const replacement = native.web.source;
    await act(async () => { old.onError(); old[event](); old.onLoadEnd(); });
    expect(old.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(false);
    expect(native.web.source).toBe(replacement);
    await f.click("Header");
    expect(f.poll).toHaveBeenLastCalledWith(game.revision, expect.any(AbortSignal));
    await f.click("Start");
    expect(native.inject).toHaveBeenLastCalledWith(expect.stringContaining("(true)"));
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.failed).not.toHaveBeenCalled();
    expect(f.close).not.toHaveBeenCalled();
  });

it("meters only original preview bytes during the first load and drops pending updates on reload", async () => {
  const sources: snapshots.WorkspaceHtmlSnapshotSource[] = [];
  vi.spyOn(snapshots, "startWorkspaceHtmlSnapshot").mockImplementation(async source => {
    sources.push(source);
    return { uri: "http://127.0.0.1:55320/__joko/" + "fe".repeat(24), close: async () => {} };
  });
  const f = await mount();
  const part = shortcutPreviewLimits.chunkBytes;
  const bytes = Buffer.alloc(part * 2, 5);
  const file = create(ExtensionCardPreviewResourceSchema, { path: "level.wasm", byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") });
  const page = body();
  page.resources.push(file);
  page.revision = digest(shortcutPreviewIndex(entrySha256, true, false, page.resources));
  f.poll.mockResolvedValue(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.resource.mockImplementation(async (revision, _path, sha256, offset) => {
    if (offset > 0) await gate;
    return create(ExtensionCardServiceReadShortcutResourceResponseSchema, {
      revision, sha256, offset, data: bytes.slice(offset, offset + part)
    });
  });
  await f.click("Header");
  expect(f.element.textContent).toContain("0%");
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  const stop = new AbortController();
  const script = await sources[0]!.resolve(file.path, bytes.length, stop.signal);
  let reading!: Promise<Uint8Array>;
  await act(async () => { reading = script.download(stop.signal); });
  expect(f.element.textContent).toContain("50%");
  expect(f.element.textContent).toContain("384.0 KB/s");
  expect(f.element.textContent).not.toContain("level.wasm");
  await act(async () => { release(); await reading; await vi.advanceTimersByTimeAsync(150); });
  expect(f.element.textContent).toContain("100%");
  await act(async () => { await script.download(stop.signal); await vi.advanceTimersByTimeAsync(150); });
  expect(f.element.textContent).toContain("100%");
  expect(f.element.textContent).not.toContain("200%");
  await act(async () => { await script.download(stop.signal); });
  await f.click("Reload");
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(f.element.textContent).toContain("0%");
  expect(f.element.textContent).not.toContain("100%");
  await act(async () => { native.web.onLoadEnd(); });
  expect(f.element.textContent).not.toContain("%");
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it("shows only a missing script name and lets the phone dismiss or reload it without a second click", async () => {
  const sources: snapshots.WorkspaceHtmlSnapshotSource[] = [];
  vi.spyOn(snapshots, "startWorkspaceHtmlSnapshot").mockImplementation(async source => {
    sources.push(source);
    return { uri: "http://127.0.0.1:55320/__joko/" + "fe".repeat(24), close: async () => {} };
  });
  const f = await mount();
  const file = { path: "available.js", sha256: digest("start"), byteLength: 5 };
  const page = body();
  page.resources.push(create(ExtensionCardPreviewResourceSchema, file));
  page.revision = digest(shortcutPreviewIndex(entrySha256, true, false, page.resources));
  f.poll.mockResolvedValue(page);
  await f.click("Header");
  const initial = native.web.source;
  await act(async () => { sources[0]!.onResourceFailure?.("private/missing.js"); });
  expect(f.element.textContent).toContain("Could not load missing.js");
  expect(f.element.textContent).not.toContain("private/");
  await f.click("Dismiss");
  expect(f.element.textContent).not.toContain("missing.js");
  expect(native.web.source).toBe(initial);
  await act(async () => { sources[0]!.onResourceFailure?.("library/decoder.wasm"); });
  expect(f.element.textContent).toContain("decoder.wasm");
  await f.click("Retry");
  expect(native.web.source).not.toBe(initial);
  await act(async () => { sources[0]!.onResourceFailure?.("old.js"); });
  expect(f.element.textContent).not.toMatch(/decoder\.wasm|old\.js/u);
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.failed).not.toHaveBeenCalled();
});

it("keeps a visible renderer failure retryable, rereads on reload and rejects another revision", async () => {
  const f = await mount();
  await f.click("Card");
  const original = native.web;
  await act(async () => { original.onError(); });
  expect(f.element.querySelector("[data-preview]")).toBeNull();
  expect(f.element.textContent).toContain("Could not display the plugin preview.");
  expect(f.close).not.toHaveBeenCalled();
  await f.click("Reload");
  expect(f.poll).toHaveBeenLastCalledWith("", expect.any(AbortSignal));
  expect(native.web.source).not.toBe(original.source);
  expect(f.element.textContent).not.toContain("Could not display the plugin preview.");
  f.poll.mockResolvedValueOnce(body(true, true));
  await f.click("Reload");
  expect(f.element.querySelector("[data-preview]")).toBeNull();
  expect(f.failed).toHaveBeenCalledOnce();
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it("discards a late replacement when the original task leaves while a minimized renderer is being reclaimed", async () => {
  const f = await mount();
  await f.click("Card");
  await f.click("Minimize");
  let resolve!: (value: ReturnType<typeof body>) => void;
  f.poll.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await act(async () => { native.web.onRenderProcessGone(); });
  expect(f.close).not.toHaveBeenCalled();
  expect(f.poll).toHaveBeenLastCalledWith("", expect.any(AbortSignal));
  const signal = f.poll.mock.calls.at(-1)![1];
  await f.render("other");
  expect(signal.aborted).toBe(true);
  await act(async () => { resolve(body()); });
  expect(f.element.querySelector("[data-preview]")).toBeNull();
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.failed).not.toHaveBeenCalled();
});

it("retires the original preview on revocation and rejects a late read after a task switch", async () => {
  const f = await mount();
  f.poll.mockResolvedValueOnce(body(false));
  await f.click("Header");
  expect(f.element.textContent).not.toContain("Minimize");
  f.poll.mockResolvedValueOnce(create(ExtensionCardServicePollShortcutPreviewResponseSchema));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.element.querySelector("[data-preview]")).toBeNull();
  expect(f.failed).toHaveBeenCalledOnce();
  let resolve!: (value: ReturnType<typeof body>) => void;
  f.poll.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await f.click("Header");
  const signal = f.poll.mock.calls.at(-1)![1];
  await f.render("other");
  expect(signal.aborted).toBe(true);
  await act(async () => { resolve(body()); });
  expect(f.element.querySelector("[data-preview]")).toBeNull();
  expect(f.close).toHaveBeenCalledTimes(2);
  expect(f.failed).toHaveBeenCalledOnce();
});
