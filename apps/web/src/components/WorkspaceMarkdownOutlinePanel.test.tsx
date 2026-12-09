// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceMarkdownOutlinePanel } from "./WorkspaceMarkdownOutlinePanel.js";
import { extractMarkdownOutline } from "./workspace-markdown-outline.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("WorkspaceMarkdownOutlinePanel", () => {
  it("hides the outline toggle when fewer than 2 headings exist", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    await act(async () => root.render(
      <WorkspaceMarkdownOutlinePanel
        filePath="README.md"
        items={extractMarkdownOutline("# Single Heading\nBody")}
        label="Outline"
        closeLabel="Close"
        onSelectLine={vi.fn()}
      />
    ));
    expect(container.querySelector(".workspace-markdown-outline")).toBeNull();
  });

  it("marks the active heading with aria-current=location and resets open/active state when filePath changes", async () => {
    const onSelectLine = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const itemsA = extractMarkdownOutline("# First\n## Second");
    const itemsB = extractMarkdownOutline("# Alpha\n## Beta");

    await act(async () => root.render(
      <WorkspaceMarkdownOutlinePanel
        filePath="docs/a.md"
        items={itemsA}
        label="Outline"
        closeLabel="Close"
        onSelectLine={onSelectLine}
      />
    ));

    const toggle = container.querySelector<HTMLButtonElement>(".workspace-markdown-outline__toggle")!;
    expect(toggle).not.toBeNull();
    await act(async () => toggle.click());

    const secondBtn = [...container.querySelectorAll<HTMLButtonElement>(".workspace-markdown-outline__list button")][1]!;
    await act(async () => secondBtn.click());
    expect(onSelectLine).toHaveBeenCalledWith(2);

    // Reopen on same file: active heading retains aria-current="location"
    await act(async () => toggle.click());
    const reopenedButtons = [...container.querySelectorAll<HTMLButtonElement>(".workspace-markdown-outline__list button")];
    expect(reopenedButtons[0]?.getAttribute("aria-current")).toBeNull();
    expect(reopenedButtons[1]?.getAttribute("aria-current")).toBe("location");

    // Switch to another file while panel is open: panel closes and activeLine resets
    await act(async () => root.render(
      <WorkspaceMarkdownOutlinePanel
        filePath="docs/b.md"
        items={itemsB}
        label="Outline"
        closeLabel="Close"
        onSelectLine={onSelectLine}
      />
    ));
    expect(container.querySelector(".workspace-markdown-outline__panel")).toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>(".workspace-markdown-outline__toggle")!.click());
    const fileBButtons = [...container.querySelectorAll<HTMLButtonElement>(".workspace-markdown-outline__list button")];
    expect(fileBButtons.every((btn) => btn.getAttribute("aria-current") === null)).toBe(true);
  });
});
