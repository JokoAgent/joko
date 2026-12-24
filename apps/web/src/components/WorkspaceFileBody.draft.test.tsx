// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { Code, ConnectError } from "@connectrpc/connect";
import { SPREADSHEET_PREVIEW_MAX_FILE_BYTES } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { currentAppShortcutPlatform } from "../app-shortcuts.js";
import { deferred } from "../deferred.test-support.js";
import type { SpreadsheetSheetPreviewView, WorkspaceFilePreviewView } from "../model.js";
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

it("tracks the Markdown editor through recovery, typing, disk conflicts and dropping a pending edit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const path = "notes.md";
  const contents = (name: string) => "# Notes\n\n## " + name;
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
      canWrite={canWrite} reconnectDraft={draft} labels={{ reloadDisk: "Reload disk" }} />
  ));
  const headings = () => [...host.querySelectorAll(".workspace-markdown-outline__list button")].map(node => node.textContent);
  const type = (value: string) => act(async () => {
    const editor = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, value);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await render(false);
    await act(async () => host.querySelector<HTMLButtonElement>(".workspace-markdown-outline__toggle")!.click());
    expect(headings()).toEqual(["Notes", "Disk"]);
    await render(true);
    expect(headings()).toEqual(["Notes", "Recovered"]);
    await type(contents("Intermediate"));
    await type(contents("Latest"));
    await act(async () => { vi.advanceTimersByTime(149); });
    expect(headings()).toEqual(["Notes", "Recovered"]);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(headings()).toEqual(["Notes", "Latest"]);
    await render(true, "External", "changed");
    expect(headings()).toEqual(["Notes", "Latest"]);
    await type(contents("Abandoned"));
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Reload disk")!.click());
    expect(headings()).toEqual(["Notes", "External"]);
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(headings()).toEqual(["Notes", "External"]);
    await type("# Just one");
    await act(async () => { vi.advanceTimersByTime(150); });
    expect(host.querySelector(".workspace-markdown-outline")).toBeNull();
    expect(write).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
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

it.each([
  ["at the limit", SPREADSHEET_PREVIEW_MAX_FILE_BYTES, 1],
  ["over the limit", SPREADSHEET_PREVIEW_MAX_FILE_BYTES + 1, 0],
  ["with unknown byte size", undefined, 1]
] as const)("uses the first Files XLSX metadata %s before starting a sheet read", async (_label, byteSize, expectedReads) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const path = "balances.xlsx";
  const read = vi.fn<AppController["readWorkspaceSpreadsheetPreview"]>(async () => ({
    path, name: path, sheetNames: ["Report"], sheetIndex: 0, sheetName: "Report",
    rows: [["Total"], ["42"]], totalRows: 2, totalColumns: 1, truncatedRows: false, truncatedColumns: false
  }));
  const download = vi.fn();
  const controller = { state: { effectiveLocale: "en", preferences: {} }, readWorkspaceSpreadsheetPreview: read,
    downloadArtifact: download, getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn() } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const render = (preview?: WorkspaceFilePreviewView) => act(async () => root.render(
    <WorkspaceFileBody controller={controller} workspaceId="workspace" sessionId="task" path={path}
      preview={preview} loading={preview === undefined} canWrite={false} />
  ));
  try {
    await render();
    expect(read).not.toHaveBeenCalled();
    await render({ path, name: path, kind: "binary", revision: "first", blobId: "original", truncated: false,
      ...(byteSize === undefined ? {} : { byteSize }) });
    expect(read).toHaveBeenCalledTimes(expectedReads);
    if (expectedReads === 0) {
      expect(host.querySelector(".spreadsheet-preview__fallback")?.textContent).toContain("30 MB");
      expect(host.querySelector("table")).toBeNull();
    } else {
      expect(read).toHaveBeenCalledWith("workspace", path, { sheetIndex: 0 }, expect.any(AbortSignal));
      expect(host.querySelector("tbody")?.textContent).toContain("42");
    }
    await act(async () => host.querySelector<HTMLButtonElement>(".workspace-file-body__download")!.click());
    expect(download).toHaveBeenCalledExactlyOnceWith("original", path, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("retires hidden and oversized XLSX reads and leaves a failed revision on its fallback without polling", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const path = "report.xlsx";
  const sheet = (index: number, content: string): SpreadsheetSheetPreviewView => ({
    path, name: path, sheetNames: ["First", "Second"], sheetIndex: index, sheetName: index === 0 ? "First" : "Second",
    rows: [["Name"], [content]], totalRows: 2, totalColumns: 1, truncatedRows: false, truncatedColumns: false
  });
  const hidden = deferred<SpreadsheetSheetPreviewView>();
  const replaced = deferred<SpreadsheetSheetPreviewView>();
  const read = vi.fn<AppController["readWorkspaceSpreadsheetPreview"]>()
    .mockResolvedValueOnce(sheet(0, "Original"))
    .mockReturnValueOnce(hidden.promise)
    .mockReturnValueOnce(replaced.promise)
    .mockRejectedValueOnce(new Error("Invalid workbook"))
    .mockResolvedValue(sheet(0, "Repaired"));
  const controller = { state: { effectiveLocale: "en", preferences: {} }, readWorkspaceSpreadsheetPreview: read,
    getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn() } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const render = (revision: string, visible = true, byteSize = 1024) => act(async () => root.render(
    <WorkspaceFileBody controller={controller} workspaceId="workspace" sessionId="task" path={path} visible={visible}
      preview={{ path, name: path, kind: "binary", revision, byteSize, truncated: false }}
      canWrite={false} labels={{ unavailable: "Workbook unavailable" }} />
  ));
  try {
    await render("original");
    expect(host.querySelector("tbody")?.textContent).toContain("Original");
    await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!.click());
    expect(read).toHaveBeenLastCalledWith("workspace", path, { sheetIndex: 1 }, expect.any(AbortSignal));
    await render("original", false);
    expect(read.mock.calls[1]![3]?.aborted).toBe(true);
    await act(async () => hidden.resolve(sheet(1, "Retired")));
    expect(host.textContent).not.toContain("Retired");
    expect(read).toHaveBeenCalledTimes(2);
    await render("original");
    expect(read.mock.calls.map(call => call[2]?.sheetIndex)).toEqual([0, 1, 1]);
    await render("large", true, SPREADSHEET_PREVIEW_MAX_FILE_BYTES + 1);
    expect(read.mock.calls[2]![3]?.aborted).toBe(true);
    await act(async () => replaced.resolve(sheet(1, "Obsolete")));
    expect(host.textContent).toContain("30 MB");
    expect(host.querySelector("table")).toBeNull();
    expect(read).toHaveBeenCalledTimes(3);

    await render("invalid");
    await render("invalid");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Workbook unavailable");
    expect(read).toHaveBeenCalledTimes(4);
    await render("repaired");
    expect(read.mock.calls.map(call => call[2]?.sheetIndex)).toEqual([0, 1, 1, 0, 0]);
    expect(host.querySelector("tbody")?.textContent).toContain("Repaired");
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

it("routes Save only to the focused visible file and leaves it alone behind a lightbox", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const write = vi.fn<AppController["writeWorkspaceTextFile"]>(async (_, { path }) => ({ path, name: path, revision: "saved" }));
  const controller = { state: { effectiveLocale: "en", preferences: {} }, writeWorkspaceTextFile: write,
    getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn() } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const mac = currentAppShortcutPlatform() === "darwin";
  const save = async (target: HTMLElement) => {
    const event = new KeyboardEvent("keydown", { key: "s", code: "KeyS", metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  try {
    await act(async () => root.render(<>{["hidden.txt", "other.txt", "active.txt"].map((path, index) =>
      <WorkspaceFileBody key={path} controller={controller} sessionId="task" workspaceId="workspace"
        path={path} canWrite visible={index !== 0} preview={{ kind: "text", name: path, path, text: path, revision: "disk", truncated: false }} />
    )}</>));
    const editors = [...host.querySelectorAll("textarea")];
    expect(editors).toHaveLength(3);
    await act(async () => {
      for (const editor of editors) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "edit " + editor.value);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }
      editors[2]!.focus();
    });
    const lightbox = host.appendChild(document.createElement("div"));
    lightbox.className = "workspace-image-lightbox";
    expect(await save(editors[2]!)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    lightbox.remove();
    expect(await save(editors[2]!)).toBe(true);
    expect(write).toHaveBeenCalledExactlyOnceWith("workspace", expect.objectContaining({ path: "active.txt", text: "edit active.txt" }));
    editors[2]!.blur();
    expect(await save(document.body)).toBe(true);
    expect(write.mock.calls.map(([, request]) => request.path)).toEqual(["active.txt", "other.txt"]);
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
