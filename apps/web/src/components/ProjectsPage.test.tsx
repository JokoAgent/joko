// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Code, ConnectError } from "@connectrpc/connect";
import { ExtraDirectoryAccess as Access } from "@joko/contracts";
import type { ProjectDirectoryReview } from "@joko/connection-transport";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { emptySnapshot, type AppSnapshot, type ResourceView, type SessionView, type TargetView } from "../model.js";
import { translate } from "../i18n.js";
import { DEFAULT_SIDEBAR_OWNER_LAYOUT } from "../sidebar-layout.js";
import { ProjectsPage } from "./ProjectsPage.js";

const roots: Root[] = [];
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.replaceChildren(); vi.unstubAllGlobals();
});

it("links only a trusted local catalog project to native import without exposing its directory", async () => {
  const navigate = vi.fn<AppController["navigate"]>();
  const controller = { state: { connectionState: "connected", preferences: DEFAULT_UI_PREFERENCES }, navigate } as unknown as AppController;
  const local: TargetView = { id: "local +&/#", backendId: "catalog", name: "Orchard", workspaceId: "workspace",
    revision: 1n, workspaceName: "Local", trusted: true, pinned: false, archived: false };
  const workspace = { id: local.workspaceId, targetId: local.id, name: "Orchard", kind: "userProject" as const,
    serverPath: "/private/orchard", trusted: true, dirty: false, entries: [] };
  const snapshot: AppSnapshot = {
    ...emptySnapshot(),
    targets: [
      local, { ...local, id: "untrusted", trusted: false }, { ...local, id: "unsupported", backendId: "unsupported" },
      { ...local, id: "managed", workspaceId: "sandbox" },
      { ...local, id: "ssh", remoteWorkspace: { kind: "ssh", hostTargetId: "host", hostId: "remote", workspaceRoot: "/remote" } }
    ],
    workspaces: [workspace, { ...workspace, id: "sandbox", targetId: "managed", kind: "managedDialogue" }],
    backends: [{ id: local.backendId, name: "Catalog", version: "1", health: "healthy",
      capabilities: new Map([["session.catalog", { name: "session.catalog", supported: true, options: [] }]]) }]
  };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => root.render(<ProjectsPage controller={controller} snapshot={snapshot}
    t={(key) => key} onOpenNavigation={() => undefined} runAction={() => undefined} prepareSessionRemoval={async () => undefined} />));
  const actions = [...host.querySelectorAll<HTMLButtonElement>(".project-card button")]
    .filter((item) => item.textContent === "settings.sessionImport.projectAction");
  expect(actions).toHaveLength(1);
  await act(async () => actions[0]!.click());
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "settings" }, { exactHash: "#/settings/import?project=local+%2B%26%2F%23" });
});

it("links a trusted Pi project to external history when the owner gateway supports it", async () => {
  const navigate = vi.fn<AppController["navigate"]>();
  const controller = { state: { connectionState: "connected", preferences: DEFAULT_UI_PREFERENCES }, navigate,
    externalSessionImport: vi.fn() } as unknown as AppController;
  const local: TargetView = { id: "local-pi", backendId: "pi", name: "Pi project", workspaceId: "local", workspaceName: "Local",
    revision: 1n, trusted: true, pinned: false, archived: false };
  const remote: TargetView = { ...local, id: "remote-pi", workspaceId: "remote", name: "Peer project",
    remoteWorkspace: { kind: "device_peer", controllerDeviceId: "owner", targetDeviceId: "peer", workspaceRoot: "/remote" } };
  const snapshot: AppSnapshot = { ...emptySnapshot(), targets: [local, remote],
    workspaces: [local, remote].map(target => ({ id: target.workspaceId, targetId: target.id, name: target.name, kind: "userProject",
      serverPath: `/${target.workspaceId}/project`, trusted: true, dirty: false, entries: [] })),
    backends: [{ id: "pi", name: "Pi", version: "1", health: "healthy", capabilities: new Map() }] };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => root.render(<ProjectsPage controller={controller} snapshot={snapshot}
    t={(key) => key} onOpenNavigation={() => undefined} runAction={() => undefined} prepareSessionRemoval={async () => undefined} />));
  const actions = [...host.querySelectorAll<HTMLButtonElement>(".project-card button")]
    .filter(item => item.textContent === "settings.sessionImport.projectAction");
  expect(actions).toHaveLength(1);
  await act(async () => actions[0]!.click());
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "settings" }, { exactHash: "#/settings/import?project=local-pi" });
});

it("discovers registered remote project resources through the existing trust and capability gate with visible retry and approval status", async () => {
  const discoverProjectResources = vi.fn().mockRejectedValueOnce(new Error("Remote project is offline.")).mockResolvedValue(undefined);
  const controller = { state: { connectionState: "connected", preferences: DEFAULT_UI_PREFERENCES }, discoverProjectResources } as unknown as AppController;
  const target: TargetView = { id: "remote-project", backendId: "codex", name: "Remote Project", workspaceId: "remote-workspace",
    revision: 1n, workspaceName: "Registered project", trusted: true, pinned: false, archived: false,
    remoteWorkspace: { kind: "ssh", hostTargetId: "registered-host-target", hostId: "registered-host", workspaceRoot: "/registered/project" } };
  const resource = { id: "opaque-resource", backendId: target.backendId, targetId: target.id, state: "awaitingApproval" } as ResourceView;
  const registeredProject: AppSnapshot = { ...emptySnapshot(), targets: [target], resources: [resource],
    workspaces: [{ id: target.workspaceId, targetId: target.id, name: "Registered project", kind: "userProject" as const,
      serverPath: "", trusted: true, dirty: false, entries: [] }],
    backends: [{ id: target.backendId, name: "Agent", version: "1", health: "healthy" as const,
      capabilities: new Map([["runtime.resources", { name: "runtime.resources", supported: true, options: ["skill"] }]]) }] };
  let snapshot = registeredProject;
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  let pending: Promise<void> = Promise.resolve();
  const errors: Error[] = [];
  const render = () => act(async () => root.render(<ProjectsPage controller={controller} snapshot={snapshot}
    t={(key, values) => translate("en", key, values)} onOpenNavigation={() => undefined}
    runAction={(_key, action) => { pending = action().catch((error: Error) => { errors.push(error); }); }}
    prepareSessionRemoval={async () => undefined} />));
  await render();
  expect(container.textContent).toContain("Remote project (SSH) · 1 resources awaiting approval");
  await act(async () => { button(container, "Discover resources · 1").click(); await pending; });
  expect(errors[0]?.message).toBe("Remote project is offline.");
  await act(async () => { button(container, "Discover resources · 1").click(); await pending; });
  expect(discoverProjectResources.mock.calls).toEqual([[target.id], [target.id]]);
  snapshot = { ...snapshot, backends: [] }; await render();
  expect(container.textContent).not.toContain("Discover resources");
  snapshot = { ...registeredProject, workspaces: [{ ...registeredProject.workspaces[0]!, trusted: false }] }; await render();
  expect(container.textContent).not.toContain("Discover resources");
  snapshot = { ...registeredProject, targets: [{ ...target, trusted: false }] }; await render();
  expect(container.textContent).not.toContain("Discover resources");

  const claude = { ...registeredProject.backends[0]!, id: "claude-code" };
  snapshot = { ...registeredProject, backends: [claude],
    targets: [{ ...target, backendId: claude.id }] };
  await render();
  expect(container.textContent).not.toContain("Discover resources");

  const pi = { ...registeredProject.backends[0]!, id: "pi" };
  snapshot = { ...registeredProject, backends: [pi], targets: [{ ...target, backendId: pi.id,
    remoteWorkspace: { kind: "device_peer", controllerDeviceId: "owner", targetDeviceId: "peer", workspaceRoot: "/peer/project" } }] };
  await render();
  expect(container.textContent).not.toContain("Discover resources");

  const { remoteWorkspace: _remoteWorkspace, ...localTarget } = target;
  snapshot = { ...registeredProject, backends: [claude], targets: [{ ...localTarget, backendId: claude.id }] };
  await render();
  await act(async () => { button(container, "Discover resources").click(); await pending; });
  expect(discoverProjectResources.mock.calls).toEqual([[target.id], [target.id], [target.id]]);
});

it("keeps the original padded project visible while reviewing trust", async () => {
  const controller = { state: { connectionState: "connected", preferences: DEFAULT_UI_PREFERENCES } } as unknown as AppController;
  const target: TargetView = { id: "project", backendId: "pi", name: "Project", workspaceId: "workspace", revision: 1n,
    workspaceName: "Workspace", trusted: false, pinned: false, archived: false };
  const snapshot = { ...emptySnapshot(), targets: [target], workspaces: [{
    id: target.workspaceId, targetId: target.id, name: "Workspace", kind: "userProject" as const,
    serverPath: "/project ", trusted: false, dirty: false, entries: [] }] };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => root.render(<ProjectsPage controller={controller} snapshot={snapshot}
    t={(key, values) => translate("en", key, values)} onOpenNavigation={() => undefined}
    runAction={vi.fn()} prepareSessionRemoval={async () => undefined} />));
  expect(host.querySelector(".project-card header")?.textContent).toContain('"/project "');
  await act(async () => button(host, "Review trust").click());
  expect(host.querySelector("[role='dialog']")?.textContent).toContain('"/project "');
});

it("requires explicit read-write selection and preserves removal of an unavailable approval", async () => {
  const addExtraDirectory = vi.fn(async () => undefined);
  const controller = { state: { connectionState: "connected", preferences: DEFAULT_UI_PREFERENCES }, addExtraDirectory } as unknown as AppController;
  const target: TargetView = { id: "project", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n,
    workspaceName: "Workspace", trusted: true, pinned: false, archived: false };
  const snapshot = { ...emptySnapshot(), targets: [target],
    workspaces: [{ id: target.workspaceId, targetId: target.id, name: "Workspace", kind: "userProject" as const,
      serverPath: "/project", trusted: true, dirty: false, entries: [] }],
    backends: [{ id: target.backendId, name: "Claude Code", version: "1", health: "healthy" as const,
      capabilities: new Map([["workspace.extra_dirs", { name: "workspace.extra_dirs", supported: true, options: ["read_write"] }]]) }],
    extraDirectories: [{ id: "original-extra", workspaceId: target.workspaceId, access: "readOnly" as const,
      serverPath: "/original-read-only", trusted: true }] };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => root.render(<ProjectsPage controller={controller} snapshot={snapshot}
    t={(key, values) => translate("en", key, values)} onOpenNavigation={() => undefined}
    runAction={(_key, action) => { void action(); }} prepareSessionRemoval={async () => undefined} />));
  const directories = required(host.querySelector<HTMLElement>(".project-card__directories"));
  expect(directories.textContent).toContain("Read only · Unavailable for this Backend");
  expect(directories.querySelector('[aria-label="Remove /original-read-only"]')).toBeTruthy();
  await act(async () => button(directories, "Add").click());
  const dialog = required(host.querySelector<HTMLElement>("[role='dialog']"));
  const field = required(dialog.querySelector("input"));
  const select = required(dialog.querySelector<HTMLButtonElement>('[role="combobox"]'));
  await act(async () => {
    setNativeValue(field, "/new-directory");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button(dialog, "Add").disabled).toBe(true);
  await act(async () => select.click());
  const options = [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')];
  expect(options.map(option => option.textContent)).toEqual(["Choose access", "Read and write"]);
  await act(async () => {
    required(options[1] ?? null).click();
  });
  for (const path of ["/new-directory ", " /new-directory", "/new-directory/../other", "D:\\work "]) {
    await act(async () => {
      setNativeValue(field, path);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(required(dialog.querySelector("[role='alert']")).textContent).toContain("absolute path");
    expect(button(dialog, "Add").disabled).toBe(true);
    await act(async () => { required(dialog.querySelector("form")).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(addExtraDirectory).not.toHaveBeenCalled();
  }
  await act(async () => {
    setNativeValue(field, "/new-directory");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(dialog, "Add").click());
  expect(addExtraDirectory).toHaveBeenCalledExactlyOnceWith(target.workspaceId, "/new-directory", "readWrite");
});

it.each([
  ["en", false, "Archive project"], ["en", true, "Restore project"],
  ["zh-CN", false, "归档项目"], ["zh-CN", true, "恢复项目"]
] as const)("identifies the project as the archive target in %s, archived=%s", async (locale, archived, label) => {
  const view = await mount(false, { locale, archived });
  const card = required(view.host.querySelector<HTMLElement>(".project-card"));
  const action = button(card, label);
  expect(action).toBe(card.querySelector("[data-project-archive-action]"));
  expect(card.textContent).not.toContain(translate(locale, "session.archive"));
  await act(async () => { action.click(); action.click(); });
  expect(view.archiveTarget).toHaveBeenCalledExactlyOnceWith("project", !archived);
  await act(async () => { view.resolve({ ...view.target, archived: !archived }); await view.settled(); });
  expect(view.errors).toEqual([]);
  if (!archived) expect(view.setSidebarOwnerLayout).not.toHaveBeenCalled();
});

it("restores the same project once and includes it in the current sidebar filter after persistence", async () => {
  const view = await mount();
  expect(view.host.querySelector(".project-card dl")?.textContent).toContain("projects.tasks1");
  const restore = button(view.host, "projects.restore");
  await act(async () => { restore.click(); restore.click(); });
  expect(view.archiveTarget).toHaveBeenCalledExactlyOnceWith("project", false);
  expect(restore.disabled).toBe(true);
  expect(view.setSidebarOwnerLayout).not.toHaveBeenCalled();
  await act(async () => { view.resolve(); await view.settled(); });
  expect(view.setSidebarOwnerLayout).toHaveBeenCalledExactlyOnceWith({ projectFilter: ["other", "project"] });
  expect(view.errors).toEqual([]);
});

it.each(["failure", "owner-change", "disconnect-reconnect", "unmount"] as const)("does not adopt a restored project filter after %s", async (change) => {
  const view = await mount();
  await act(async () => button(view.host, "projects.restore").click());
  if (change === "owner-change") await view.changeOwner();
  if (change === "disconnect-reconnect") {
    await view.changeConnection("offline");
    await view.changeConnection("connected");
  }
  if (change === "unmount") await view.unmount();
  await act(async () => {
    if (change === "failure") view.reject(new Error("Project update failed"));
    else view.resolve();
    await view.settled();
  });
  expect(view.setSidebarOwnerLayout).not.toHaveBeenCalled();
  if (change === "failure") {
    expect(view.errors).toHaveLength(1);
    expect(button(view.host, "projects.restore").disabled).toBe(false);
  }
});

it.each(["deleted", "re-archived"] as const)("does not admit a project whose authoritative post-restore state is %s", async (outcome) => {
  const view = await mount();
  await act(async () => button(view.host, "projects.restore").click());
  await act(async () => {
    view.resolve(outcome === "deleted" ? undefined : { ...view.target, archived: true });
    await view.settled();
  });
  expect(view.setSidebarOwnerLayout).not.toHaveBeenCalled();
  expect(view.errors).toEqual([]);
  expect(button(view.host, "projects.restore").disabled).toBe(false);
});

it.each(["empty", "next-card", "user-focus", "owner-change"] as const)("continues restored-card focus only while its original input scope owns it: %s", async (outcome) => {
  const view = await mount(outcome === "next-card");
  const restore = button(view.host, "projects.restore");
  await act(async () => { restore.focus(); restore.click(); });
  if (outcome === "user-focus") {
    const other = document.createElement("button"); document.body.append(other);
    other.focus(); other.blur();
  }
  if (outcome === "owner-change") await view.changeOwner();
  await act(async () => { view.resolve(); await view.settled(); });
  await view.commitArchive();
  await act(async () => { await new Promise((resolve) => window.requestAnimationFrame(resolve)); });
  expect(restore.isConnected).toBe(false);
  if (outcome === "empty") expect(document.activeElement).toBe(button(view.host, "nav.archived"));
  else if (outcome === "next-card") expect(document.activeElement).toBe(button(view.host, "projects.restore"));
  else expect(document.activeElement).toBe(document.body);
});

it("keeps a conflicting project name in the editor until the user saves against the reviewed revision", async () => {
  const updateTarget = vi.fn<AppController["updateTarget"]>()
    .mockRejectedValueOnce(new ConnectError("Revision changed", Code.Aborted)).mockResolvedValue(undefined);
  const view = await mountProjectEditor(updateTarget);
  const field = await view.edit("My project name");
  await view.save();
  expect(updateTarget.mock.calls).toEqual([["project", { name: "My project name" }, 1n]]);
  expect(view.refresh).toHaveBeenCalledOnce();
  expect(field.value).toBe("My project name");
  expect(button(view.host, "Save").disabled).toBe(true);
  await view.replaceProject("Other window's name", 2n);
  expect(view.host.querySelector("[role='alert']")?.textContent).toContain("Other window's name");
  expect(field.value).toBe("My project name");
  expect(updateTarget).toHaveBeenCalledOnce();
  await view.save();
  expect(updateTarget.mock.calls[1]).toEqual(["project", { name: "My project name" }, 2n]);
  expect(view.host.querySelector("[role='dialog']")).toBeNull();
});

it("retains a failed rename for an explicit retry and discards it on cancel", async () => {
  const updateTarget = vi.fn<AppController["updateTarget"]>().mockRejectedValue(new Error("Project save failed."));
  const view = await mountProjectEditor(updateTarget);
  const field = await view.edit("Unsaved project");
  await view.save();
  expect(field.value).toBe("Unsaved project");
  expect(view.host.querySelector("[role='alert']")?.textContent).toBe("Project save failed.");
  expect(view.refresh).not.toHaveBeenCalled();
  expect(button(view.host, "Save").disabled).toBe(false);
  await act(async () => button(view.host, "Cancel").click());
  expect(view.host.querySelector("[role='dialog']")).toBeNull();
  await act(async () => button(view.host, "Edit").click());
  expect(view.input().value).toBe("Project");
  expect(updateTarget).toHaveBeenCalledOnce();
});

it("edits project symbols and completion preferences against the reviewed revision, with explicit reset", async () => {
  const updateTarget = vi.fn<AppController["updateTarget"]>().mockResolvedValue();
  const view = await mountProjectEditor(updateTarget, { projectNotificationsMuted: false, projectIcon: "text:旧" });
  expect(view.host.querySelector(".project-card__icon")?.textContent).toBe("旧");
  await view.edit("Renamed");
  const dialog = required(view.host.querySelector<HTMLElement>("[role=dialog]"));
  const letters = required(dialog.querySelector<HTMLInputElement>(".project-icon-field input:not([hidden])"));
  await act(async () => { setNativeValue(letters, "abc"); letters.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(button(dialog, "Save").disabled).toBe(true);
  await act(async () => button(dialog, "Symbols").click());
  await act(async () => required(dialog.querySelector<HTMLButtonElement>('[aria-label="Rocket"]')).click());
  await act(async () => required(dialog.querySelector<HTMLButtonElement>('[aria-label="Icon color blue"]')).click());
  await act(async () => required(dialog.querySelector<HTMLButtonElement>('[role="checkbox"]')).click());
  await view.save();
  expect(updateTarget).toHaveBeenLastCalledWith("project", { name: "Renamed", projectIcon: "symbol:Rocket:blue", projectNotificationsMuted: true }, 1n);
  await view.edit("Project");
  await act(async () => button(view.host, "Reset icon").click());
  await view.save();
  expect(updateTarget).toHaveBeenLastCalledWith("project", { name: "Project", projectIcon: "" }, 1n);
});

it("keeps local automatic icons separate from explicit online candidates on the original project", async () => {
  const image = "data:image/png;base64,QUJD";
  const update = vi.fn<AppController["updateTarget"]>().mockResolvedValue();
  const artwork = vi.fn<NonNullable<AppController["getProjectArtwork"]>>().mockImplementation(async (_id, _revision, online) => online
    ? { kind: "github", source: "https://github.com/acme", candidate: true, image } : { kind: "none" });
  const view = await mountProjectEditor(update, { projectNotificationsMuted: false, projectArtworkAvailable: true }, artwork);
  expect(view.host.querySelector(".project-card__icon")?.textContent).toBe("P");
  await view.edit("Two Words");
  const dialog = required(view.host.querySelector<HTMLElement>("[role=dialog]"));
  expect(dialog.querySelector(".project-card__icon")?.textContent).toBe("TW");
  expect(artwork.mock.calls.every(([, , online]) => !online)).toBe(true);
  await act(async () => button(dialog, "Look online").click());
  expect(artwork).toHaveBeenLastCalledWith("project", 1n, true, expect.anything());
  expect(dialog.textContent).toContain("GitHub account avatar");
  expect(dialog.querySelector(".project-card__icon")?.textContent).toBe("TW");
  expect(update).not.toHaveBeenCalled();
  await act(async () => button(dialog, "Use this icon").click());
  expect(dialog.querySelector(".project-card__icon img")?.getAttribute("src")).toBe(image);
  await view.save();
  expect(update).toHaveBeenCalledExactlyOnceWith("project", { name: "Two Words", projectIcon: image }, 1n);
});

it("drops a stale automatic image, and never starts passive reads for manually configured project cards", async () => {
  const first = Promise.withResolvers<import("@joko/contracts").ProjectArtworkPreview>();
  const old = "data:image/png;base64,QUJD", next = "data:image/png;base64,REVG";
  const artwork = vi.fn<NonNullable<AppController["getProjectArtwork"]>>().mockReturnValueOnce(first.promise)
    .mockResolvedValue({ kind: "local", image: next, source: "icon.png", candidate: false });
  const view = await mountProjectEditor(vi.fn(), { projectNotificationsMuted: false, projectArtworkAvailable: true }, artwork);
  expect(artwork).toHaveBeenCalledExactlyOnceWith("project", 1n, false, expect.anything());
  await view.replaceProject("New", 2n);
  expect(artwork.mock.calls[0]![3].aborted).toBe(true);
  await act(async () => first.resolve({ kind: "local", image: old, source: "old.png", candidate: false }));
  expect(view.host.querySelector(".project-card__icon img")?.getAttribute("src")).toBe(next);
  artwork.mockClear();
  const manual = await mountProjectEditor(vi.fn(), { projectNotificationsMuted: false, projectArtworkAvailable: true, projectIcon: "text:J" }, artwork);
  expect(manual.host.querySelector(".project-card__icon")?.textContent).toBe("J");
  expect(artwork).not.toHaveBeenCalled();
});

const projectReview: ProjectDirectoryReview = { reviewKey: "sha256:" + "f".repeat(64), canAdd: true, runtimeRefreshPending: false,
  directories: [{ serverPath: "/archive", access: Access.READ_ONLY }, { serverPath: "/work", access: Access.READ_WRITE }] };

it("keeps the SSH project editor on the selected Host and requires review of the chosen remote path", async () => {
  const ssh = { hostTargetId: "source", hostId: "builder", workspaceRoot: "/project" };
  const review = { ...projectReview, ssh, directories: [] };
  const local = vi.fn(), update = vi.fn(async () => undefined);
  const list = vi.fn<NonNullable<AppController["listReviewedSshProjectDirectories"]>>(async (_review, path) => path === ""
    ? { path: "/home", parentPath: "/", directories: [{ name: "docs", path: "/home/docs" }], truncated: false }
    : { path, parentPath: "/home", directories: [], truncated: false });
  const view = await mountProjectEditor(update, { projectDirectoryReviewAvailable: true, remoteWorkspace: { kind: "ssh", ...ssh } },
    undefined, async () => review, { listProjectDirectories: local, listReviewedSshProjectDirectories: list });
  await view.edit("Together");
  const dialog = required(view.host.querySelector<HTMLElement>("[role=dialog]"));
  expect(dialog.textContent).toContain("SSH · builder · /project");
  await act(async () => button(dialog, "Add extra directory").click());
  await act(async () => button(dialog, "Browse SSH host").click());
  expect(list).toHaveBeenCalledExactlyOnceWith(review, "", expect.any(AbortSignal));
  await act(async () => button(dialog, "docs").click());
  expect(list).toHaveBeenLastCalledWith(review, "/home/docs", expect.any(AbortSignal));
  await act(async () => button(dialog, "Use this folder").click());
  expect(local).not.toHaveBeenCalled();
  expect(button(dialog, "Save").disabled).toBe(true);
  await act(async () => [...dialog.querySelectorAll<HTMLButtonElement>('[role=checkbox]')].at(-1)!.click());
  await view.save();
  expect(update).toHaveBeenCalledExactlyOnceWith("project", { name: "Together", directoryChange: {
    review, next: [{ serverPath: "/home/docs", access: Access.READ_WRITE }] } }, 1n, expect.any(Function));
});

it("saves ordered project grants, profile and mute in one reviewed operation and reports a pending runtime refresh", async () => {
  const load = vi.fn(async () => projectReview);
  const update = vi.fn<AppController["updateTarget"]>(async (_id, _patch, _revision, report) => report?.(true));
  const view = await mountProjectEditor(update, { projectDirectoryReviewAvailable: true, projectNotificationsMuted: false }, undefined, load);
  await view.edit("Together");
  expect(load).toHaveBeenCalledExactlyOnceWith("project", 1n, expect.any(AbortSignal));
  const dialog = required(view.host.querySelector<HTMLElement>("[role=dialog]"));
  const directories = required(dialog.querySelector<HTMLElement>(".project-creation__directories"));
  expect(directories.textContent).toContain("/archiveRead only");
  await act(async () => required(dialog.querySelector<HTMLButtonElement>('[role="checkbox"]')).click());
  await act(async () => button(directories, "Move down").click());
  expect(button(dialog, "Save").disabled).toBe(true);
  const approve = () => act(async () => [...dialog.querySelectorAll<HTMLButtonElement>('[role=checkbox]')].at(-1)!.click());
  await approve();
  expect(button(dialog, "Save").disabled).toBe(false);
  await act(async () => button(directories, "Add extra directory").click());
  expect(button(dialog, "Save").disabled).toBe(true);
  const path = required(directories.querySelector<HTMLInputElement>("input"));
  await act(async () => { setNativeValue(path, "/outside"); path.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(button(dialog, "Save").disabled).toBe(true);
  await approve();
  await view.save();
  expect(update).toHaveBeenCalledExactlyOnceWith("project", { name: "Together", projectNotificationsMuted: true,
    directoryChange: { review: projectReview, next: [...projectReview.directories].reverse().concat({ serverPath: "/outside", access: Access.READ_WRITE }) }
  }, 1n, expect.any(Function));
  expect(view.host.textContent).toContain("Project saved.");
});

it("re-reads a conflicting grant list at the same target revision, retaining the name and requiring fresh approval to clear it", async () => {
  const latest = { ...projectReview, reviewKey: "sha256:" + "1".repeat(64), canAdd: false,
    directories: [{ serverPath: "/other", access: Access.READ_ONLY }] } as const;
  const load = vi.fn<NonNullable<AppController["getProjectDirectoryReview"]>>().mockResolvedValueOnce(projectReview).mockResolvedValue(latest);
  const update = vi.fn<AppController["updateTarget"]>().mockRejectedValueOnce(new ConnectError("Review again", Code.Aborted))
    .mockResolvedValue(undefined);
  const view = await mountProjectEditor(update, { projectDirectoryReviewAvailable: true }, undefined, load);
  const name = await view.edit("Mine");
  const dialog = required(view.host.querySelector<HTMLElement>("[role=dialog]"));
  const remove = () => act(async () => button(dialog, "Remove").click());
  const approve = () => act(async () => required(dialog.querySelector<HTMLButtonElement>('[role=checkbox]')).click());
  await remove();
  await remove();
  expect(dialog.textContent).toContain("Remove access to all");
  await approve();
  await view.save();
  expect(update).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledTimes(2);
  expect(name.value).toBe("Mine");
  expect(dialog.textContent).toContain("Directory access changed.");
  expect(dialog.textContent).toContain("/other");
  expect(dialog.textContent).not.toContain("/archive");
  expect(dialog.textContent).not.toContain("Add extra directory");
  await remove();
  expect(button(dialog, "Save").disabled).toBe(true);
  await act(async () => button(dialog, "Restore").click());
  expect(dialog.textContent).toContain("/otherRead only");
  await remove(); await approve(); await view.save();
  expect(update.mock.calls[1]).toEqual(["project", { name: "Mine", directoryChange: { review: latest, next: [] } }, 1n, expect.any(Function)]);
});

it("discards a late directory review on cancel, keeps profile-only edits available and can recheck existing runtime access", async () => {
  const result = Promise.withResolvers<ProjectDirectoryReview>();
  const load = vi.fn<NonNullable<AppController["getProjectDirectoryReview"]>>().mockReturnValueOnce(result.promise)
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ...projectReview, runtimeRefreshPending: true });
  const update = vi.fn<AppController["updateTarget"]>().mockResolvedValue(undefined);
  const view = await mountProjectEditor(update, { projectDirectoryReviewAvailable: true }, undefined, load);
  await view.edit("First");
  await act(async () => button(view.host, "Cancel").click());
  expect(load.mock.calls[0]?.[2].aborted).toBe(true);
  await view.edit("Second");
  await act(async () => result.resolve(projectReview));
  expect(view.host.textContent).not.toContain("/archive");
  expect(view.host.textContent).toContain("Could not load directory access");
  expect(button(view.host, "Save").disabled).toBe(false);
  await act(async () => button(view.host, "Retry").click());
  const dialog = required(view.host.querySelector<HTMLElement>("[role=dialog]"));
  await act(async () => required(dialog.querySelector<HTMLButtonElement>('[role=checkbox]')).click());
  await view.save();
  expect(update.mock.calls[0]?.[1].directoryChange?.next).toEqual(projectReview.directories);
});

async function mountProjectEditor(updateTarget: AppController["updateTarget"],
  profile: Pick<TargetView, "projectIcon" | "projectNotificationsMuted" | "projectArtworkAvailable" | "projectDirectoryReviewAvailable" | "remoteWorkspace"> = {},
  getProjectArtwork?: AppController["getProjectArtwork"], getProjectDirectoryReview?: AppController["getProjectDirectoryReview"],
  picker?: Pick<AppController, "listProjectDirectories" | "listReviewedSshProjectDirectories">) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const target: TargetView = { id: "project", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n,
    workspaceName: "Workspace", trusted: true, pinned: false, archived: false, ...profile };
  let snapshot = { ...emptySnapshot(), targets: [target] };
  const refresh = vi.fn(async () => undefined);
  const controller = { state: { connectionState: "connected", activeProfile: { id: "profile", serverId: "node" },
    preferences: DEFAULT_UI_PREFERENCES }, updateTarget, refresh, getProjectArtwork, getProjectDirectoryReview, ...picker } as unknown as AppController;
  const render = () => act(async () => root.render(<ProjectsPage controller={controller} snapshot={snapshot}
    t={(key, values) => translate("en", key, values)} runAction={(_key, action) => { void action(); }}
    onOpenNavigation={() => undefined} prepareSessionRemoval={async () => undefined} />));
  await render();
  const input = () => required(host.querySelector<HTMLInputElement>("[role='dialog'] .field input"));
  return {
    host, refresh, input,
    edit: async (name: string) => {
      await act(async () => button(host, "Edit").click());
      const field = input();
      await act(async () => {
        setNativeValue(field, name);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return field;
    },
    save: () => act(async () => button(host, "Save").click()),
    replaceProject: async (name: string, revision: bigint) => {
      snapshot = { ...snapshot, targets: [{ ...target, name, revision }] };
      await render();
    }
  };
}

it("deletes each selected project task through its lifecycle operation before deleting the empty project", async () => {
  const first = { ...projectTask("first-task"), targetId: "runtime-target" };
  const second = projectTask("second-task");
  const executionOnly = { ...projectTask("execution-only"), projectId: "other-project" };
  const deleteSession = vi.fn(async () => undefined);
  const deleteTarget = vi.fn(async () => undefined);
  const prepareSessionRemoval = vi.fn(async (_sessions: readonly SessionView[]) => ({ clean: 0, dirty: 2, unknown: 0 }));
  const view = await mountProjectDeletion({
    sessions: [first, executionOnly, second],
    deleteSession,
    deleteTarget,
    prepareSessionRemoval
  });

  await chooseProjectTaskDeletion(view.host, prepareSessionRemoval);
  await act(async () => {
    button(required(view.host.querySelector<HTMLElement>("[role='dialog']")), "common.delete").click();
    await view.settled();
  });

  expect(prepareSessionRemoval).toHaveBeenCalledTimes(2);
  expect(prepareSessionRemoval).toHaveBeenLastCalledWith([first, second]);
  expect(deleteSession.mock.calls).toEqual([[first.id, false], [second.id, false]]);
  expect(deleteTarget).toHaveBeenCalledExactlyOnceWith("project", false);
  expect(deleteSession.mock.invocationCallOrder[1]).toBeLessThan(deleteTarget.mock.invocationCallOrder[0]!);
  expect(view.errors).toEqual([]);
});

it("requires a fresh project deletion choice when a dirty task enters a Git operation", async () => {
  const deleteSession = vi.fn(async () => undefined);
  const deleteTarget = vi.fn(async () => undefined);
  let gitOperationCount = 0;
  const prepareSessionRemoval = vi.fn(async () => ({ clean: 0, dirty: 1, gitOperationCount, unknown: 0 }));
  const view = await mountProjectDeletion({ sessions: [projectTask("task")], deleteSession, deleteTarget, prepareSessionRemoval });
  await chooseProjectTaskDeletion(view.host, prepareSessionRemoval);
  gitOperationCount = 1;
  const confirm = async () => act(async () => {
    button(required(view.host.querySelector<HTMLElement>("[role='dialog']")), "common.delete").click();
    await view.settled();
  });
  await confirm();
  expect(deleteSession).not.toHaveBeenCalled();
  expect(deleteTarget).not.toHaveBeenCalled();
  expect(view.host.textContent).toContain("session.deleteGitOperationWarning");
  await confirm();
  expect(deleteSession).toHaveBeenCalledExactlyOnceWith("task", false);
  expect(deleteTarget).toHaveBeenCalledOnce();
});

it("keeps the project when one task lifecycle deletion fails", async () => {
  const first = projectTask("first-task");
  const second = projectTask("second-task");
  const deleteSession = vi.fn(async (sessionId: string) => {
    if (sessionId === second.id) throw new Error("Task cleanup failed");
  });
  const deleteTarget = vi.fn(async () => undefined);
  const prepareSessionRemoval = vi.fn(async () => ({ clean: 2, dirty: 0, unknown: 0 }));
  const view = await mountProjectDeletion({ sessions: [first, second], deleteSession, deleteTarget, prepareSessionRemoval });

  await chooseProjectTaskDeletion(view.host, prepareSessionRemoval);
  await act(async () => {
    button(required(view.host.querySelector<HTMLElement>("[role='dialog']")), "common.delete").click();
    await view.settled();
  });

  expect(deleteSession.mock.calls).toEqual([[first.id, false], [second.id, false]]);
  expect(deleteTarget).not.toHaveBeenCalled();
  expect(view.errors).toEqual([expect.objectContaining({ message: "Task cleanup failed" })]);
});

async function mount(secondProject = false, card?: { locale: "en" | "zh-CN"; archived: boolean }) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  const target: TargetView = { id: "project", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Workspace", trusted: false, pinned: true, archived: card?.archived ?? true };
  let resolvePending!: (value: TargetView | undefined) => void; let reject!: (error: Error) => void;
  const pending = new Promise<TargetView | undefined>((done, fail) => { resolvePending = done; reject = fail; });
  const resolve = (...outcomes: [] | [TargetView | undefined]): void => resolvePending(
    outcomes.length === 0 ? { ...target, archived: false } : outcomes[0]
  );
  const archiveTarget = vi.fn(() => pending);
  const setSidebarOwnerLayout = vi.fn(async () => undefined);
  const task: SessionView = { id: "task", backendId: "backend", targetId: "other", projectId: target.id, name: "Moved task", state: "idle", generation: 0n, pinned: false, archived: false, updatedAt: 1, permissionMode: "ask", planMode: false, fastMode: false };
  let snapshot = { ...emptySnapshot(), targets: [target, ...(secondProject ? [{ ...target, id: "second-project", name: "Second project" }] : [])], sessions: [task, { ...task, id: "moved-out", targetId: target.id, projectId: "other" }] };
  let controller = {
    state: {
      connectionState: "connected", activeProfile: { id: "profile", serverId: "owner" },
      preferences: { ...DEFAULT_UI_PREFERENCES, sidebarOwnerLayouts: { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: ["other"] } } }
    }, archiveTarget, setSidebarOwnerLayout
  } as unknown as AppController;
  let operation: Promise<void> = Promise.resolve();
  const errors: unknown[] = [];
  const render = () => act(async () => root.render(<ProjectsPage controller={controller} snapshot={snapshot} t={(key, values) => card ? translate(card.locale, key, values) : key}
    runAction={(_key, action) => { operation = action().catch((error) => { errors.push(error); }); }} onOpenNavigation={() => undefined}
    prepareSessionRemoval={async (sessions) => ({ clean: sessions.length, dirty: 0, unknown: 0 })} />));
  await render();
  if (target.archived) await act(async () => button(host, card ? translate(card.locale, "nav.archived") : "nav.archived").click());
  return { host, target, archiveTarget, setSidebarOwnerLayout, errors, resolve, reject, settled: () => operation,
    changeOwner: async () => {
      controller = { ...controller, state: { ...controller.state, activeProfile: { ...controller.state.activeProfile!, id: "new-profile", serverId: "new-owner" } } };
      await render();
    },
    changeConnection: async (connectionState: "connected" | "offline") => {
      controller = { ...controller, state: { ...controller.state, connectionState } };
      await render();
    },
    commitArchive: async () => {
      snapshot = { ...snapshot, targets: snapshot.targets.map((project) => project.id === target.id ? { ...project, archived: false } : project) };
      await render();
    },
    unmount: () => act(async () => root.unmount())
  };
}

async function mountProjectDeletion(input: {
  readonly sessions: readonly SessionView[];
  readonly deleteSession: AppController["deleteSession"];
  readonly deleteTarget: AppController["deleteTarget"];
  readonly prepareSessionRemoval: (sessions: readonly SessionView[]) => Promise<{ readonly clean: number; readonly dirty: number; readonly unknown: number }>;
}) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  const target: TargetView = { id: "project", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Workspace", trusted: false, pinned: false, archived: false };
  const snapshot = { ...emptySnapshot(), targets: [target], sessions: input.sessions };
  const controller = {
    state: {
      connectionState: "connected",
      activeProfile: { id: "profile", serverId: "owner" },
      preferences: { ...DEFAULT_UI_PREFERENCES, sidebarOwnerLayouts: {} }
    },
    deleteSession: input.deleteSession,
    deleteTarget: input.deleteTarget
  } as unknown as AppController;
  let operation = Promise.resolve();
  const errors: unknown[] = [];
  await act(async () => root.render(<ProjectsPage
    controller={controller}
    snapshot={snapshot}
    t={(key) => key}
    runAction={(_key, action) => { operation = action().catch((error) => { errors.push(error); }); }}
    onOpenNavigation={() => undefined}
    prepareSessionRemoval={input.prepareSessionRemoval}
  />));
  return { host, errors, settled: () => operation };
}

async function chooseProjectTaskDeletion(
  host: HTMLElement,
  prepareSessionRemoval: ReturnType<typeof vi.fn>
): Promise<void> {
  await act(async () => button(required(host.querySelector<HTMLElement>(".project-card")), "common.delete").click());
  const dialog = required(host.querySelector<HTMLElement>("[role='dialog']"));
  const deleteTasks = required([...dialog.querySelectorAll<HTMLLabelElement>("label")]
    .find((label) => label.textContent?.includes("projects.deleteSessions"))
    ?.querySelector<HTMLInputElement>("input"));
  const confirmation = required(dialog.querySelector<HTMLInputElement>(".field input"));
  await act(async () => {
    deleteTasks.click();
    setNativeValue(confirmation, "Project");
    confirmation.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(prepareSessionRemoval).toHaveBeenCalledOnce());
}

function projectTask(id: string): SessionView {
  return { id, backendId: "backend", targetId: "project", projectId: "project", name: id, state: "idle", generation: 0n, pinned: false, archived: false, updatedAt: 1, permissionMode: "ask", planMode: false, fastMode: false };
}

function setNativeValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected project fixture element.");
  return value;
}

function button(host: HTMLElement, label: string): HTMLButtonElement {
  const result = [...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === label);
  if (result === undefined) throw new Error(`Missing ${label} action.`);
  return result;
}
