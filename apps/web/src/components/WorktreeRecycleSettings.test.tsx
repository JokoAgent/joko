// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import type { WorktreeRecycleRecordView } from "../model.js";
import type { Translator } from "./types.js";
import { WorktreeRecycleSettings } from "./WorktreeRecycleSettings.js";

const roots: Root[] = [];
const t: Translator = (key, values) => values === undefined ? key : `${key}:${JSON.stringify(values)}`;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

function row(id: string, state: WorktreeRecycleRecordView["state"], reason: WorktreeRecycleRecordView["reason"]): WorktreeRecycleRecordView {
  return {
    id,
    generation: "1",
    sessionId: `session-${id}`,
    displayName: `Worktree ${id}`,
    pathDisplay: `/worktrees/${id}`,
    state,
    reason,
    failures: state === "paused" ? 2 : 0,
    nextAttemptAt: 1_000
  };
}

function makeController(listWorktreeRecycleStatus: AppController["listWorktreeRecycleStatus"], controlWorktreeRecycle?: AppController["controlWorktreeRecycle"]): AppController {
  return {
    state: {
      ready: true,
      connectionState: "connected",
      activeProfile: { id: "p1", serverId: "s1", origin: "http://127.0.0.1:4312" }
    },
    listWorktreeRecycleStatus,
    controlWorktreeRecycle: controlWorktreeRecycle ?? vi.fn(async () => undefined)
  } as unknown as AppController;
}

describe("WorktreeRecycleSettings disclosure", () => {
  it("hides the Show details toggle when all rows are passive waiting/inUse records", async () => {
    const controller = makeController(vi.fn(async () => [
      row("passive-1", "waiting", "inUse"),
      row("passive-2", "waiting", "inUse")
    ]));
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    await act(async () => root.render(<WorktreeRecycleSettings controller={controller} t={t} />));

    expect(container.textContent).toContain('worktreeRecycle.passiveOnlySummary:{"count":2}');
    expect(container.textContent).not.toContain("worktreeRecycle.showDetails");
    expect(container.querySelector(".worktree-recycle-list")).toBeNull();
  });

  it("shows details toggle only for actionable rows and excludes passive waiting/inUse rows when expanded", async () => {
    let currentRows: readonly WorktreeRecycleRecordView[] = [
      row("passive-1", "waiting", "inUse"),
      row("failed-1", "paused", "failed")
    ];
    const controller = makeController(
      vi.fn(async () => currentRows),
      vi.fn(async () => {
        currentRows = [row("passive-1", "waiting", "inUse")];
        return undefined;
      })
    );
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    await act(async () => root.render(<WorktreeRecycleSettings controller={controller} t={t} />));

    const toggle = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes("worktreeRecycle.showDetails"));
    expect(toggle).toBeDefined();

    await act(async () => toggle!.click());

    const items = [...container.querySelectorAll(".worktree-recycle-item")];
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toContain("Worktree failed-1");
    expect(container.querySelector(".worktree-recycle-list")?.textContent).not.toContain("Worktree passive-1");

    const retryBtn = [...items[0]!.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent === "worktreeRecycle.retry")!;
    await act(async () => retryBtn.click());

    expect(container.querySelector(".worktree-recycle-list")).toBeNull();
    expect(container.textContent).not.toContain("worktreeRecycle.showDetails");
    expect(container.textContent).not.toContain("worktreeRecycle.hideDetails");
  });
});
