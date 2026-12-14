// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionView, TargetView } from "../model.js";
import type { SessionProjectNavigationPlacement } from "../session-project-navigation.js";
import { SessionHeaderActionsMenu, type SessionHeaderActionsMenuProps } from "./SessionHeaderActionsMenu.js";

const roots: Root[] = [];
const session = {
  id: "task-1",
  name: "Task one",
  projectId: "project-1",
  pinned: false,
  archived: false
} as unknown as SessionView;
const projectTargets = [
  { id: "project-1", name: "One" },
  { id: "project-2", name: "Two" }
] as unknown as readonly TargetView[];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("SessionHeaderActionsMenu", () => {
  it("keeps internal menu scrolling interactive and closes for scrolling outside or resizing", async () => {
    const container = await renderMenu(callbackProps()), details = container.querySelector("details")!;
    const open = async () => act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    await open();
    await act(async () => { container.querySelector(".session-header-menu__popover")!.dispatchEvent(new Event("scroll")); });
    expect(details.open).toBe(true);
    await click(button(container, "session.rename"));
    expect(details.open).toBe(false);
    await open();
    const outside = document.createElement("div"); document.body.append(outside);
    await act(async () => { outside.dispatchEvent(new Event("scroll")); });
    expect(details.open).toBe(false);
    await open(); await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(details.open).toBe(false);
  });

  it("opens every retained Side Chat, including children beyond the old display limits", async () => {
    const children = Array.from({ length: 61 }, (_, index) => ({ ...session, id: `aside-${index}`, name: `Aside ${index}` }));
    const onSelectSideChat = vi.fn();
    const container = await renderMenu({ ...callbackProps(), sideChats: children, onSelectSideChat });
    expect(labels(container)).toContain("Aside 60");
    await click(button(container, "Aside 60")); expect(onSelectSideChat).toHaveBeenCalledExactlyOnceWith("aside-60");
  });
  it("offers host sharing management and restricts the guest task menu to leaving", async () => {
    const onSharing = vi.fn(), onLeaveSharing = vi.fn();
    const host = await renderMenu({ ...callbackProps(), onSharing });
    await click(host.querySelector<HTMLElement>("[data-task-sharing-manage]")!);
    expect(onSharing).toHaveBeenCalledOnce();
    const guest = await renderMenu({ ...callbackProps(), guestOnly: true, onLeaveSharing });
    expect(labels(guest)).toEqual(["taskSharing.leave"]);
    await click(guest.querySelector<HTMLElement>("[data-task-sharing-leave]")!);
    expect(onLeaveSharing).toHaveBeenCalledOnce();
  });
  it("renders the Session-owned pull request projection in the task header", async () => {
    const callbacks = callbackProps();
    const container = await renderMenu({
      ...callbacks,
      session: {
        ...session,
        codeHostPullRequests: [{
          key: "code.example/acme/widgets#42",
          host: "code.example",
          repositoryOwner: "acme",
          repositoryName: "widgets",
          number: 42,
          webUrl: "https://code.example/acme/widgets/pull/42",
          projection: {
            state: "open",
            draft: true,
            title: "Open the header chip",
            headBranch: "feature/header-chip",
            unresolvedReviewThreadCount: 100,
            observedAt: 1
          }
        }]
      }
    });
    const summary = container.querySelector<HTMLElement>(".code-host-pull-request-summary");
    expect(summary?.tagName).toBe("BUTTON");
    expect(summary?.getAttribute("data-state")).toBe("draft");
    expect(summary?.getAttribute("aria-label")).toContain("codeHost.openPullRequest");
    expect(summary?.getAttribute("aria-label")).toContain("codeHost.unresolvedReviewThreads");
    expect(summary?.textContent).toContain("#42");
    expect(summary?.textContent).toContain("99+");
    await click(summary as HTMLElement);
    expect(callbacks.onOpenCodeHostPullRequest).toHaveBeenCalledWith("https://code.example/acme/widgets/pull/42");
  });

  it("exposes the complete applicable task action surface including projectSettings above archive/delete", async () => {
    const callbacks = callbackProps();
    const container = await renderMenu(callbacks);

    expect(labels(container)).toEqual(expect.arrayContaining([
      "session.pin",
      "session.rename",
      "session.moveToProject",
      "session.copyTaskLink",
      "session.copyConversationMarkdown",
      "session.exportPortable",
      "session.export",
      "session.clone",
      "session.splitRight",
      "session.splitDown",
      "session.openNewWindow",
      "session.projectSettings",
      "session.archive",
      "session.delete"
    ]));
    expect(labels(container).slice(-3)).toEqual([
      "session.projectSettings",
      "session.archive",
      "session.delete"
    ]);

    await click(button(container, "session.copyTaskLink"));
    await click(button(container, "session.copyConversationMarkdown"));
    await click(button(container, "session.exportPortable"));
    await click(button(container, "session.export"));
    await click(button(container, "session.clone"));
    await click(button(container, "session.splitRight"));
    await click(button(container, "session.splitDown"));
    await click(button(container, "session.openNewWindow"));
    await click(button(container, "session.projectSettings"));

    expect(callbacks.onCopyTaskLink).toHaveBeenCalledOnce();
    expect(callbacks.onCopyConversationMarkdown).toHaveBeenCalledOnce();
    expect(callbacks.onExportPortableSession).toHaveBeenCalledOnce();
    expect(callbacks.onExportHtml).toHaveBeenCalledOnce();
    expect(callbacks.onClone).toHaveBeenCalledOnce();
    expect(callbacks.onSplitSession).toHaveBeenNthCalledWith(1, "right");
    expect(callbacks.onSplitSession).toHaveBeenNthCalledWith(2, "bottom");
    expect(callbacks.onOpenSessionWindow).toHaveBeenCalledOnce();
    expect(callbacks.onOpenProjectSettings).toHaveBeenCalledWith("project-1");
  });

  it("disables ordinary unarchive for archived collaboration Worker sessions", async () => {
    const callbacks = callbackProps();
    const container = await renderMenu({
      ...callbacks,
      session: { ...session, archived: true, collaborationWorker: true }
    });
    const unarchiveButton = button(container, "session.unarchive") as HTMLButtonElement;
    expect(unarchiveButton.disabled).toBe(true);
    expect(unarchiveButton.title).toBe("session.collaborationWorkerRestoreUnavailable");
    await click(unarchiveButton);
    expect(callbacks.onArchive).not.toHaveBeenCalled();
  });

  it("moves through the project picker, exposes Continue on another node inside Move submenu, and reports selected actions", async () => {
    const callbacks = callbackProps();
    const container = await renderMenu(callbacks);

    // Continue on another node is inside Move submenu, not at top level
    expect(labels(container)).not.toContain("session.moveToAnotherNode");

    await click(button(container, "session.moveToProject"));
    expect(labels(container)).toEqual(expect.arrayContaining([
      "session.moveToProject",
      "Two",
      "session.moveToDialogue",
      "session.moveToAnotherNode"
    ]));
    expect(button(container, "One").disabled).toBe(true);

    await click(button(container, "session.moveToAnotherNode"));
    expect(callbacks.onCopyToAnotherNode).toHaveBeenCalledOnce();

    await click(button(container, "session.moveToProject"));
    await click(button(container, "Two"));
    expect(callbacks.onMoveSessionProject).toHaveBeenCalledWith({ kind: "project", projectId: "project-2" });
  });

  it("uses the archived variant and omits actions that cannot apply (including dialogue projectSettings)", async () => {
    const callbacks = callbackProps();
    const container = await renderMenu({ ...callbacks, session: { ...session, archived: true } as SessionView });
    const visibleLabels = labels(container);

    expect(visibleLabels).toContain("session.unarchive");
    expect(visibleLabels).not.toContain("session.pin");
    expect(visibleLabels).not.toContain("session.moveToProject");
    expect(visibleLabels).not.toContain("session.projectSettings");
    expect(visibleLabels).not.toContain("session.splitRight");
    expect(visibleLabels).not.toContain("session.splitDown");
    expect(visibleLabels).not.toContain("session.openNewWindow");

    const dialogue = await renderMenu({ ...callbacks, session: { ...session, projectId: undefined } as SessionView });
    expect(labels(dialogue)).not.toContain("session.projectSettings");
  });
});

function callbackProps() {
  return {
    session,
    projectTargets,
    t: (key) => key,
    onRename: vi.fn<() => void>(),
    onPin: vi.fn<() => void>(),
    onArchive: vi.fn<() => void>(),
    onDelete: vi.fn<() => void>(),
    onMoveSessionProject: vi.fn<(placement: SessionProjectNavigationPlacement) => void>(),
    onCopyToAnotherNode: vi.fn<() => void>(),
    onOpenProjectSettings: vi.fn<(projectId: string) => void>(),
    onCopyTaskLink: vi.fn<() => void>(),
    onCopyConversationMarkdown: vi.fn<() => void>(),
    onExportPortableSession: vi.fn<() => void>(),
    onExportHtml: vi.fn<() => void>(),
    onClone: vi.fn<() => void>(),
    onSplitSession: vi.fn<(side: "right" | "bottom") => void>(),
    onOpenSessionWindow: vi.fn<() => void>(),
    onOpenCodeHostPullRequest: vi.fn<(url: string) => void>()
  } satisfies SessionHeaderActionsMenuProps;
}

async function renderMenu(props: SessionHeaderActionsMenuProps): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<SessionHeaderActionsMenu {...props} />));
  return container;
}

function labels(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLButtonElement>("[role='menuitem']")]
    .map((item) => item.textContent?.trim() ?? "");
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>("[role='menuitem']")]
    .find((item) => item.textContent?.trim() === label);
  if (match === undefined) throw new Error(`Missing menu item: ${label}`);
  return match;
}

async function click(target: HTMLElement): Promise<void> {
  await act(async () => target.click());
}
