// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import History from "@tiptap/extension-history";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { afterEach, expect, it, vi } from "vitest";
import { findExtensionDraft, registerExtensionDraft } from "./extension-draft.js";
import { bindExtensionDraftBridge } from "./extension-draft-bridge.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  document.body.replaceChildren();
});

function mount(owner = "A") {
  const editor = new Editor({
    extensions: [Document, Paragraph, Text, History],
    element: document.body.appendChild(document.createElement("div")),
    content: "<p>initial</p>"
  });
  const unmount = registerExtensionDraft(editor, owner);
  cleanup.push(() => editor.destroy(), unmount);
  return { editor, draft: findExtensionDraft(document, owner)!, unmount };
}

it("binds offsets and replacements to one document and selection revision, including undo", () => {
  const { draft, editor } = mount();
  const { revision } = draft.snapshot();
  expect(() => draft.apply({ mode: "replace", text: "bad" })).toThrow("invalid_draft");
  expect(() => draft.apply({ mode: "replace-selection", revision, text: "" })).toThrow("selection_unavailable");
  editor.commands.setTextSelection({ from: 1, to: 4 });
  expect(() => draft.apply({ mode: "replace-selection", revision, text: "bad" })).toThrow("draft_changed");
  const current = draft.snapshot();
  expect(current.selection).toEqual({ from: 1, to: 4, text: "ini" });
  draft.apply({ mode: "replace-selection", revision: current.revision, text: "par" });
  expect(editor.getText()).toBe("partial");
  expect(editor.commands.undo()).toBe(true);
  expect(editor.getText()).toBe("initial");
  const long = "x".repeat(128000);
  draft.apply({ mode: "append", text: long });
  const first = draft.apply({ mode: "read" });
  if (!("chunk" in first)) throw new Error("Missing chunk");
  expect(first.nextOffset).toBe(128000);
  expect(() => draft.apply({ mode: "read", offset: first.nextOffset })).toThrow("invalid_draft");
  const rest = draft.apply({ mode: "read", revision: first.revision, offset: first.nextOffset });
  if (!("chunk" in rest)) throw new Error("Missing final chunk");
  expect(rest.nextOffset).toBeNull();
  expect(JSON.parse(first.chunk + rest.chunk)).toEqual(editor.getJSON());
  editor.commands.setTextSelection(1);
  expect(() => draft.apply({ mode: "read", revision: first.revision, offset: 1 })).toThrow("draft_changed");
});

it("rejects malformed or oversized input, ambiguous panes, locked editors and active IME", () => {
  const { draft, editor } = mount();
  for (const input of [{ text: 10 }, { document: {} }, { text: "x", document: {} }, { text: "x".repeat(128001) },
    { document: { type: "doc", content: [{ type: "untrustedReference" }] } }]) {
    expect(() => draft.apply({ mode: "append", ...input })).toThrow("invalid_draft");
  }
  expect(findExtensionDraft(document, "B")).toBeUndefined();
  expect(findExtensionDraft(document.implementation.createHTMLDocument(), "A")).toBeUndefined();
  const second = mount();
  expect(findExtensionDraft(document, "A")).toBeUndefined();
  second.unmount();
  expect(findExtensionDraft(document, "A")).toBe(draft);
  const other = mount("B");
  other.unmount();
  expect(() => other.draft.snapshot()).toThrow("draft_unavailable");
  const ime = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  expect(() => draft.apply({ mode: "append", text: "x" })).toThrow("draft_unavailable");
  ime.mockRestore();
  editor.setEditable(false);
  expect(() => draft.apply({ mode: "append", text: "x" })).toThrow("draft_unavailable");
  expect(editor.getText()).toBe("initial");
});

it("rechecks the original isolated frame and editor even for an append awaiting authority", async () => {
  const { editor, unmount } = mount();
  const frame = document.body.appendChild(document.createElement("iframe"));
  let finish!: (allowed: boolean) => void;
  const authorize = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const postMessage = vi.fn();
  const port = { postMessage, close: vi.fn() } as unknown as MessagePort;
  cleanup.push(bindExtensionDraftBridge(document, "A", "surface", () => frame.contentWindow, authorize));
  const send = (source: Window | null, origin: string, surfaceId: string) => window.dispatchEvent(new MessageEvent("message", {
    source, origin, ports: [port], data: { type: "joko:task-draft", surfaceId, request: { mode: "append", text: "unsafe" } }
  }));
  send(window, "null", "surface");
  send(frame.contentWindow, "https://example.com", "surface");
  send(frame.contentWindow, "null", "another");
  expect(authorize).not.toHaveBeenCalled();
  send(frame.contentWindow, "null", "surface");
  finish(false);
  await Promise.resolve();
  expect(postMessage).toHaveBeenLastCalledWith({ error: "draft_unavailable" });
  send(frame.contentWindow, "null", "surface");
  unmount();
  const replacement = mount();
  finish(true);
  await Promise.resolve();
  expect(postMessage).toHaveBeenCalledTimes(2);
  expect(postMessage).toHaveBeenLastCalledWith({ error: "draft_unavailable" });
  expect(replacement.editor.getText()).toBe("initial");
  expect(editor.getText()).toBe("initial");
});
