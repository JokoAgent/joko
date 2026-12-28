// @vitest-environment jsdom
/// <reference types="node" />
import { Blob as NativeBlob, File as NativeFile } from "node:buffer";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { extensionSettingsProfileKey } from "./extension-settings-operation.js";
import { LocalState } from "./local-state.js";
import type { NewSessionLocalDraft } from "./model.js";
import { attachRegionCapture, newCaptureAddress, registerCaptureComposer, releaseCaptureTickets, useRegionCaptureComposer } from "./region-capture-composer.js";

const owner = "profile-occurrence";
const policy = { images: true, files: false, maximumItems: 2, maximumBytes: 32 };
const task = (id: string) => ({ kind: "task" as const, identity: JSON.stringify(["generation", id]), sessionId: id });
const shot = () => ({ id: "shot", file: new File(["pixels"], "region.png", { type: "image/png" }), kind: "image" as const });
const profile = { id: "profile", serverId: "service", deviceId: "desktop", name: "Primary", origin: "https://desktop.invalid" };
const listeners: Array<() => void> = [];
const start = vi.fn(async (_owner: string, _key: string) => true);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("Blob", NativeBlob); vi.stubGlobal("File", NativeFile);
  vi.stubGlobal("jokoDesktop", { platform: "win32", regionCapture: { startForDraft: start } });
  start.mockReset();
});
afterEach(() => {
  for (const stop of listeners.splice(0)) stop();
  releaseCaptureTickets(document, owner);
  document.body.replaceChildren();
  vi.useRealTimers(); vi.unstubAllGlobals();
});

function target(id: string) {
  const root = document.createElement("section");
  document.body.append(root);
  root.tabIndex = 0;
  root.getBoundingClientRect = () => new DOMRect(40, 50, 80, 60);
  return { root, owner, address: task(id), policy, locked: false, disabled: false, insert: vi.fn(), failed: vi.fn(), close: vi.fn() };
}
function shown(id: string) {
  const entry = target(id);
  listeners.push(registerCaptureComposer(entry.root, () => entry));
  return entry;
}
const send = (patch: Partial<Parameters<typeof attachRegionCapture>[0]> = {}) =>
  attachRegionCapture({ doc: document, owner, image: shot(), current: () => true, ...patch });
function mounted(id: string) {
  const source = target(id), root = createRoot(source.root);
  let launch: ReturnType<typeof useRegionCaptureComposer>;
  function Panel() { launch = useRegionCaptureComposer(source); return <button>Capture</button>; }
  act(() => root.render(<Panel />));
  const stop = () => act(() => root.unmount());
  listeners.push(stop);
  return { source, launch: () => launch!(), stop: () => { listeners.splice(listeners.indexOf(stop), 1); stop(); } };
}

it("prefers the last visible focused split composer, skips clipped panes and falls back only without an eligible surface", async () => {
  const left = shown("left"), right = shown("right");
  expect(await send()).toBe("inserted");
  expect(right.insert).toHaveBeenCalledOnce();
  left.root.focus(); left.root.blur();
  expect(await send()).toBe("inserted");
  expect(left.insert).toHaveBeenCalledOnce();
  const clip = document.createElement("div");
  clip.style.overflowX = "hidden"; clip.getBoundingClientRect = () => new DOMRect(300, 10, 200, 200);
  document.body.append(clip); clip.append(left.root); left.root.focus();
  expect(await send()).toBe("inserted");
  expect(right.insert).toHaveBeenCalledTimes(2);
  right.root.setAttribute("inert", "");
  expect(await send()).toBe("new");
  left.root.remove();
  right.root.removeAttribute("inert");
  right.disabled = true;
  expect(await send()).toBe("unavailable");
  expect(right.insert).toHaveBeenCalledTimes(2);
  expect(await send({ draftKey: "unknown" })).toBe("unavailable");
});

it("waits for the add panel to close and uses the original draft once even when another pane takes focus", async () => {
  vi.useFakeTimers();
  const { source, launch } = mounted("original"), other = shown("newer");
  const panel = document.createElement("div");
  panel.className = "composer-add-menu__panel";
  document.body.append(panel);
  const started = launch();
  expect(source.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(150);
  expect(start).not.toHaveBeenCalled();
  panel.remove();
  await vi.advanceTimersByTimeAsync(40);
  await started;
  expect(start).toHaveBeenCalledExactlyOnceWith(owner, expect.any(String));
  const key = start.mock.calls[0]![1];
  expect(key).not.toContain("original");
  other.root.focus();
  expect(await send({ owner: "replacement", draftKey: key })).toBe("unavailable");
  expect(await send({ draftKey: key })).toBe("inserted");
  expect(await send({ draftKey: key })).toBe("unavailable");
  expect(source.insert).toHaveBeenCalledOnce();
  expect(other.insert).not.toHaveBeenCalled();
});

it("retires a cancelled or rejected launch and never delivers through another document occurrence", async () => {
  vi.useFakeTimers();
  const { source, launch, stop } = mounted("original");
  start.mockResolvedValueOnce(false);
  const first = launch();
  await vi.advanceTimersByTimeAsync(45); await first;
  expect(source.failed).toHaveBeenCalledOnce();
  expect(await send({ draftKey: start.mock.calls[0]![1] })).toBe("unavailable");
  const second = launch(); stop();
  await vi.advanceTimersByTimeAsync(45); await second;
  expect(start).toHaveBeenCalledOnce();
  expect(source.insert).not.toHaveBeenCalled();
});

it("waits through the locked send and one settled check, cancelling on expiry and owner replacement", async () => {
  vi.useFakeTimers();
  const editor = shown("draft");
  editor.locked = true;
  const waiting = send();
  await vi.advanceTimersByTimeAsync(200);
  editor.locked = false;
  await vi.advanceTimersByTimeAsync(200);
  expect(editor.insert).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(await waiting).toBe("inserted");
  editor.locked = true;
  let active = true;
  const stopped = send({ current: () => active });
  active = false;
  await vi.advanceTimersByTimeAsync(200);
  expect(await stopped).toBe("unavailable");
  const expired = send();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await expired).toBe("unavailable");
  expect(editor.insert).toHaveBeenCalledOnce();
});

it("does not bypass the dispatch lock on a second surface sharing the same draft", async () => {
  vi.useFakeTimers();
  const original = shown("same"), other = shown("same");
  original.locked = true;
  other.root.focus();
  const waiting = send();
  await vi.advanceTimersByTimeAsync(400);
  expect(other.insert).not.toHaveBeenCalled();
  original.locked = false;
  await vi.advanceTimersByTimeAsync(400);
  expect(await waiting).toBe("inserted");
  expect(other.insert).toHaveBeenCalledOnce();
  expect(original.insert).not.toHaveBeenCalled();
});

it("preserves intervening edits and the paired revision when the exact original task is no longer mounted", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const { launch, stop } = mounted("original");
  await launch();
  const draftKey = start.mock.calls[0]![1];
  stop();
  const other = shown("other");
  await local.saveDraft(profile.serverId, profile.id, "original", {
    deliveryMode: "steer", text: "later edit", attachments: [], mentions: [], extraDirectoryIds: ["approved"]
  }, "application", { owner: extensionSettingsProfileKey(profile), generation: 1n, backendId: "pi", targetId: "repo" });
  expect(await send({ draftKey, save: (target, image, check) => local.appendDetachedScreenshot(profile, target, image, check) })).toBe("stored");
  expect(other.insert).not.toHaveBeenCalled();
  const reopened = await LocalState.open();
  const original = await reopened.readDraftSnapshot(profile.serverId, profile.id, "original");
  expect(original).toMatchObject({ revision: 2, draft: { text: "later edit", deliveryMode: "steer", extraDirectoryIds: ["approved"],
    attachments: [{ id: "shot", kind: "image" }] } });
  expect(await original.draft!.attachments[0]!.file.text()).toBe("pixels");
  expect(await reopened.listPendingPairedDrafts(profile)).toMatchObject([{ id: "original", revision: 2 }]);
  const destination = { address: task("original"), policy };
  expect(await local.appendDetachedScreenshot(profile, destination, shot(), () => true)).toBe(false);
  await local.discardDeletedSessionDrafts(profile.serverId, profile.id, ["original"]);
  expect(await local.appendDetachedScreenshot(profile, destination, shot(), () => true)).toBe(false);
  expect(await local.readDraft(profile.serverId, profile.id, "original")).toBeUndefined();
});

it("appends to the original new-task form only, subject to the saved owner, media limits and a final mount check", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const draft: NewSessionLocalDraft = { selection: { kind: "target", targetId: "one" }, nativeStart: { kind: "fresh" },
    text: "still here", editorDocument: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "still here" }] }] },
    attachments: [], mentions: [], providerId: "model-provider", modelId: "vision",
    permissionMode: "ask", planMode: false, fastMode: false };
  const scope = profile.serverId + "\u0000" + profile.id;
  const destination = { address: newCaptureAddress(draft), policy };
  await local.saveNewSessionDraft(scope, draft, { owner: extensionSettingsProfileKey(profile), profileId: profile.id,
    backendId: "pi", backendGeneration: 3, target: { id: "one", revision: 4n, workspaceId: "workspace" } });
  const original = (await local.pendingNewComposerDraft(profile))!.row;
  const current = () => true;
  for (const limit of [{ images: false }, { maximumBytes: 2 }, { maximumItems: 0 }]) {
    expect(await local.appendDetachedScreenshot(profile, { ...destination, policy: { ...policy, ...limit } }, shot(), current)).toBe(false);
  }
  expect(await local.appendDetachedScreenshot({ ...profile, deviceId: "different" }, destination, shot(), current)).toBe(false);
  expect(await local.appendDetachedScreenshot(profile, destination, shot(), vi.fn(() => false).mockReturnValueOnce(true))).toBe(false);
  expect(await local.appendDetachedScreenshot(profile, destination, shot(), current)).toBe(true);
  expect((await local.pendingNewComposerDraft(profile))?.row.token).not.toBe(original.token);
  const reopened = await LocalState.open();
  expect(await reopened.readNewSessionDraft(scope)).toMatchObject({ text: "still here", attachments: [{ id: "shot" }] });
  await reopened.saveNewSessionDraft(scope, { ...draft, modelId: "replacement" });
  expect(await local.appendDetachedScreenshot(profile, destination, shot(), current)).toBe(false);
  expect((await reopened.readNewSessionDraft(scope))!.attachments).toEqual([]);
});
