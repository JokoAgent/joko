// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppWithController } from "../App.js";
import { currentAppShortcutPlatform } from "../app-shortcuts.js";
import type { AppController, ControllerState } from "../controller.js";
import { translate } from "../i18n.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { emptySnapshot, type AppSnapshot, type ConnectionProfile } from "../model.js";
import { GlobalCommandPalette, type WindowCommands } from "./GlobalCommandPalette.js";
import { paletteDevices, paletteProjects, paletteTasks } from "./command-palette-tasks.js";

const roots: Root[] = [];
beforeAll(async () => {
  await import("./SettingsPage.js");
}, 15_000);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => { root.unmount(); });
  document.body.replaceChildren();
  document.body.className = "";
  window.location.hash = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mac = currentAppShortcutPlatform() === "darwin";

function pressPaletteShortcut(target: EventTarget, code: "KeyK" | "KeyP" = "KeyK"): boolean {
  const event = new KeyboardEvent("keydown", {
    code,
    key: code === "KeyK" ? "K" : "P",
    ctrlKey: !mac,
    metaKey: mac,
    shiftKey: true,
    bubbles: true,
    cancelable: true
  });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function makeStubCommands(overrides: Partial<WindowCommands> = {}): WindowCommands {
  const base: Record<string, (() => void) | string | null | { readonly forTask: () => (() => void) | string | null }> = {
    "new-maker": () => undefined,
    "open-settings": () => undefined,
    "toggle-sidebar": () => undefined,
    "toggle-right-sidebar": () => undefined,
    "toggle-inbox": () => undefined,
    "search-tasks": () => undefined,
    "session-next-attention": () => undefined,
    "session-history-back": "No history",
    "session-history-forward": "No history",
    "open-terminal": { forTask: () => null },
    "toggle-review-tab": { forTask: () => null },
    "open-file-browser": { forTask: () => null },
    "open-browser-tab": { forTask: () => null },
    "switch-split-pane": null,
    "archive-or-complete-task": { forTask: () => null },
    "snooze-task": { forTask: () => null },
    "edit-task-tags": { forTask: () => null },
    "delete-task": { forTask: () => null },
    "toggle-task-pin": { forTask: () => null },
    "rename-task": { forTask: () => "Unavailable" },
    "toggle-task-mute": { forTask: () => null },
    "copy-session-link": { forTask: () => "Unavailable" },
    "fork-task": { forTask: () => null },
    "copy-conversation-markdown": { forTask: () => null },
    "open-task-new-window": { forTask: () => "Unavailable" },
    "focus-composer": { forTask: () => "Unavailable" },
    "open-model-picker": { forTask: () => null },
    "toggle-plan-mode": { forTask: () => null },
    "toggle-fast-mode": { forTask: () => null },
    "increase-reasoning-effort": { forTask: () => null },
    "decrease-reasoning-effort": { forTask: () => null },
    "zoom-in": () => undefined,
    "zoom-out": () => undefined,
    "zoom-reset": () => undefined
  };
  return { ...base, ...overrides } as unknown as WindowCommands;
}

describe("GlobalCommandPalette @ projects, task commands, and settings/files mounting", () => {
  it("opens settings from the commands palette on every platform and shows only a registered accelerator", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    const trigger = document.body.appendChild(document.createElement("button"));
    const open = vi.fn();
    await act(async () => root.render(<GlobalCommandPalette actions={makeStubCommands({ "open-settings": open })} overrides={{}}
      t={(key, values) => translate("en", key, values)} />));
    trigger.focus();
    await act(async () => { expect(pressPaletteShortcut(trigger, "KeyP")).toBe(true); });
    const input = document.querySelector<HTMLInputElement>('.command-palette [role="combobox"]')!;
    await setInputValue(input, "open-settings");
    const option = document.querySelector('[data-command-id="open-settings"][aria-selected="true"]');
    expect(option).not.toBeNull();
    expect(Boolean(option?.querySelector("kbd"))).toBe(mac);
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(open).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".command-palette")).toBeNull();
  });

  it("searches inside the selected project, restores its query and never substitutes another node's namesake", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    const trigger = document.body.appendChild(document.createElement("button"));
    const local = { key: "local-key", profileId: "local", serverId: "s1", remote: false, targetId: "project",
      label: "Engine", description: "Local", workspacePath: "/work/engine", updatedAt: 20 };
    const remote = { ...local, key: "remote-key", profileId: "remote", serverId: "s2", remote: true, description: "Second" };
    const other = { ...local, key: "other-key", targetId: "other", label: "Tools", updatedAt: 30 };
    const task = { key: "remote-task", profileId: remote.profileId, serverId: remote.serverId, remote: true, sessionId: "task",
      generation: 1n, label: "Build", tags: "today", description: "Second", projectKey: remote.key, updatedAt: 15 };
    const namesake = { ...task, key: "local-task", profileId: local.profileId, serverId: local.serverId, remote: false,
      description: "Local", projectKey: local.key };
    const openTask = vi.fn(() => true), openProject = vi.fn(() => true);
    const render = (inbox: boolean, online = true) => act(async () => {
      const projects = online ? [other, local, remote] : [other, local];
      root.render(<GlobalCommandPalette actions={makeStubCommands()} overrides={{}} t={(key, values) => translate("en", key, values)}
        tasks={{ list: () => [namesake, task], contains: key => key === namesake.key || online && key === task.key, open: openTask }}
        projects={{ inbox, list: () => projects, contains: key => projects.some(project => project.key === key), open: openProject }} />);
    });
    const input = () => document.querySelector<HTMLInputElement>('.command-palette [role="combobox"]')!;
    const chosen = () => document.querySelector<HTMLElement>('.command-palette [aria-selected="true"]');
    const press = async (key: string, extra: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra });
      await act(async () => { input().dispatchEvent(event); });
      return event.defaultPrevented;
    };
    await render(false);
    trigger.focus();
    await act(async () => { expect(pressPaletteShortcut(trigger)).toBe(true); });
    await setInputValue(input(), "@engine");
    expect(chosen()?.textContent).toContain("Local");
    await press("ArrowDown");
    expect(chosen()?.textContent).toContain("Second");
    input().setSelectionRange(0, 0);
    expect(await press("ArrowRight")).toBe(false);
    expect(await press("ArrowRight", { isComposing: true })).toBe(false);
    expect(await press("Tab")).toBe(true);
    expect(input().placeholder).toContain("Engine");
    expect(input().value).toBe("");
    expect(document.querySelectorAll('.command-palette [role="option"]')).toHaveLength(1);
    expect(chosen()?.textContent).toContain("Second");
    await setInputValue(input(), ">new");
    expect(chosen()).toBeNull();
    expect(await press("Backspace")).toBe(false);
    expect(await press("Tab", { shiftKey: true })).toBe(true);
    expect(input().value).toBe("@engine");
    expect(chosen()?.textContent).toContain("Second");
    input().setSelectionRange(7, 7);
    expect(await press("ArrowRight")).toBe(true);
    expect(await press("Backspace")).toBe(true);
    await render(true);
    await press("Enter");
    expect(chosen()?.textContent).toContain("Second");
    await render(true, false);
    expect(document.querySelectorAll('.command-palette [role="option"]')).toHaveLength(0);
    await press("Enter");
    expect(openTask).not.toHaveBeenCalled();
    await press("ArrowLeft");
    expect(input().value).toBe("@engine");
    expect(chosen()).toBeNull();
    await press("ArrowDown");
    await press("Enter");
    await setInputValue(input(), "today");
    await press("Enter");
    expect(openTask).toHaveBeenCalledExactlyOnceWith(namesake, expect.any(Function));
    expect(openProject).not.toHaveBeenCalled();
  });

  it("filters projects with @ prefix, executes task commands when active, and omits null task commands", async () => {
    const openTerminal = vi.fn();
    const openProject = vi.fn(() => true);
    const projectAlpha = {
      key: "proj-alpha", profileId: "p1", serverId: "s1", remote: false, targetId: "t-alpha",
      label: "Alpha Engine", description: "Local · /work/alpha", workspacePath: "/work/alpha",
      latestSessionId: "sess-alpha", latestSessionGeneration: 1n, updatedAt: 100
    };
    const projectBeta = {
      key: "proj-beta", profileId: "p1", serverId: "s1", remote: false, targetId: "t-beta",
      label: "Beta Docs", description: "Local · /work/beta", workspacePath: "/work/beta",
      updatedAt: 50
    };
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const trigger = document.body.appendChild(document.createElement("button"));
    trigger.focus();

    let listedProjects: readonly (typeof projectAlpha | typeof projectBeta)[] = [];
    const render = () => act(async () => root.render(
      <GlobalCommandPalette
        overrides={{}}
        t={(key, values) => translate("en", key, values)}
        actions={makeStubCommands({ "open-terminal": { forTask: () => openTerminal } })}
        tasks={{ list: () => [], contains: () => false, open: () => false }}
        projects={{
          list: () => listedProjects,
          contains: key => listedProjects.some(project => project.key === key),
          open: openProject
        }}
      />
    ));

    await render();
    await act(async () => { expect(pressPaletteShortcut(trigger, "KeyK")).toBe(true); });
    const dialog = () => document.querySelector<HTMLElement>('.command-palette[role="dialog"]');
    const input = () => dialog()!.querySelector<HTMLInputElement>('[role="combobox"]')!;

    // The Settings route can open the palette before its project directory arrives.
    await setInputValue(input(), "@alpha");
    expect(dialog()!.querySelectorAll('[role="option"]')).toHaveLength(0);
    listedProjects = [projectAlpha, projectBeta];
    await render();
    const projectOptions = [...dialog()!.querySelectorAll<HTMLButtonElement>("[data-project-option]")];
    expect(projectOptions).toHaveLength(1);
    expect(projectOptions[0]!.textContent).toContain("Alpha Engine");
    expect(projectOptions[0]!.getAttribute("aria-selected")).toBe("true");
    expect(dialog()!.querySelectorAll("[data-command-id]")).toHaveLength(0);
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    });
    expect(openProject).toHaveBeenCalledExactlyOnceWith(projectAlpha, expect.any(Function));
    expect(dialog()).toBeNull();

    // 2. `>` commands mode exposes open-terminal when provided and omits null task commands like toggle-review-tab.
    trigger.focus();
    await act(async () => { expect(pressPaletteShortcut(trigger, "KeyK")).toBe(true); });
    await setInputValue(input(), ">terminal");
    const terminalOption = dialog()!.querySelector<HTMLButtonElement>('[data-command-id="open-terminal"]');
    expect(terminalOption).not.toBeNull();
    expect(dialog()!.querySelector('[data-command-id="toggle-review-tab"]')).toBeNull();
    await act(async () => { terminalOption!.click(); });
    expect(openTerminal).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    trigger.remove();
  });

  it("counts matches before truncation, filters projects and tasks by exact device and never reuses a removed choice", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    const trigger = document.body.appendChild(document.createElement("button"));
    const open = vi.fn(() => true);
    const primary = { ctrlKey: !mac, metaKey: mac };
    const dialog = () => document.querySelector<HTMLElement>(".command-palette")!;
    const input = () => dialog().querySelector<HTMLInputElement>('[role="combobox"]')!;
    const status = (value: string) => dialog().querySelector<HTMLButtonElement>('[data-task-status="' + value + '"]')!;
    const press = async (key: string, extra: KeyboardEventInit = {}) => {
      await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })); });
    };
    const menu = () => dialog().querySelectorAll<HTMLButtonElement>('.command-palette__device [role="option"]');
    const render = (second = "private-remote") => act(async () => {
      const devices = ["private-local", second, "private-offline"].map((key, index) => ({
        key, name: "Machine", offline: index === 2
      }));
      const projects = devices.slice(0, 2).map(({ key }, i) => ({ key: key + "-project", profileId: "p" + i, serverId: "s" + i,
        remote: i === 1, targetId: "engine", label: "Engine", description: i ? "Second" : "First", updatedAt: 100,
        workspacePath: "/engine", deviceKey: key }));
      const tasks = projects.flatMap(({ key, ...project }, i) => Array.from({ length: i ? 2 : 15 }, (_, j) => ({
        ...project, projectKey: key, key: key + j, sessionId: String(j), label: "Milestone " + j, generation: 1n,
        tags: "", archived: j === 0
      })));
      root.render(<GlobalCommandPalette actions={makeStubCommands()} overrides={{}} t={(key, values) => translate("en", key, values)}
        tasks={{ devices: () => devices, list: () => tasks, contains: key => tasks.some(task => task.key === key), open }}
        projects={{ inbox: false, list: () => projects, contains: key => projects.some(project => project.key === key), open }} />);
    });
    await render();
    trigger.focus();
    await act(async () => { expect(pressPaletteShortcut(trigger)).toBe(true); });
    await setInputValue(input(), "Milestone");
    expect(dialog().querySelectorAll("[data-task-option]")).toHaveLength(12);
    expect(["active", "archived", "all"].map(value => status(value).querySelector("small")?.textContent)).toEqual(["15", "2", "17"]);
    await press("ArrowRight", { ...primary, isComposing: true });
    expect(status("active").getAttribute("aria-pressed")).toBe("true");
    await press("ArrowRight", primary);
    expect(dialog().querySelectorAll("[data-task-option]")).toHaveLength(2);
    expect(dialog().querySelector("[data-command-id], [data-project-option]")).toBeNull();
    await press("ArrowRight", primary);
    await press("ArrowRight", primary);
    expect([...menu()].map(item => item.querySelector("small")?.textContent)).toEqual(["17", "15", "2", "0"]);
    expect(menu()[3]?.textContent).toContain(translate("en", "scheduler.deviceOffline"));
    expect(dialog().outerHTML).not.toContain("private-");
    await press("Escape");
    expect(menu()).toHaveLength(0);
    await press("ArrowRight", primary);
    await press("ArrowDown");
    await press("ArrowDown");
    await press("Enter");
    expect(dialog().querySelectorAll("[data-task-option]")).toHaveLength(2);
    expect(dialog().textContent).not.toContain("First");
    await setInputValue(input(), "@Engine");
    expect(dialog().querySelector("[data-task-status]")).toBeNull();
    expect(dialog().querySelectorAll("[data-project-option]")).toHaveLength(1);
    expect(dialog().querySelector("[data-project-option]")?.textContent).toContain("Second");
    await press("ArrowLeft", primary);
    expect([...menu()].map(item => item.querySelector("small")?.textContent)).toEqual(["2", "1", "1", "0"]);
    await render("private-replacement");
    await press("Enter");
    expect(open).not.toHaveBeenCalled();
    await press("Escape");
    expect(dialog().querySelector("[data-project-option]")).toBeNull();
    await setInputValue(input(), "Milestone");
    expect(dialog().querySelector("[data-task-option]")).toBeNull();
    await press("Enter");
    expect(open).not.toHaveBeenCalled();
    await setInputValue(input(), ">");
    expect(dialog().querySelector(".command-palette__filters")).toBeNull();
    await press("Escape");
    trigger.focus();
    await act(async () => { expect(pressPaletteShortcut(trigger)).toBe(true); });
    expect(status("active").getAttribute("aria-pressed")).toBe("true");
    await act(async () => { status("archived").click(); });
    await press("Enter");
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ deviceKey: "private-local", archived: true }), expect.any(Function));
  });

  it("mounts the mixed palette with tasks and @ projects on Settings and Files routes", async () => {
    const profile: ConnectionProfile = {
      id: "profile-local", serverId: "server-local", deviceId: "device-local",
      name: "Local", origin: "http://127.0.0.1:4100"
    };
    const snapshot: AppSnapshot = {
      ...emptySnapshot(),
      generation: 2n,
      revision: 4n,
      targets: [
        { id: "target-a", backendId: "b1", name: "Joko Core", workspaceId: "ws-a", workspaceName: "joko", revision: 1n, trusted: true, pinned: false, archived: false },
        { id: "target-archived", backendId: "b1", name: "Archived Proj", workspaceId: "ws-z", workspaceName: "old", revision: 1n, trusted: true, pinned: false, archived: true }
      ],
      workspaces: [
        { id: "ws-a", targetId: "target-a", name: "joko", kind: "userProject", serverPath: "/repo/joko", trusted: true, dirty: false, entries: [] },
        { id: "isolated", targetId: "target-a", name: "Task", kind: "userProject", serverPath: "/checkouts/task", trusted: true, dirty: false, entries: [] }
      ],
      sessions: [
        {
          id: "sess-1", backendId: "b1", targetId: "target-a", projectId: "target-a", name: "Refactor Palette",
          state: "idle", generation: 3n, pinned: false, archived: false, updatedAt: 200,
          fastMode: false, planMode: false, permissionMode: "ask"
        }
      ]
    };

    const makeController = (route: ControllerState["route"]) => {
      const navigate = vi.fn();
      const state: ControllerState = {
        ready: true,
        connectionState: "connected",
        connectionGeneration: 5,
        profiles: [profile],
        activeProfile: profile,
        discoveredNodes: [],
        discoveryState: "ready",
        managedOrchestratorStatus: undefined,
        automaticConnectionAvailable: true,
        snapshot,
        route,
        navigationRevision: 1,
        preferences: { ...DEFAULT_UI_PREFERENCES, locale: "en", machineSelection: "all" },
        systemLocale: "en",
        effectiveLocale: "en",
        extensionNotifications: [],
        machineCaches: [],
        machinePresenceByProfile: { [profile.id]: "current" }
      };
      const controller = {
        state,
        navigate,
        refreshDiscoveredNodes: vi.fn(async () => undefined),
        disconnect: vi.fn(async () => undefined),
        retryManagedOrchestrator: vi.fn(async () => undefined),
        listSkills: vi.fn(async () => ({ revision: 1n, skills: [] })),
        partnerGroupApi: vi.fn(() => undefined),
        listPartners: vi.fn(async () => ({ partners: [], directory: { revision: 1n, activeCount: 0, archivedCount: 0, errorCount: 0, updatedAt: 0, templates: [] } })),
        getTaskHistoryMaintenanceSupport: vi.fn(async () => ({ supported: false })),
        setNavigationOpen: vi.fn(async () => undefined),
        setNavigationLayout: vi.fn(async () => undefined),
        changeWindowZoom: vi.fn(async () => 1),
        readWorkspaceDirectory: vi.fn(async () => ({ entries: [], revision: "1" })),
        listWorkspaceChanges: vi.fn(async () => ({ changes: [], revision: "1" }))
      } as unknown as AppController;
      return { controller, navigate };
    };

    // Verify paletteProjects excludes archived projects.
    const settingsCase = makeController({ kind: "settings" });
    expect(paletteProjects(settingsCase.controller.state).map(p => p.label)).toEqual(["Joko Core"]);
    expect(paletteProjects(settingsCase.controller.state).map(p => p.workspacePath)).toEqual(["/repo/joko"]);
    expect(paletteTasks(settingsCase.controller.state, (_, source) => source.sessions).map(t => t.workspacePath)).toEqual(["/repo/joko"]);

    const current = settingsCase.controller.state;
    const remote = { ...profile, id: "remote", serverId: "remote-server", name: "Remote" };
    const paired = { ...current, profiles: [profile, remote] };
    expect(paletteDevices(paired).map(item => [item.name, item.offline])).toEqual([["Local", false], ["Remote", true]]);
    for (const presence of ["identityMismatch", "accessDenied"] as const) {
      expect(paletteDevices({ ...paired, machinePresenceByProfile: { ...paired.machinePresenceByProfile, remote: presence } })
        .map(item => item.name)).toEqual(["Local"]);
    }
    const task = snapshot.sessions[0]!;
    const completed = { ...task, id: "handled", inboxCompletion: { handledAt: 123, showCompleted: true, keepOpen: false, retentionKey: "a" } };
    const sessions = [task, { ...task, id: "archived", archived: true }, completed,
      { ...completed, id: "reopened", inboxCompletion: { ...completed.inboxCompletion, keepOpen: true, showCompleted: false } },
      { ...task, id: "worker", collaborationWorker: true, archived: true },
      { ...task, id: "released", pairedWorkerOrigin: { released: true, leadTitle: "Lead", deviceName: "D" } }];
    const projectTasks = (inbox: boolean) => paletteTasks({ ...current, snapshot: { ...snapshot, sessions },
      preferences: { ...current.preferences, sidebarDisplayPreferences: { ...current.preferences.sidebarDisplayPreferences,
        listMode: inbox ? "inbox" : "tasks" } } }, (_, source) => source.sessions);
    expect(projectTasks(false).find(item => item.sessionId === "handled")?.archived).toBe(false);
    expect(Object.fromEntries(projectTasks(true).map(item => [item.sessionId, item.archived]))).toEqual({
      "sess-1": false, archived: true, handled: true, reopened: false
    });

    // 1. Settings route mounts the mixed palette and jumps via `@` project selection.
    const c1 = document.body.appendChild(document.createElement("div"));
    const r1 = createRoot(c1);
    roots.push(r1);
    await import("./SettingsPage.js");
    await act(async () => r1.render(createElement(AppWithController, { controller: settingsCase.controller })));
    const skip1 = c1.querySelector<HTMLAnchorElement>(".skip-link")!;
    skip1.focus();
    await act(async () => { expect(pressPaletteShortcut(skip1, "KeyK")).toBe(true); });
    const dialog1 = document.querySelector<HTMLElement>('.command-palette[role="dialog"]');
    expect(dialog1).not.toBeNull();
    expect(dialog1!.querySelector('[data-task-option]')?.textContent).toContain("Refactor Palette");
    const input1 = dialog1!.querySelector<HTMLInputElement>('[role="combobox"]')!;
    await setInputValue(input1, "@Joko");
    const projBtn1 = dialog1!.querySelector<HTMLButtonElement>("[data-project-option]")!;
    expect(projBtn1.textContent).toContain("Joko Core");
    await act(async () => { input1.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    await setInputValue(input1, "/repo/joko");
    expect(dialog1!.querySelector('[data-task-option]')?.textContent).toContain("Refactor Palette");
    await act(async () => { dialog1!.querySelector<HTMLButtonElement>('[aria-label="Back to project results"]')!.click(); });
    expect(input1.value).toBe("@Joko");
    await act(async () => { dialog1!.querySelector<HTMLButtonElement>("[data-project-option]")!.click(); });
    expect(settingsCase.navigate).toHaveBeenCalledWith(
      { kind: "session", sessionId: "sess-1", openAtLatest: true },
      expect.objectContaining({ isCurrent: expect.any(Function) })
    );
    await act(async () => r1.unmount());
    roots.splice(roots.indexOf(r1), 1);
    c1.remove();

    // 2. Files route mounts the mixed palette and jumps to a task cleanly.
    const filesCase = makeController({ kind: "files", sessionId: "sess-1" });
    const c2 = document.body.appendChild(document.createElement("div"));
    const r2 = createRoot(c2);
    roots.push(r2);
    await act(async () => r2.render(createElement(AppWithController, { controller: filesCase.controller })));
    const skip2 = c2.querySelector<HTMLAnchorElement>(".skip-link")!;
    skip2.focus();
    await act(async () => { expect(pressPaletteShortcut(skip2, "KeyK")).toBe(true); });
    const dialog2 = document.querySelector<HTMLElement>('.command-palette[role="dialog"]');
    expect(dialog2).not.toBeNull();
    const taskBtn2 = dialog2!.querySelector<HTMLButtonElement>("[data-task-option]")!;
    expect(taskBtn2.textContent).toContain("Refactor Palette");
    await act(async () => { taskBtn2.click(); });
    await vi.waitFor(() => expect(filesCase.navigate).toHaveBeenCalledWith({
      kind: "session", sessionId: "sess-1", openAtLatest: true
    }));
  });
});
