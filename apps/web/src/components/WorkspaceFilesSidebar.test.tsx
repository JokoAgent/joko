// @vitest-environment jsdom

import { unicodeCorpus } from "../i18n/test-corpus.js";
import { deferred } from "../deferred.test-support.js";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WorkspaceFilesSidebar,
  clampWorkspaceFilesMenuPosition,
  splitWorkspaceSearchPreview,
  workspaceSearchErrorText,
  type WorkspaceFilesDocumentActions,
  type WorkspaceFilesSidebarHandle,
  type WorkspaceFilesSidebarProps
} from "./WorkspaceFilesSidebar.js";
import { saveWorkspaceExpandedPaths, type WorkspaceFilesEntryView } from "./workspace-tree-state.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  vi.useRealTimers();
});

async function* emptyWorkspaceSearch() {
  yield {
    kind: "end" as const,
    truncated: false,
    totalMatches: 0,
    totalFiles: 0,
    revision: "sha256:empty"
  };
}

describe("WorkspaceFilesSidebar static document-host surface", () => {
  it("renders the compact tree and keeps the alternate search surface mounted", () => {
    const markup = renderToStaticMarkup(<WorkspaceFilesSidebar
      workspaceId="workspace-a"
      activeTargetId="target-a"
      workspaceDisplayName="Joko"
      projectOptions={[
        { targetId: "target-a", workspaceId: "workspace-a", sessionId: "session-a", displayName: "Joko", activeSessionCount: 2 },
        { targetId: "target-b", workspaceId: "workspace-b", sessionId: "session-b", displayName: "Other", activeSessionCount: 1 }
      ]}
      selectedPath="README.md"
      initialDirectories={new Map([["", [
        { path: "src", name: "src", kind: "directory" as const },
        { path: "README.md", name: "README.md", kind: "file" as const }
      ]]])}
      initialFileIndex={{ paths: ["README.md"], truncated: false }}
      loadDirectory={vi.fn(async () => [])}
      searchWorkspace={vi.fn(emptyWorkspaceSearch)}
      onSelectFile={vi.fn()}
      onOpenSearchMatch={vi.fn()}
      onSelectProject={vi.fn()}
      onLeaveDocumentMode={vi.fn()}
    />);

    expect(markup).toContain("role=\"tree\"");
    expect(markup).toContain("role=\"treeitem\"");
    expect(markup).toContain("aria-level=\"1\"");
    expect(markup).toContain("aria-selected=\"true\"");
    expect(markup).toContain("Back to task");
    expect(markup).toContain("Switch project");
    expect(markup).toContain("2 active");
    expect(markup).toContain("aria-current=\"true\"");
    expect(markup).toContain("Filter files");
    expect(markup).toContain("Search in files");
    expect(markup).not.toContain("/server/");
  });

  it("does not render structural write affordances merely because callbacks exist elsewhere", () => {
    const markup = renderToStaticMarkup(<WorkspaceFilesSidebar
      workspaceId="workspace-a"
      workspaceDisplayName="Joko"
      initialDirectories={new Map([["", []]])}
      loadDirectory={vi.fn(async () => [])}
      searchWorkspace={vi.fn(emptyWorkspaceSearch)}
      onSelectFile={vi.fn()}
      onOpenSearchMatch={vi.fn()}
      onLeaveDocumentMode={vi.fn()}
    />);
    expect(markup).not.toContain("New file");
    expect(markup).not.toContain("New folder");
    expect(markup).not.toContain("Rename");
    expect(markup).not.toContain("Delete");
  });

  it("clamps a fixed menu within the owner viewport", () => {
    expect(clampWorkspaceFilesMenuPosition(990, 790, 1000, 800)).toEqual({ x: 768, y: 580 });
    expect(clampWorkspaceFilesMenuPosition(-50, -20, 1000, 800)).toEqual({ x: 8, y: 8 });
  });
});

it.each(["Space", "Alt+P"] as const)("uses %s to preview the focused directory entry and its observed revision", async shortcut => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  const entries = [{ path: "notes.txt", name: "notes.txt", kind: "file" as const, revision: "meta:notes" },
    { path: "draft.txt", name: "draft.txt", kind: "file" as const }, { path: "src", name: "src", kind: "directory" as const, revision: "meta:src" }];
  const preview = vi.fn(), focusChanged = vi.fn(), select = vi.fn();
  await act(async () => root.render(<WorkspaceFilesSidebar workspaceId="workspace-a" workspaceDisplayName="Project"
    selectedPath="draft.txt" initialDirectories={new Map([["", entries]])} loadDirectory={vi.fn(async () => entries)}
    systemPreview={{ shortcut, open: preview, focusChanged }} searchWorkspace={vi.fn(emptyWorkspaceSearch)}
    onSelectFile={select} onOpenSearchMatch={vi.fn()} onLeaveDocumentMode={vi.fn()} />));
  const notes = container.querySelector<HTMLButtonElement>('[data-relative-path="notes.txt"]')!;
  const draft = container.querySelector<HTMLButtonElement>('[data-relative-path="draft.txt"]')!;
  const directory = container.querySelector<HTMLButtonElement>('[data-relative-path="src"]')!;
  expect(notes.getAttribute("aria-keyshortcuts")).toBe(shortcut);
  expect(draft.getAttribute("aria-keyshortcuts")).toBeNull();
  expect(directory.getAttribute("aria-keyshortcuts")).toBeNull();
  const key: KeyboardEventInit = shortcut === "Space" ? { key: " ", code: "Space" } : { key: "p", code: "KeyP", altKey: true };
  await act(async () => {
    notes.focus();
    notes.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true, ctrlKey: true }));
    notes.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true, repeat: true }));
    notes.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true }));
    draft.focus();
  });
  expect(preview).toHaveBeenCalledExactlyOnceWith("notes.txt", "meta:notes");
  expect(focusChanged.mock.calls).toEqual([["notes.txt"], ["draft.txt"]]);
  expect(select).not.toHaveBeenCalled();
});

describe("WorkspaceFilesSidebar search clearing", () => {
  const type = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("clears the content search in place, aborts its stream and preserves focus and match case", async () => {
    vi.useFakeTimers();
    const late = deferred<void>();
    const search = vi.fn<WorkspaceFilesSidebarProps["searchWorkspace"]>(emptyWorkspaceSearch)
      .mockImplementationOnce(async function* () {
        await late.promise;
        yield { kind: "error" as const, code: "SEARCH_FAILED", message: "Retired search failed" };
      });
    const host = mountDirectoryHost(search);
    await host.render("workspace-a");
    await act(async () => host.requests[0]!.resolve([]));
    const button = (label: string) => host.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    await act(async () => button("Search files")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    const input = host.container.querySelector<HTMLInputElement>('input[aria-label="Search in files"]')!;
    expect(button("Clear search")).toBeNull();
    await act(async () => button("Match case")!.click());
    await type(input, "Needle");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    const [request, signal] = search.mock.calls[0]!;
    expect(request).toEqual({ workspaceId: "workspace-a", query: "Needle", caseSensitive: true });
    expect(signal.aborted).toBe(false);

    const clear = button("Clear search")!;
    await act(async () => { clear.focus(); clear.click(); });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(button("Clear search")).toBeNull();
    expect(button("Exit search")).not.toBeNull();
    expect(button("Match case")!.getAttribute("aria-pressed")).toBe("true");
    expect(signal.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(search).toHaveBeenCalledOnce();

    await type(input, "Needle");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(search.mock.calls[1]![0]).toEqual(request);
    await act(async () => late.resolve());
    expect(host.container.textContent).toContain("No matching text.");
    expect(host.container.textContent).not.toContain("Retired search failed");
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(button("Search files")).not.toBeNull();
    expect(input.value).toBe("Needle");
  });

  it("returns focus to the filename filter and restores the tree without starting content search", async () => {
    const search = vi.fn(emptyWorkspaceSearch);
    const host = mountDirectoryHost(search);
    await host.render("workspace-a");
    await act(async () => host.requests[0]!.resolve([{ path: "note.txt", name: "note.txt", kind: "file" }]));
    const input = host.container.querySelector<HTMLInputElement>('input[aria-label="Filter files"]')!;
    await type(input, "absent");
    expect(host.container.querySelector('[role="tree"]')).toBeNull();
    const clear = host.container.querySelector<HTMLButtonElement>('button[aria-label="Clear file filter"]')!;
    await act(async () => { clear.focus(); clear.click(); });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(host.container.querySelector('[role="tree"]')?.textContent).toContain("note.txt");
    expect(search).not.toHaveBeenCalled();
  });

  it.each(["sibling inserted", "anchor removed", "owner rebound", "view changed", "result selected"])(
    "keeps the filename filter viewport anchored only on a same-tree return: %s", async change => {
      const host = mountDirectoryHost();
      const file = (path: string) => ({ path, name: path, kind: "file" as const });
      const entries = Array.from({ length: 10 }, (_, index) => file(`f${index}.txt`));
      await host.render("workspace-a");
      await act(async () => host.requests[0]!.resolve(entries));
      const tree = () => host.container.querySelector<HTMLDivElement>('[role="tree"]')!;
      const input = host.container.querySelector<HTMLInputElement>('input[aria-label="Filter files"]')!;
      const geometry = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const viewport = this.closest<HTMLElement>('[role="tree"]');
        if (viewport === null) return new DOMRect();
        if (this === viewport) return new DOMRect(10, 100, 200, 60);
        const index = Array.from(viewport.querySelectorAll("[data-workspace-tree-row]")).indexOf(this);
        return new DOMRect(10, 108 + index * 29 - viewport.scrollTop, 200, 28);
      });
      try {
        tree().scrollTop = 8 + 2 * 29 + 6; // f2.txt is clipped by six pixels.
        await type(input, "f");
        await type(input, "f7");
        expect(tree()).toBeNull();
        if (change === "result selected") {
          const frames: FrameRequestCallback[] = [];
          vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
          vi.stubGlobal("matchMedia", () => ({ matches: true }));
          await act(async () => host.container.querySelector<HTMLButtonElement>('[role="option"]')!.click());
          expect(tree().scrollTop).toBe(0);
          const reveal = vi.fn();
          tree().querySelector<HTMLElement>('[data-relative-path="f7.txt"]')!.scrollIntoView = reveal;
          await act(async () => { frames.shift()!(0); frames.shift()!(0); });
          expect(reveal).toHaveBeenCalledOnce();
          expect(host.requests).toHaveLength(1);
          return;
        }
        if (change === "owner rebound") {
          const read = vi.fn(async () => entries);
          await host.render("workspace-a", undefined, { loadDirectory: read });
          expect(read).toHaveBeenCalledOnce();
        } else {
          if (change === "view changed") {
            await host.render("workspace-a", undefined, { ignoredDirectories: { shown: true, onToggle: vi.fn() } });
          } else {
            await act(async () => host.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh files"]')!.click());
          }
          const updated = change === "sibling inserted" ? [file("a.txt"), ...entries]
            : change === "anchor removed" ? entries.filter(entry => entry.path !== "f2.txt") : entries;
          await act(async () => host.requests[1]!.resolve(updated));
        }
        await type(input, "");
        expect(tree().scrollTop).toBe(change === "sibling inserted" ? 8 + 3 * 29 + 6 : 0);
        expect(host.requests).toHaveLength(change === "owner rebound" ? 1 : 2);
      } finally {
        geometry.mockRestore();
        vi.unstubAllGlobals();
      }
    }
  );
});

describe("WorkspaceFilesSidebar directory refresh lifecycle", () => {
  const paths = Array.from({ length: 12 }, (_, index) => `pkg${index}`);
  const folders = paths.map(path => ({ path, name: path, kind: "directory" as const }));

  it("restores at most eight directories at once, releasing a slot on success or failure", async () => {
    saveWorkspaceExpandedPaths("workspace-a", new Set(paths), localStorage);
    const host = mountDirectoryHost();
    await host.render("workspace-a");
    const requested = () => host.requests.map(request => request.parentPath);
    expect(requested()).toEqual(["", ...paths.slice(0, 7)]);

    await act(async () => host.requests[0]!.resolve(folders));
    expect(requested()).toEqual(["", ...paths.slice(0, 8)]);
    expect(host.container.querySelector('[data-relative-path="pkg11"] .is-spinning')).not.toBeNull();
    await act(async () => host.requests[1]!.reject(new Error("Unavailable")));
    expect(requested()).toEqual(["", ...paths.slice(0, 9)]);
    expect(host.container.textContent).toContain("Files could not be loaded.");
    for (let index = 2; index < host.requests.length; index += 1) {
      await act(async () => host.requests[index]!.resolve([]));
      expect(host.requests.length - index - 1).toBeLessThanOrEqual(8);
    }
    expect(requested()).toEqual(["", ...paths]);
    expect(host.container.querySelectorAll(".workspace-files-tree__empty-folder")).toHaveLength(11);
    expect(host.container.querySelector(".workspace-files-tree__row .is-spinning")).toBeNull();
  });

  it("lets a selection and a reopened folder bypass restore without repeating them or reading a folded folder", async () => {
    saveWorkspaceExpandedPaths("workspace-a", new Set(paths), localStorage);
    const host = mountDirectoryHost();
    await host.render("workspace-a", "pkg11/note.txt");
    expect(host.requests.map(request => request.parentPath)).toEqual(["", ...paths.slice(0, 7), "pkg11"]);
    await act(async () => host.requests[0]!.resolve(folders));
    const folder = (path: string) => host.container.querySelector<HTMLButtonElement>(`[data-relative-path="${path}"]`)!;
    await act(async () => { folder("pkg8").click(); folder("pkg10").click(); });
    await act(async () => folder("pkg10").click());
    expect(host.requests.at(-1)?.parentPath).toBe("pkg10");

    await act(async () => { for (const request of host.requests.slice(1, 8)) request.resolve([]); });
    expect(host.requests.map(request => request.parentPath)).toEqual(["", ...paths.slice(0, 7), "pkg11", "pkg7", "pkg10", "pkg9"]);
    expect(folder("pkg8").getAttribute("aria-expanded")).toBe("false");
    expect(folder("pkg8").querySelector(".is-spinning")).toBeNull();
    await host.render("workspace-b");
    await act(async () => { for (const request of host.requests.slice(8, 12)) request.resolve([]); });
    expect(host.requests).toHaveLength(13);
  });

  it.each(["workspace switch", "collapse all"])("retires queued restores on %s", async action => {
    saveWorkspaceExpandedPaths("workspace-a", new Set(paths), localStorage);
    const host = mountDirectoryHost();
    await host.render("workspace-a");
    const started = host.requests.slice();
    expect(started).toHaveLength(8);
    if (action === "workspace switch") await host.render("workspace-b");
    else await act(async () => host.container.querySelector<HTMLButtonElement>('button[aria-label="Collapse all folders"]')!.click());
    await act(async () => {
      for (const request of started) request.resolve(request.parentPath === "" ? folders : []);
    });
    expect(host.requests.filter(request => request.workspaceId === "workspace-a")).toHaveLength(8);
    if (action === "workspace switch") {
      expect(host.requests.at(-1)).toMatchObject({ workspaceId: "workspace-b", parentPath: "" });
      expect(host.container.textContent).not.toContain("pkg0");
    } else {
      expect(host.container.querySelectorAll('[aria-expanded="false"][role="treeitem"]')).toHaveLength(paths.length);
    }
  });

  it("coalesces watcher bursts and keeps one successor read without starving the active request", async () => {
    vi.useFakeTimers();
    const host = mountDirectoryHost();
    await host.render("workspace-a");
    expect(host.requests).toHaveLength(1);

    await host.invalidateBurst();
    expect(host.requests).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    await host.invalidateBurst();
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(host.requests).toHaveLength(1);

    await act(async () => host.requests[0]!.resolve([{ path: "stale.txt", name: "stale.txt", kind: "file" }]));
    expect(host.requests).toHaveLength(2);
    expect(host.container.textContent).not.toContain("stale.txt");

    await host.invalidateBurst();
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(host.requests).toHaveLength(2);
    await act(async () => host.requests[1]!.resolve([]));
    expect(host.requests).toHaveLength(3);
    await act(async () => host.requests[2]!.resolve([{ path: "latest.txt", name: "latest.txt", kind: "file" }]));
    expect(host.container.textContent).toContain("latest.txt");
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(host.requests).toHaveLength(3);
  });

  it("discards a queued old-workspace refresh when the workspace changes", async () => {
    vi.useFakeTimers();
    const host = mountDirectoryHost();
    await host.render("workspace-a");
    await host.invalidateBurst();
    await act(async () => vi.advanceTimersByTimeAsync(50));
    await host.render("workspace-b");
    expect(host.requests.map((request) => request.workspaceId)).toEqual(["workspace-a", "workspace-b"]);
    await act(async () => host.requests[0]!.resolve([{ path: "old.txt", name: "old.txt", kind: "file" }]));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(host.requests).toHaveLength(2);
    await act(async () => host.requests[1]!.resolve([{ path: "current.txt", name: "current.txt", kind: "file" }]));
    expect(host.container.textContent).toContain("current.txt");
    expect(host.container.textContent).not.toContain("old.txt");
  });
});

describe("WorkspaceFilesSidebar file operation ownership", () => {
  it.each(["New file", "New folder"])("hides only the pending folder's empty state until %s is canceled", async label => {
    const createFile = vi.fn(async () => undefined), createDirectory = vi.fn(async () => undefined);
    const host = await mountOperationHost({
      capabilities: { createFile: true, createDirectory: true }, createFile, createDirectory
    }, [
      { path: "drafts", name: "drafts", kind: "directory" },
      { path: "other", name: "other", kind: "directory" }
    ]);
    const folder = host.container.querySelector<HTMLButtonElement>('[data-relative-path="drafts"]')!;
    const sibling = host.container.querySelector<HTMLButtonElement>('[data-relative-path="other"]')!;
    await act(async () => { folder.click(); sibling.click(); });
    const empty = "This folder is empty.";
    expect(folder.parentElement!.textContent).toContain(empty);
    expect(sibling.parentElement!.textContent).toContain(empty);

    await host.start(label, folder);
    await host.type("cancelled");
    expect(host.input().getAttribute("aria-label")).toBe(label);
    expect(folder.parentElement!.contains(host.input())).toBe(true);
    expect(folder.parentElement!.textContent).not.toContain(empty);
    expect(sibling.parentElement!.textContent).toContain(empty);

    await host.key("Escape");
    expect(host.container.querySelector("[data-workspace-tree-inline] input")).toBeNull();
    expect(folder.parentElement!.textContent).toContain(empty);
    expect(sibling.parentElement!.textContent).toContain(empty);
    expect(createFile).not.toHaveBeenCalled();
    expect(createDirectory).not.toHaveBeenCalled();
  });

  it("keeps a new folder draft independent of an earlier pending file creation", async () => {
    let finishFile!: () => void;
    const createFile = vi.fn(() => new Promise<void>((resolve) => { finishFile = resolve; }));
    const createDirectory = vi.fn()
      .mockRejectedValueOnce(new Error("Directory creation failed."))
      .mockResolvedValueOnce(undefined);
    const host = await mountOperationHost({
      capabilities: { createFile: true, createDirectory: true },
      createFile,
      createDirectory
    });

    await host.start("New file");
    await host.type("first.txt");
    await host.key("Enter");
    expect(createFile).toHaveBeenCalledExactlyOnceWith({ workspaceId: "workspace-a", parentPath: "", path: "first.txt" });
    expect(host.input().disabled).toBe(true);

    await host.start("New folder");
    expect(host.input().value).toBe("");
    expect(host.input().disabled).toBe(false);
    await host.type("next-folder");
    await act(async () => finishFile());
    expect(host.input().value).toBe("next-folder");
    expect(host.input().disabled).toBe(false);

    await host.key("Enter");
    expect(createDirectory).toHaveBeenCalledTimes(1);
    expect(host.input().value).toBe("next-folder");
    expect(host.input().disabled).toBe(false);
    expect(host.container.textContent).toContain("The workspace action failed.");
    await host.key("Enter");
    expect(createDirectory).toHaveBeenCalledTimes(2);
    expect(host.container.querySelector("[data-workspace-tree-inline] input")).toBeNull();
  });

  it("resets a reopened action and ignores the superseded request's failure", async () => {
    let failFile!: (error: Error) => void;
    const createFile = vi.fn(() => new Promise<void>((_resolve, reject) => { failFile = reject; }));
    const host = await mountOperationHost({ capabilities: { createFile: true }, createFile });

    await host.start("New file");
    await host.type("earlier.txt");
    await host.key("Enter");
    await host.start("New file");
    expect(host.input().value).toBe("");
    expect(host.input().disabled).toBe(false);
    await host.type("retained.txt");
    await act(async () => failFile(new Error("Earlier creation failed.")));
    expect(host.input().value).toBe("retained.txt");
    expect(host.container.textContent).not.toContain("The workspace action failed.");
    await host.key("Escape");
    expect(host.container.querySelector("[data-workspace-tree-inline] input")).toBeNull();
    expect(createFile).toHaveBeenCalledTimes(1);
  });
});

async function mountOperationHost(documentActions: WorkspaceFilesDocumentActions, rootEntries: readonly WorkspaceFilesEntryView[] = []) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  const initialDirectories = new Map([["", rootEntries]]);
  await act(async () => root.render(<WorkspaceFilesSidebar
    workspaceId="workspace-a"
    workspaceDisplayName="Joko"
    documentActions={documentActions}
    initialDirectories={initialDirectories}
    loadDirectory={async ({ parentPath }) => parentPath === "" ? rootEntries : []}
    searchWorkspace={emptyWorkspaceSearch}
    onSelectFile={() => undefined}
    onOpenSearchMatch={() => undefined}
    onLeaveDocumentMode={() => undefined}
  />));
  const input = (): HTMLInputElement => {
    const element = container.querySelector<HTMLInputElement>("[data-workspace-tree-inline] input");
    if (element === null) throw new Error("The file operation input is missing.");
    return element;
  };
  return {
    container,
    input,
    start: async (label: string, target = container.querySelector("[role='tree']")!) => {
      await act(async () => target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })));
      const action = [...document.querySelectorAll<HTMLButtonElement>(".workspace-files-context-menu button")].find((button) => button.textContent === label);
      if (action === undefined) throw new Error(`The ${label} action is missing.`);
      await act(async () => action.click());
    },
    type: async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
        input().dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    key: async (key: string) => {
      await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    }
  };
}

function mountDirectoryHost(searchWorkspace: WorkspaceFilesSidebarProps["searchWorkspace"] = emptyWorkspaceSearch) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const ref = createRef<WorkspaceFilesSidebarHandle>();
  const requests: Array<{
    readonly workspaceId: string;
    readonly parentPath: string;
    readonly resolve: (entries: readonly WorkspaceFilesEntryView[]) => void;
    readonly reject: (error: Error) => void;
  }> = [];
  const loadDirectory: WorkspaceFilesSidebarProps["loadDirectory"] = ({ workspaceId, parentPath }) => new Promise((resolve, reject) => {
    requests.push({ workspaceId, parentPath, resolve, reject });
  });
  return {
    container,
    requests,
    render: async (workspaceId: string, selectedPath?: string, overrides: Partial<Pick<WorkspaceFilesSidebarProps, "loadDirectory" | "ignoredDirectories" | "pathStyle" | "onSelectFile" | "initialFileIndex">> = {}) => {
      await act(async () => root.render(<WorkspaceFilesSidebar
        ref={ref}
        workspaceId={workspaceId}
        {...(selectedPath === undefined ? {} : { selectedPath })}
        workspaceDisplayName={workspaceId}
        loadDirectory={loadDirectory}
        searchWorkspace={searchWorkspace}
        onSelectFile={() => undefined}
        onOpenSearchMatch={() => undefined}
        onLeaveDocumentMode={() => undefined}
        {...overrides}
      />));
    },
    invalidateBurst: async () => {
      await act(async () => {
        for (let index = 0; index < 25; index += 1) {
          await ref.current!.invalidateChange({ kind: "created", path: `file-${index}.txt` });
        }
      });
    }
  };
}

describe("splitWorkspaceSearchPreview", () => {
  it("trims rg indentation and highlights every authoritative byte range", () => {
    expect(splitWorkspaceSearchPreview("   Foo foo FOO", [
      { startByte: 3, endByte: 6 },
      { startByte: 7, endByte: 10 },
      { startByte: 11, endByte: 14 }
    ]).map(({ text, match }) => [text, match])).toEqual([
      ["Foo", true],
      [" ", false],
      ["foo", true],
      [" ", false],
      ["FOO", true]
    ]);
  });

  it("does not invent visually plausible matches absent from rg", () => {
    expect(splitWorkspaceSearchPreview("Foo foo", [{ startByte: 4, endByte: 7 }]).filter((segment) => segment.match).map((segment) => segment.text)).toEqual(["foo"]);
    expect(splitWorkspaceSearchPreview("a+b then a+b", [{ startByte: 0, endByte: 3 }]).filter((segment) => segment.match).map((segment) => segment.text)).toEqual(["a+b"]);
  });

  it("maps UTF-8 offsets safely across CJK and astral Unicode without fake highlights", () => {
    expect(splitWorkspaceSearchPreview(unicodeCorpus.utf8SearchPreview, [{ startByte: 12, endByte: 16 }]).map(({ text, match }) => [text, match])).toEqual([
      [unicodeCorpus.utf8SearchPrefix, false],
      ["🐾", true]
    ]);
    expect(splitWorkspaceSearchPreview(unicodeCorpus.utf8SearchPrefix, [{ startByte: 4, endByte: 7 }]).every((segment) => !segment.match)).toBe(true);
  });

  it("shows a terminal provider reason and only falls back for an empty message", () => {
    expect(workspaceSearchErrorText(" ripgrep is unavailable. ", "Workspace search failed.")).toBe("ripgrep is unavailable.");
    expect(workspaceSearchErrorText("", "Workspace search failed.")).toBe("Workspace search failed.");
  });

  it("expands, filters, and selects POSIX literal-backslash paths without throwing while keeping win32 strict", async () => {
    const selected: string[] = [];
    const posixHost = mountDirectoryHost();
    await posixHost.render("workspace-posix", undefined, {
      pathStyle: "posix",
      initialFileIndex: { paths: ["\\qa-backslash/note.txt", "qa-backslash/note.txt"], truncated: false },
      onSelectFile: ({ path }) => { selected.push(path); }
    });
    expect(posixHost.requests).toHaveLength(1);
    expect(posixHost.requests[0]?.parentPath).toBe("");
    await act(async () => {
      posixHost.requests[0]!.resolve([
        { path: "\\qa-backslash", name: "\\qa-backslash", kind: "directory" },
        { path: "qa-backslash", name: "qa-backslash", kind: "directory" }
      ]);
    });
    const literalDir = Array.from(posixHost.container.querySelectorAll<HTMLButtonElement>("[data-workspace-tree-row]"))
      .find((el) => el.dataset.relativePath === "\\qa-backslash") ?? null;
    expect(literalDir).not.toBeNull();
    await act(async () => { literalDir!.click(); });
    expect(posixHost.requests).toHaveLength(2);
    expect(posixHost.requests[1]?.parentPath).toBe("\\qa-backslash");
    await act(async () => {
      posixHost.requests[1]!.resolve([
        { path: "\\qa-backslash/note.txt", name: "note.txt", kind: "file" }
      ]);
    });
    const literalFile = Array.from(posixHost.container.querySelectorAll<HTMLButtonElement>("[data-workspace-tree-row]"))
      .find((el) => el.dataset.relativePath === "\\qa-backslash/note.txt") ?? null;
    expect(literalFile).not.toBeNull();
    await act(async () => { literalFile!.click(); });
    expect(selected).toEqual(["\\qa-backslash/note.txt"]);

    const winHost = mountDirectoryHost();
    await winHost.render("workspace-win", undefined, { pathStyle: "win32" });
    await act(async () => {
      winHost.requests[0]!.resolve([
        { path: "\\qa-backslash", name: "\\qa-backslash", kind: "directory" }
      ]);
    });
    expect(winHost.container.querySelector(".workspace-files-load-error")).not.toBeNull();
  });
});
