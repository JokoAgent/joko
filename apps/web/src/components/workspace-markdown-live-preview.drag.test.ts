// @vitest-environment jsdom
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { DEFAULT_WORKSPACE_MARKDOWN_TABLE_LABELS, workspaceMarkdownLivePreviewExtensions } from "./workspace-markdown-live-preview.js";

function mountInSecondDocument(source: string) {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const doc = frame.contentDocument!, owner = doc.defaultView!;
  owner.requestAnimationFrame = () => 1;
  owner.cancelAnimationFrame = () => {};
  const view = new EditorView({ parent: doc.body, doc: source, extensions: workspaceMarkdownLivePreviewExtensions(DEFAULT_WORKSPACE_MARKDOWN_TABLE_LABELS) });
  vi.spyOn(view, "posAtCoords").mockImplementation(({ x }) => Math.min(x, view.state.doc.length));
  const mouse = (target: EventTarget, type: string, x: number) => {
    const event = new owner.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: x });
    if (type.startsWith("pointer")) Object.defineProperty(event, "pointerId", { value: 1 });
    target.dispatchEvent(event);
  };
  return { frame, doc, owner, view, mouse };
}

it.each(["cancel", "blur", "edit", "destroy"] as const)("retires a Markdown text drag in its own document on %s", reason => {
  const { frame, doc, owner, view, mouse } = mountInSecondDocument("Original text for selection");
  const removed = vi.spyOn(doc, "removeEventListener");
  try {
    mouse(view.contentDOM, "mousedown", 2);
    mouse(document, "mousemove", 10);
    expect(view.state.selection.main.head).toBe(2);
    mouse(doc, "mousemove", 10);
    expect(view.state.selection.main).toMatchObject({ anchor: 2, head: 10 });
    mouse(doc, "mouseup", 10);

    mouse(view.contentDOM, "mousedown", 12);
    removed.mockClear();
    if (reason === "destroy") view.destroy();
    else if (reason === "edit") view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x" } });
    else if (reason === "blur") owner.dispatchEvent(new owner.Event("blur"));
    else mouse(doc, "pointercancel", 12);
    expect(removed).toHaveBeenCalledWith("mousemove", expect.any(Function), true);
    expect(removed).toHaveBeenCalledWith("mouseup", expect.any(Function), true);
    const dispatch = vi.spyOn(view, "dispatch");
    mouse(doc, "mousemove", 20); mouse(doc, "mouseup", 20);
    expect(dispatch).not.toHaveBeenCalled();
  } finally { view.destroy(); frame.remove(); }
});

it.each(["cancel", "edit", "destroy"] as const)("retires a Markdown table resize before a late release on %s", reason => {
  const source = "| Name | Value |\n| --- | --- |\n| One | Two |";
  const { frame, doc, view, mouse } = mountInSecondDocument(source);
  const removed = vi.spyOn(doc, "removeEventListener");
  try {
    const handle = view.dom.querySelector<HTMLElement>(".cm-md-table-resize-handle")!;
    mouse(handle, "pointerdown", 10); mouse(doc, "pointermove", 100);
    if (reason === "edit") view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "New document" } });
    else if (reason === "destroy") view.destroy();
    else mouse(doc, "pointercancel", 100);
    expect(removed).toHaveBeenCalledWith("pointermove", expect.any(Function), true);
    expect(removed).toHaveBeenCalledWith("pointerup", expect.any(Function), true);
    const dispatch = vi.spyOn(view, "dispatch");
    mouse(doc, "pointerup", 100);
    expect(dispatch).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(reason === "edit" ? "New document" : source);
  } finally { view.destroy(); frame.remove(); }
});
