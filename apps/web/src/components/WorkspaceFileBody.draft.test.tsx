// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { Code, ConnectError } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { deferred } from "../deferred.test-support.js";
import type { WorkspaceFilePreviewView } from "../model.js";
import { workspaceDocumentController } from "../workspace-document-controller.js";
import { WorkspaceFileBody, type WorkspaceFileBodyHandle } from "./WorkspaceFileBody.js";
import type { WorkspaceFileReconnectDraft } from "./workspace-file-editor.js";

vi.mock("./WorkspaceTextEditor.js", async () => {
  const { forwardRef } = await import("react");
  return {
    WorkspaceTextEditor: forwardRef<HTMLTextAreaElement, {
      readonly value: string;
      readonly onChange?: (value: string) => void;
    }>(function Editor({ value, onChange }, ref) {
      return <textarea ref={ref} value={value} readOnly={onChange === undefined} onChange={event => onChange?.(event.target.value)} />;
    })
  };
});

it.each([["csv", ","], ["tsv", "\t"]] as const)("keeps %s table and source on the same snapshot while a reconnect draft waits for its editor", async (extension, separator) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const path = `report.${extension}`;
  const contents = (name: string) => `Name${separator}Count\n${name}${separator}42`;
  const draft: WorkspaceFileReconnectDraft = { current: {
    baseline: { path, text: contents("Disk"), revision: "original" }, editorText: contents("Recovered")
  } };
  const write = vi.fn();
  const controller = { state: { effectiveLocale: "en", preferences: {} }, writeWorkspaceTextFile: write,
    getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn() } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const render = (canWrite: boolean, name = "Disk", revision = "original") => act(async () => root.render(
    <WorkspaceFileBody controller={controller} workspaceId="workspace" sessionId="task" path={path}
      preview={{ path, name: path, kind: "text", text: contents(name), revision, truncated: false }}
      canWrite={canWrite} reconnectDraft={draft} labels={{ unsaved: "Draft pending", reloadDisk: "Reload disk" }} />
  ));
  const click = (label: string) => act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === label)!.click());
  const cells = () => [...host.querySelectorAll("tbody td")].map(cell => cell.textContent);
  const editor = () => host.querySelector("textarea")!;
  try {
    await render(false);
    expect(cells()).toEqual(["Disk", "42"]);
    expect(host.querySelector(".workspace-file-body__mode-bar")?.textContent).not.toContain("Draft pending");
    await click("Source");
    expect(editor().readOnly).toBe(true);
    expect(editor().value).toBe(contents("Disk"));
    await click("Table");
    expect(cells()).toEqual(["Disk", "42"]);
    expect(draft.current?.editorText).toBe(contents("Recovered"));

    await render(true);
    expect(cells()).toEqual(["Recovered", "42"]);
    expect(host.querySelector(".workspace-file-body__mode-bar")?.textContent).toContain("Draft pending");
    await click("Source");
    expect(editor().value).toBe(contents("Recovered"));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), contents("Latest"));
      editor().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Table");
    expect(cells()).toEqual(["Latest", "42"]);
    await render(true, "External", "changed");
    expect(cells()).toEqual(["Latest", "42"]);
    await click("Source");
    await click("Reload disk");
    expect(editor().value).toBe(contents("External"));
    await click("Table");
    expect(cells()).toEqual(["External", "42"]);
    expect(draft.current).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("restores the original draft and disk baseline after the Files editor remounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const identity = { sessionId: "reconnect-task", workspaceId: "reconnect-workspace", path: "notes.txt" };
  const write = vi.fn<AppController["writeWorkspaceTextFile"]>(async () => ({ path: identity.path, name: identity.path, revision: "saved" }));
  const controller = {
    state: { effectiveLocale: "en", preferences: {} },
    writeWorkspaceTextFile: write, getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn()
  } as unknown as AppController;
  const reconnectDraft: WorkspaceFileReconnectDraft = { current: undefined };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original: WorkspaceFilePreviewView = { path: identity.path, name: identity.path, kind: "text", text: "Original text", revision: "before", truncated: false };
  const render = (preview: WorkspaceFilePreviewView) => act(async () => root.render(
    <WorkspaceFileBody {...identity} controller={controller} preview={preview} canWrite reconnectDraft={reconnectDraft}
      labels={{ overwriteDisk: "Overwrite confirmed disk" }} />
  ));
  try {
    await render(original);
    const before = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(before, "Unsaved edits");
      before.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => root.render(<div role="status">Connecting…</div>));
    expect(host.querySelector("textarea")).toBeNull();
    expect(reconnectDraft.current).toMatchObject({ editorText: "Unsaved edits", baseline: { revision: "before" } });
    await render({ path: identity.path, name: identity.path, kind: "binary", revision: "binary", truncated: false });
    expect(host.querySelector("textarea")?.value).toBe("Unsaved edits");
    expect(workspaceDocumentController.dirtyDocuments()).toContainEqual(identity);
    await act(async () => {
      await expect(workspaceDocumentController.requestLeave({ reason: "switch-file", prompt: async () => "save" })).resolves.toBe(false);
    });
    await render({ ...original, revision: "after", text: "Changed on disk" });
    const after = host.querySelector("textarea")!;
    expect(after).not.toBe(before);
    expect(after.value).toBe("Unsaved edits");
    expect(write).not.toHaveBeenCalled();
    const overwrite = [...host.querySelectorAll("button")].find(button => button.textContent === "Overwrite confirmed disk")!;
    await act(async () => overwrite.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(identity.workspaceId, {
      path: identity.path, text: "Unsaved edits", expectedRevision: "after", operationId: expect.any(String)
    });
    expect(reconnectDraft.current).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("honors the newer disk revision that arrives before a write receipt (continued typing: %s)", async continuedTyping => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const path = "note.txt", workspaceId = "write-workspace", sessionId = "write-session";
  const pending = deferred<Awaited<ReturnType<AppController["writeWorkspaceTextFile"]>>>();
  const write = vi.fn<AppController["writeWorkspaceTextFile"]>(() => pending.promise);
  const controller = { state: { effectiveLocale: "en", preferences: {} }, writeWorkspaceTextFile: write,
    getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn() } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const render = (text: string, revision: string) => act(async () => root.render(<WorkspaceFileBody
    controller={controller} sessionId={sessionId} workspaceId={workspaceId} path={path} canWrite
    preview={{ kind: "text", path, name: path, text, revision, truncated: false }} labels={{ reloadDisk: "Reload latest disk" }} />));
  const type = (value: string) => act(async () => {
    const editor = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, value);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await render("Original", "one");
    await type("Submitted text");
    await act(async () => { host.querySelector("textarea")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await act(async () => document.querySelector<HTMLButtonElement>(".workspace-file-editor-menu button[role=menuitem]")!.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(workspaceId, { path, text: "Submitted text", expectedRevision: "one", operationId: expect.any(String) });
    if (continuedTyping) await type("Still editing");
    await render("Newer external text", "three");
    await act(async () => pending.resolve({ path, name: path, revision: "two" }));
    if (continuedTyping) {
      expect(host.querySelector("textarea")?.value).toBe("Still editing");
      const reload = [...host.querySelectorAll("button")].find(button => button.textContent === "Reload latest disk");
      expect(reload).toBeDefined();
      await act(async () => reload!.click());
    }
    expect(host.querySelector("textarea")?.value).toBe("Newer external text");
    expect(workspaceDocumentController.dirtyDocuments()).not.toContainEqual({ sessionId, workspaceId, path });
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps the next file's reconnect draft after the previous editor's save fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const pending = deferred<Awaited<ReturnType<AppController["writeWorkspaceTextFile"]>>>();
  const write = vi.fn<AppController["writeWorkspaceTextFile"]>(() => pending.promise);
  const controller = { state: { effectiveLocale: "en", preferences: {} }, writeWorkspaceTextFile: write,
    getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn() } as unknown as AppController;
  const draft: WorkspaceFileReconnectDraft = { current: undefined };
  const body = createRef<WorkspaceFileBodyHandle>();
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const edit = async (path: string, value: string) => {
    await act(async () => root.render(<WorkspaceFileBody ref={body} controller={controller} sessionId="task" workspaceId="workspace"
      path={path} canWrite reconnectDraft={draft} preview={{ kind: "text", name: path, path, text: path, revision: "disk", truncated: false }} />));
    await act(async () => {
      const editor = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, value);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    await edit("first.txt", "First edit");
    let saving!: Promise<boolean>;
    await act(async () => { saving = body.current!.save(); });
    expect(write).toHaveBeenCalledExactlyOnceWith("workspace", expect.objectContaining({ path: "first.txt", text: "First edit" }));
    await act(async () => root.render(null));
    await edit("second.txt", "Second edit");
    const second = draft.current;
    expect(second).toMatchObject({ baseline: { path: "second.txt", revision: "disk" }, editorText: "Second edit" });
    await act(async () => {
      pending.reject(new ConnectError("Revision changed", Code.Aborted));
      expect(await saving).toBe(false);
    });
    expect(draft.current).toBe(second);
    expect(host.querySelector("textarea")?.value).toBe("Second edit");
    expect(body.current!.isDirty()).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
  }
});

it.each(["truncated", "binary"] as const)("keeps the same dirty document through a %s refresh and waits for an explicit conflict decision", async replacement => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const identity = { sessionId: "draft-task", workspaceId: "draft-workspace", path: "note.md" };
  const write = vi.fn<AppController["writeWorkspaceTextFile"]>(async () => ({ path: identity.path, name: identity.path, revision: "saved" }));
  const controller = {
    state: { effectiveLocale: "en", preferences: {} },
    writeWorkspaceTextFile: write, getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn()
  } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original: WorkspaceFilePreviewView = {
    path: identity.path, name: identity.path, kind: "text", text: "Original text", revision: "old", truncated: false
  };
  const render = (preview: WorkspaceFilePreviewView) => act(async () => root.render(
    <WorkspaceFileBody {...identity} controller={controller} preview={preview} canWrite labels={{ overwriteDisk: "Overwrite confirmed disk" }} />
  ));
  try {
    await render(original);
    const editor = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "My unsaved draft");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render(replacement === "truncated"
      ? { ...original, text: "Truncated external prefix", revision: "partial", truncated: true }
      : { path: identity.path, name: identity.path, kind: "binary", mediaType: "application/octet-stream", revision: "binary", truncated: false });
    expect(host.querySelector("textarea")).toBe(editor);
    expect(editor.value).toBe("My unsaved draft");
    if (replacement === "truncated") expect(host.querySelector(".workspace-file-body__truncated")).not.toBeNull();
    expect(workspaceDocumentController.dirtyDocuments()).toContainEqual(identity);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(workspaceDocumentController.requestLeave({ reason: "switch-file", prompt: async () => "save" })).resolves.toBe(false);
    });
    expect(write).not.toHaveBeenCalled();

    await render({ ...original, text: "Restored complete external text", revision: "recovered" });
    expect(host.querySelector("textarea")).toBe(editor);
    expect(editor.value).toBe("My unsaved draft");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(write).not.toHaveBeenCalled();
    const overwrite = [...host.querySelectorAll("button")].find((button) => button.textContent === "Overwrite confirmed disk")!;
    await act(async () => overwrite.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(identity.workspaceId, { path: identity.path, text: "My unsaved draft", expectedRevision: "recovered", operationId: expect.any(String) });
    expect(workspaceDocumentController.dirtyDocuments()).not.toContainEqual(identity);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
