// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { WorkspaceDiffView, WorkspaceFileDiffView } from "../model.js";
import { WorkspaceDiffPreview } from "./Inspector.js";
import { reviewFileKey } from "./review-diff.js";

const roots: Root[] = [];

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe("Workspace Review file list", () => {
  it.each(["unified", "split"] as const)("selects only changed rows, preserving both sides across %s view changes", async viewMode => {
    const item: WorkspaceFileDiffView = { ...file("a.txt"), hunks: [
      { oldStart: 1, oldCount: 2, newStart: 1, newCount: 3, heading: "", lines: [
        { kind: "context", oldLine: 1, newLine: 1, text: "same" },
        { kind: "removed", oldLine: 2, newLine: 0, text: "old" },
        { kind: "added", oldLine: 0, newLine: 2, text: "new" },
        { kind: "added", oldLine: 0, newLine: 3, text: "more" }
      ] },
      { oldStart: 9, oldCount: 0, newStart: 11, newCount: 1, heading: "", lines: [
        { kind: "added", oldLine: 0, newLine: 11, text: "extra" }
      ] }
    ] };
    const onDiffAction = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const render = (mode: "unified" | "split", revision = "snapshot") => act(async () => root.render(<WorkspaceDiffPreview
      diff={{ source: "unstaged", repositoryRevision: revision, truncated: false, files: [item] }}
      fallback={[]} t={key => key} canStage canSelectLines onDiffAction={onDiffAction} viewMode={mode}
      expandedFileKeys={new Set([reviewFileKey(item)])} onFileExpandedChange={() => {}} />));
    await render(viewMode);
    const numbers = () => container.querySelectorAll<HTMLButtonElement>(".review-line-number");
    expect([...numbers()].map(el => el.textContent)).toEqual(["2", "2", "3", "11"]);
    await act(async () => numbers()[0]!.click());
    await act(async () => numbers()[1]!.click());
    await act(async () => { numbers()[3]!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })); });
    await render(viewMode === "split" ? "unified" : "split");
    expect([...numbers()].every(el => el.getAttribute("aria-pressed") === "true")).toBe(true);
    await act(async () => numbers()[2]!.click());
    await act(async () => [...container.querySelectorAll("button")].find(el => el.textContent === "workspace.reviewStageLines")!.click());
    expect(onDiffAction).toHaveBeenCalledExactlyOnceWith(item, "lines", undefined, "stage", { removedLines: [2], addedLines: [2, 11] });
    await render(viewMode, "next-revision");
    expect(container.querySelector(".review-line-actions")).toBeNull();
  });

  it("shows a Git type change once with its whole-file action and no partial action", async () => {
    const item: WorkspaceFileDiffView = {
      ...file("docs/guide"), source: "staged", oldMode: "100644", newMode: "120000",
      hunks: [
        { oldStart: 1, oldCount: 1, newStart: 0, newCount: 0, heading: "", lines: [{ kind: "removed", oldLine: 1, newLine: 0, text: "regular content" }] },
        { oldStart: 0, oldCount: 0, newStart: 1, newCount: 1, heading: "", lines: [{ kind: "added", oldLine: 0, newLine: 1, text: "target" }] }
      ]
    };
    const onDiffAction = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<WorkspaceDiffPreview
      diff={{ source: "staged", repositoryRevision: "snapshot", truncated: false, files: [item] }}
      fallback={[]} t={key => key} canUnstage canSelectLines onDiffAction={onDiffAction}
      expandedFileKeys={new Set([reviewFileKey(item)])} onFileExpandedChange={() => {}} />));
    expect(container.querySelector(".review-diff-stats")?.textContent).toBe("+1−1");
    expect(container.textContent).toContain("100644 → 120000");
    expect(container.textContent).toContain("workspace.reviewWholeFileOnly");
    expect(container.querySelectorAll(".review-hunk-actions button")).toHaveLength(0);
    expect(container.querySelectorAll(".review-line-number")).toHaveLength(0);
    await act(async () => container.querySelector<HTMLButtonElement>(".review-file-preview-actions button")!.click());
    expect(onDiffAction).toHaveBeenCalledExactlyOnceWith(item, "file", undefined, "unstage");
  });

  it("keeps every changed file mounted when file-tree preference is enabled", async () => {
    const files = [file("src/one.ts"), file("src/two.ts")];
    const { container } = await renderPreview(files, true);
    expect(container.querySelectorAll("[data-review-file-key]")).toHaveLength(2);
    expect([...container.querySelectorAll(".workspace-review-file strong")].map((node) => node.textContent))
      .toEqual(["src/one.ts", "src/two.ts"]);
  });

  it("reports a controlled per-file collapse from its summary", async () => {
    const item = file("src/one.ts");
    const onFileExpandedChange = vi.fn();
    const { container } = await renderPreview([item], false, onFileExpandedChange);
    await act(async () => container.querySelector<HTMLElement>("summary")!.click());
    expect(onFileExpandedChange).toHaveBeenCalledWith(reviewFileKey(item), false);
  });

  it("switches large file sets to the virtualized list path", async () => {
    const files = Array.from({ length: 101 }, (_, index) => file(`src/file-${index}.ts`));
    const { container } = await renderPreview(files, false);
    expect(container.querySelector('[data-virtualized-file-list="true"]')).not.toBeNull();
  });

  it("releases both image acquisitions each time the virtualized Review row leaves the view", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("workspace-diff-preview") ? 180 : 45;
    });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container); roots.push(root);
    const image = { ...file("photo.png"), binary: true };
    const files = [image, ...Array.from({ length: 100 }, (_, index) => file(`src/file-${index}.ts`))];
    const acquire = vi.fn((id: string) => ({ url: Promise.resolve(`blob:${id}`), release: vi.fn() }));
    const preview = {
      key: `revision-1:${reviewFileKey(image)}`, requestId: 1, loading: false,
      value: { repositoryRevision: "revision-1", maximumBytes: 4096,
        oldImage: { present: true, tooLarge: false, blobId: "old" }, newImage: { present: true, tooLarge: false, blobId: "new" } }
    };
    const render = (repositoryRevision: string) => act(async () => root.render(<WorkspaceDiffPreview
      diff={{ source: "unstaged", repositoryRevision, truncated: false, files }} fallback={[]} t={key => key}
      expandedFileKeys={new Set()} onFileExpandedChange={() => undefined} imagePreview={preview} acquireArtifactUrl={acquire} />));
    try {
      await render("revision-1");
      expect(container.querySelectorAll(".review-image-preview img")).toHaveLength(2);
      const list = container.querySelector<HTMLElement>('[data-virtualized-file-list="true"]')!;
      const scroll = (top: number) => act(async () => {
        list.scrollTop = top;
        list.dispatchEvent(new Event("scroll"));
        // Run the virtualizer's scroll-end notification while its view still owns the DOM.
        await vi.runOnlyPendingTimersAsync();
      });
      await scroll(45 * 70);
      expect(container.querySelector(".review-image-preview")).toBeNull();
      expect(acquire.mock.results).toHaveLength(2);
      for (const entry of acquire.mock.results) expect(entry.value.release).toHaveBeenCalledOnce();

      await scroll(0);
      expect(container.querySelectorAll(".review-image-preview img")).toHaveLength(2);
      expect(acquire.mock.calls).toEqual([["old"], ["new"], ["old"], ["new"]]);
      await render("revision-2");
      for (const entry of acquire.mock.results) expect(entry.value.release).toHaveBeenCalledOnce();
    } finally {
      height.mockRestore();
      vi.useRealTimers();
    }
  });

  it("switches long text diffs to row virtualization", async () => {
    const item: WorkspaceFileDiffView = {
      ...file("src/long.ts"),
      hunks: [{
        oldStart: 1,
        oldCount: 201,
        newStart: 1,
        newCount: 201,
        heading: "",
        lines: Array.from({ length: 201 }, (_, index) => ({
          kind: "context" as const,
          oldLine: index + 1,
          newLine: index + 1,
          text: `line ${index + 1}`
        }))
      }]
    };
    const { container } = await renderPreview([item], false);
    expect(container.querySelector('[data-virtualized-diff="true"]')).not.toBeNull();
  });

  it("defers collapsed diff content and restores it when expanded", async () => {
    const item: WorkspaceFileDiffView = {
      ...file("src/change.ts"),
      hunks: [{
        oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, heading: "",
        lines: [
          { kind: "removed", oldLine: 1, newLine: 0, text: "return oldValue;" },
          { kind: "added", oldLine: 0, newLine: 1, text: "return newValue;" }
        ]
      }]
    };
    function Preview() {
      const [expanded, setExpanded] = useState(false);
      return <WorkspaceDiffPreview diff={{ source: "unstaged", repositoryRevision: "revision-1", truncated: false, files: [item] }}
        fallback={[]} t={(key) => key} expandedFileKeys={new Set(expanded ? [reviewFileKey(item)] : [])}
        onFileExpandedChange={(_key, value) => setExpanded(value)} />;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<Preview />));
    expect(container.querySelector(".review-hunks")).toBeNull();
    expect(container.querySelector(".review-diff-stats")?.textContent).toBe("+1−1");
    await act(async () => container.querySelector<HTMLElement>("summary")!.click());
    expect([...container.querySelectorAll(".inline-word-change")].map((node) => node.textContent)).toEqual(["oldValue", "newValue"]);
    await act(async () => container.querySelector<HTMLElement>("summary")!.click());
    expect(container.querySelector(".review-hunks")).toBeNull();
  });

  it("filters and selects files from the keyboard jump control", async () => {
    const items = [file("src/one.ts"), file("src/two.ts")];
    const onSelectFile = vi.fn();
    const { container } = await renderPreview(items, false, vi.fn(), onSelectFile);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="workspace.reviewJumpToFile"]')!.click());
    const input = container.querySelector<HTMLInputElement>('[aria-label="workspace.reviewFilterFiles"]')!;
    await act(async () => {
      setNativeValue(input, "two");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onSelectFile).toHaveBeenLastCalledWith(reviewFileKey(items[1]!));
  });

  it("displays omitted file and line counts and lets the user load omitted diffs on demand", async () => {
    const omitted: WorkspaceFileDiffView = {
      ...file("src/omitted.ts"),
      patchOmitted: true,
      omittedLineCount: 350
    };
    const normal: WorkspaceFileDiffView = {
      ...file("src/normal.ts"),
      hunks: [{
        oldStart: 1, oldCount: 0, newStart: 1, newCount: 1, heading: "",
        lines: [{ kind: "added", oldLine: 0, newLine: 1, text: "const ok = true;" }]
      }]
    };
    const onLoadOmittedFile = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const diff: WorkspaceDiffView = {
      source: "unstaged",
      repositoryRevision: "revision-cap-1",
      truncated: true,
      omittedFileCount: 3,
      omittedLineCount: 1200,
      totalFileCount: 4,
      files: [omitted, normal]
    };
    const translator = (key: string, values?: Record<string, string | number>) =>
      values === undefined ? key : `${key}:${JSON.stringify(values)}`;

    await act(async () => root.render(<WorkspaceDiffPreview
      diff={diff}
      fallback={[]}
      t={translator}
      expandedFileKeys={new Set([reviewFileKey(omitted)])}
      onFileExpandedChange={() => undefined}
      onLoadOmittedFile={onLoadOmittedFile}
    />));

    const banner = container.querySelector(".review-truncation-banner");
    expect(banner?.textContent).toContain('workspace.diffOmittedSummary:{"files":3,"lines":1200}');
    expect(banner?.textContent).toContain('workspace.diffDroppedFilesNote:{"count":2}');
    expect(container.querySelector(".review-omitted-notice")?.textContent).toContain('workspace.diffFileOmittedBodyWithLines:{"count":350}');
    expect(container.textContent).not.toContain("timeline.noTextDiff");

    const fileLoadButton = container.querySelector<HTMLButtonElement>(".review-omitted-notice button")!;
    expect(fileLoadButton.textContent).toContain("workspace.diffLoadFile");
    await act(async () => fileLoadButton.click());
    expect(onLoadOmittedFile).toHaveBeenCalledWith(omitted);

    const bannerContinueButton = container.querySelector<HTMLButtonElement>(".review-truncation-banner button")!;
    expect(bannerContinueButton.textContent).toContain("workspace.diffContinueViewing");
    await act(async () => bannerContinueButton.click());
    expect(onLoadOmittedFile).toHaveBeenCalledTimes(2);

    // When a file still exceeds the single-file safety limit, hide the load button and show the limit notice.
    await act(async () => root.render(<WorkspaceDiffPreview
      diff={diff}
      fallback={[]}
      t={translator}
      expandedFileKeys={new Set([reviewFileKey(omitted)])}
      onFileExpandedChange={() => undefined}
      individuallyTooLargeKeys={new Set([reviewFileKey(omitted)])}
      onLoadOmittedFile={onLoadOmittedFile}
    />));
    expect(container.querySelector(".review-omitted-notice")?.textContent).toContain('workspace.diffFileTooLargeWithLines:{"count":350}');
    expect(container.querySelector(".review-omitted-notice button")).toBeNull();
    expect(container.querySelector(".review-truncation-banner button")).toBeNull();
  });
});

async function renderPreview(
  files: readonly WorkspaceFileDiffView[],
  fileTreeVisible: boolean,
  onFileExpandedChange = vi.fn(),
  onSelectFile = vi.fn()
): Promise<{ readonly container: HTMLDivElement }> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const diff: WorkspaceDiffView = {
    source: "unstaged",
    repositoryRevision: "revision-1",
    truncated: false,
    files
  };
  await act(async () => root.render(<WorkspaceDiffPreview
    diff={diff}
    fallback={[]}
    t={(key) => key}
    fileTreeVisible={fileTreeVisible}
    onSelectFile={onSelectFile}
    expandedFileKeys={new Set(files.map(reviewFileKey))}
    onFileExpandedChange={onFileExpandedChange}
  />));
  return { container };
}

function setNativeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
}

function file(path: string): WorkspaceFileDiffView {
  return {
    path,
    source: "unstaged",
    status: "modified",
    binary: false,
    text: "",
    hunks: []
  };
}
