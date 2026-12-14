// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MobilePendingSendBubble } from "./MobilePendingSendBubble";
import { plainTextMobileComposerDraft } from "./mobile-composer-document";
import type { MobilePendingSendProgress } from "./mobile-pending-send";
import type { MobileAttachmentFiles, MobileVerifiedOwnedBytes } from "./mobile-attachment-files";

const native = vi.hoisted(() => ({ state: "active", listeners: new Set<(state: string) => void>(),
  measure: undefined as ((event: { nativeEvent: { lines: unknown[] } }) => void) | undefined }));
vi.mock("./MobileMarkdownMessage", () => ({ MobileMarkdownMessage: () => { throw new Error("Pending text must stay plain."); } }));
vi.mock("./MobileSelectableMessageText", () => ({ MobileSelectableMessageText: () => { throw new Error("No quote actions on pending text."); } }));
vi.mock("react-native", async () => {
  const React = await import("react");
  const element = (tag: string) => ({ children, style, accessibilityLabel, source, testID, numberOfLines, selectable,
    accessibilityRole, accessibilityState, onTextLayout, onPress }: { children?: ReactNode; style?: unknown; accessibilityLabel?: string;
    source?: { uri: string }; testID?: string; numberOfLines?: number; selectable?: boolean; accessibilityRole?: string;
    accessibilityState?: { expanded?: boolean }; onTextLayout?: typeof native.measure; onPress?: () => void }) => {
    if (onTextLayout) native.measure = onTextLayout;
    return React.createElement(tag, { "aria-label": accessibilityLabel, "aria-expanded": accessibilityState?.expanded, role: accessibilityRole,
      "data-testid": testID, "data-lines": numberOfLines, "data-selectable": selectable, onClick: onPress,
      ...(source ? { src: source.uri } : {}), style: Object.assign({}, ...[style].flat()) }, children);
  };
  return { Text: element("span"), View: element("div"), Image: element("img"), ActivityIndicator: () => React.createElement("i", { "data-status": "busy" }),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    AppState: { get currentState() { return native.state; }, addEventListener: (_type: string, listener: (state: string) => void) => {
      native.listeners.add(listener); return { remove: () => native.listeners.delete(listener) };
    } } };
});
let root: Root | undefined, host: HTMLDivElement | undefined;
const colors = { background: "#fff", surface: "#fff", ink: "#111", muted: "#777", accent: "#f90", border: "#ddd", brandBackground: "#ffe", negative: "#bb0000" };
afterEach(async () => { if (root) await act(() => root!.unmount()); host?.remove(); root = undefined; native.state = "active"; native.measure = undefined; native.listeners.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("keeps the original pending body on the wallpaper tint and returns to the opaque bubble when wallpaper is hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const progress: MobilePendingSendProgress = { phase: "accepted", sentAt: Date.now(), input: plainTextMobileComposerDraft("Original accepted input") };
  const wallpaper = { raisedSurface: "#ffffff9b", raisedBackground: "#f7f6f39b", raisedBrand: "#fff1db9b" };
  const render = (theme: typeof colors & { wallpaper?: typeof wallpaper }) => act(() => root!.render(createElement(MobilePendingSendBubble, {
    progress, colors: theme, files: { readOwnedBytes: vi.fn() }, ownerKey: "task/operation", profileId: "original-profile", locale: "en"
  })));
  const background = () => host!.querySelector<HTMLElement>("[data-testid='message.userBody']")!.closest<HTMLElement>("[style*='background-color']")!.style.backgroundColor;
  await render({ ...colors, wallpaper });
  const expected = document.createElement("span").style;
  expected.backgroundColor = wallpaper.raisedBrand;
  expect(background()).toBe(expected.backgroundColor);
  expect(host.textContent).toContain("Original accepted input");
  expect(host.textContent).toContain("Accepted by Joko");
  await render(colors);
  expect(background()).toBe("rgb(255, 255, 238)");
});

it("shows the original body immediately, delays transient status and marks only the image whose upload failed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.useFakeTimers(); vi.setSystemTime(2_000);
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  const files: Pick<MobileAttachmentFiles, "readOwnedBytes"> = { readOwnedBytes: vi.fn(async () => ({ uri: "file:///private/original.png", byteSize: 1, sha256Hex: "a".repeat(64), bytes: Uint8Array.of(1) })) };
  const attachments = ["one", "two"].map(attachmentId => ({ attachmentId, state: "local" as const, kind: "image" as const,
    fileName: `${attachmentId}.png`, mediaType: "image/png", byteSize: 1, sha256Hex: "a".repeat(64), capturedAtUnixMs: 1_000 }));
  const progress: MobilePendingSendProgress = { phase: "preparing", sentAt: 2_000, input: { ...plainTextMobileComposerDraft("Original message"), attachments } };
  const render = (value: MobilePendingSendProgress) => act(() => root!.render(createElement(MobilePendingSendBubble, { progress: value,
    files, ownerKey: "task/operation", profileId: "original-profile", locale: "en", colors })));
  await render(progress);
  expect(host.textContent).toContain("Original message"); expect(host.textContent).not.toContain("Preparing");
  expect(files.readOwnedBytes).toHaveBeenCalledWith("original-profile", "one", 1, "a".repeat(64));
  await act(() => vi.advanceTimersByTimeAsync(301)); expect(host.querySelector('[data-status="busy"]')).not.toBeNull();
  await render({ ...progress, phase: "failed", attachmentId: "two", error: "Upload unavailable" });
  const first = Array.from(host.querySelectorAll("span")).find(node => node.textContent === "one.png")!;
  const second = Array.from(host.querySelectorAll("span")).find(node => node.textContent === "two.png")!;
  expect(first.style.color).toBe("rgb(17, 17, 17)"); expect(second.style.color).toBe("rgb(187, 0, 0)");
  expect(second.parentElement?.textContent).toContain("Upload failed"); expect(first.parentElement?.textContent).not.toContain("Upload failed");
  expect(host.textContent).toContain("Upload unavailable");
});

it("bounds long pending text by visual lines, keeping expansion local to the original task, operation and text", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  const files: Pick<MobileAttachmentFiles, "readOwnedBytes"> = { readOwnedBytes: vi.fn<MobileAttachmentFiles["readOwnedBytes"]>() };
  const text = "Visible source ".repeat(15).trimEnd();
  const original: MobilePendingSendProgress = { sentAt: 1, input: plainTextMobileComposerDraft(text), phase: "sending" };
  const action = vi.fn();
  const render = (ownerKey: string, progress = original) => act(() => root!.render(createElement(MobilePendingSendBubble,
    { ownerKey, progress, files, profileId: "profile", locale: "en", colors }, createElement("button", { onClick: action }, "Receipt"))));
  const body = () => host!.querySelector('[data-testid="message.userBody"]')!;
  const toggle = () => host!.querySelector<HTMLElement>('[data-testid="message.userCollapse"]');
  const measure = (count: number) => act(() => native.measure!({ nativeEvent: { lines: Array.from({ length: count }) } }));
  await render("task/operation");
  expect(host.querySelector('[data-testid="message.userMeasure"]')?.getAttribute("data-lines")).toBe("15");
  await measure(14);
  expect(toggle()).toBeNull();
  await measure(15);
  expect(body().getAttribute("data-lines")).toBe("10");
  expect(body().getAttribute("data-selectable")).toBe("true");
  expect(body().textContent).toBe(text);
  expect(toggle()?.getAttribute("role")).toBe("button");
  expect(toggle()?.getAttribute("aria-label")).toBe("Expand message");
  expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
  await act(() => toggle()!.click());
  await render("task/operation", { ...original, phase: "unknown" });
  expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
  expect(body().getAttribute("data-lines")).toBeNull();
  const late = native.measure!;
  await render("other/operation");
  await act(() => late({ nativeEvent: { lines: Array.from({ length: 15 }) } }));
  expect(toggle()).toBeNull();
  await measure(15);
  await act(() => toggle()!.click());
  await render("other/next");
  expect(toggle()).toBeNull();
  await measure(15);
  await act(() => toggle()!.click());
  const fenced = ["```ts", ...Array.from({ length: 16 }, () => "const line = 1;"), "```"].join("\n");
  await render("other/next", { ...original, input: plainTextMobileComposerDraft(fenced), phase: "failed", error: "Not delivered" });
  expect(body().getAttribute("data-lines")).toBe("10");
  await act(() => toggle()!.click());
  expect(body().textContent).toBe(fenced);
  expect(toggle()?.getAttribute("aria-label")).toBe("Collapse message");
  await act(() => toggle()!.click());
  expect(body().getAttribute("data-lines")).toBe("10");
  expect(host.textContent).toContain("Not delivered");
  expect(host.querySelector("button")?.textContent).toBe("Receipt");
  expect(action).not.toHaveBeenCalled();
  expect(files.readOwnedBytes).not.toHaveBeenCalled();
});

it("does not materialize a late private image after the phone enters background", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  let finish!: (value: MobileVerifiedOwnedBytes) => void;
  const files: Pick<MobileAttachmentFiles, "readOwnedBytes"> = { readOwnedBytes: vi.fn(() => new Promise<MobileVerifiedOwnedBytes>(resolve => { finish = resolve; })) };
  const progress: MobilePendingSendProgress = { phase: "uploading", sentAt: Date.now(), attachmentId: "image", input: { ...plainTextMobileComposerDraft(""), attachments: [{
    attachmentId: "image", state: "local", kind: "image", fileName: "private.png", mediaType: "image/png", byteSize: 1, sha256Hex: "a".repeat(64), capturedAtUnixMs: 1_000 }] } };
  await act(() => root!.render(createElement(MobilePendingSendBubble, { progress, files, profileId: "original-profile", locale: "en",
    ownerKey: "task/operation", colors })));
  await act(() => { native.state = "background"; native.listeners.forEach(listener => listener("background")); });
  await act(() => finish({ uri: "file:///private/late.png", byteSize: 1, sha256Hex: "a".repeat(64), bytes: Uint8Array.of(1) }));
  expect(host.querySelector("img")).toBeNull(); expect(host.textContent).toContain("private.png");
});
