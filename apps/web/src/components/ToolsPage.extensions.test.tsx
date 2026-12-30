// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { ExtensionTaskPreferencesSchema, ExtensionTaskServiceGetPreferencesResponseSchema, ExtensionTaskServiceListBackgroundTasksResponseSchema,
  ExtensionTaskServiceRetryWriteAccessResponseSchema, PermissionMode } from "@joko/contracts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { plainTextToComposerDocument } from "../composer-quote-document.js";
import { serializeExtensionSuggestionOwner } from "../extension-suggestion-handoff.js";
import { translate } from "../i18n.js";
import { pendingExtensionSuggestionContext } from "../new-session-suggestion-context.js";
import {
  emptySnapshot,
  type AppSnapshot,
  type BackendView,
  type ExtensionCatalogEntryView,
  type ExtensionCatalogView,
  type ExtensionPackageExportJobView,
  type ExtensionPackageExportPreviewView,
  type ExtensionPackagePreviewView,
  type NewSessionLocalDraft,
  type ExtensionSourceCatalogView,
  type ExtensionTaskApi,
  type InteractionView,
  type PendingExtensionSuggestionView,
  type ResourceView
} from "../model.js";
import { ToolsPage } from "./ToolsPage.js";
import { drainInspectorExtensionRequests, INSPECTOR_EXTENSION_OPEN_EVENT } from "./inspector-layout.js";

const roots: Root[] = [];

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "jokoDesktop");
  vi.restoreAllMocks();
});

describe("Extension catalog interactions", () => {
  it("orders the installed directory by package activity, natural name and origin independently of suggestion use", async () => {
    const extension = readyExtension();
    const entries = [
      { ...extension, name: "First added", addedAt: 1, recentIndex: 0 },
      { ...extension, id: "extension_" + "b".repeat(32), name: "Tools 10", addedAt: 100 },
      { ...extension, id: "extension_" + "c".repeat(32), name: "Tools 2", addedAt: 100, source: "market" as const },
      { ...extension, id: "extension_" + "d".repeat(32), name: "tools 2", addedAt: 100 },
      { ...extension, id: "extension_" + "e".repeat(32), name: "Updated", addedAt: 2, packageUpdatedAt: 101 }
    ];
    const { container } = await renderExtensions({ extension, controller: {
      listExtensions: async () => ({ ...catalog(extension), extensions: entries }),
      getExtension: async () => catalog(extension)
    } });
    expect(Array.from(container.querySelectorAll(".extension-card strong"), item => item.textContent))
      .toEqual(["Updated", "tools 2", "Tools 2", "Tools 10", "First added"]);
  });

  it("refreshes local usage after a failed detail read and clears only the confirmed history", async () => {
    const extension = readyExtension();
    const lastUsedAt = Date.UTC(2026, 0, 1);
    let usage: NonNullable<ExtensionCatalogEntryView["usage"]> = { historyGeneration: 3n, callsLast7Days: 2n, lastUsedAt };
    const getExtension = vi.fn(async () => catalog({ ...extension, usage }));
    const clearExtensionUsage = vi.fn(async () => { usage = { historyGeneration: 4n, callsLast7Days: 0n }; });
    const view = await renderExtensions({ extension, controller: { listExtensions: async () => catalog(extension), getExtension, clearExtensionUsage } });
    const summary = () => view.container.querySelector<HTMLElement>('section[aria-label="Local usage"]')!;
    expect(summary().querySelector("time")?.dateTime).toBe(new Date(lastUsedAt).toISOString());
    expect(summary().textContent).toContain("Calls in the last 7 days2");

    getExtension.mockRejectedValueOnce(new Error("Usage read failed"));
    await act(async () => buttonWithText(summary(), "Refresh").click());
    await settle();
    expect(view.container.textContent).toContain("Usage read failed");
    await act(async () => buttonWithText(view.container, "Retry").click());
    await settle();
    await act(async () => buttonWithText(summary(), "Clear usage history").click());
    const cancelDialog = requiredDialog();
    expect(cancelDialog.textContent).toContain(`Clear usage history for ${extension.name}?`);
    await act(async () => buttonWithText(cancelDialog, "Cancel").click());
    expect(clearExtensionUsage).not.toHaveBeenCalled();

    await act(async () => buttonWithText(summary(), "Clear usage history").click());
    await act(async () => buttonWithText(requiredDialog(), "Clear usage history").click());
    await settleMany();
    expect(clearExtensionUsage).toHaveBeenCalledExactlyOnceWith(extension.id, extension.revision, 3n);
    expect(summary().textContent).toContain("Never used");
    expect(summary().textContent).toContain("Calls in the last 7 days0");
    expect(view.actionErrors).toEqual([]);
  });

  it("keeps plugin permission recovery open on its own live interaction event", async () => {
    const extension = readyExtension();
    const preferences = create(ExtensionTaskPreferencesSchema, { extensionId: extension.id, revision: { value: 1n }, showPreferences: true,
      tasksAvailable: true, permissionMode: PermissionMode.ASK, writeRequests: [{ taskId: "task-write", title: "Draft", mode: PermissionMode.AUTO }] });
    let retrySignal!: AbortSignal;
    let finish!: () => void;
    const getExtension = vi.fn(async () => catalog(extension));
    const getPreferences = vi.fn(async () => create(ExtensionTaskServiceGetPreferencesResponseSchema, { preferences }));
    const taskApi: ExtensionTaskApi = {
      getPreferences,
      setImBinding: vi.fn(), setInferenceConcurrency: vi.fn(),
      reviewImPermission: vi.fn(),
      updatePreferences: vi.fn(),
      listBackgroundTasks: async () => create(ExtensionTaskServiceListBackgroundTasksResponseSchema),
      revealTask: vi.fn(),
      retryWriteAccess: async (_request, options) => {
        retrySignal = options!.signal!;
        await new Promise<void>((resolve) => { finish = resolve; });
        return create(ExtensionTaskServiceRetryWriteAccessResponseSchema, { granted: true, preferences: { ...preferences, permissionMode: PermissionMode.AUTO, writeRequests: [] } });
      }
    };
    const view = await renderExtensions({ extension, controller: {
      listExtensions: async () => catalog(extension), getExtension,
      extensionTaskApi: () => taskApi
    } });
    const retry = buttonWithText(view.container, translate("en", "extensions.tasks.retryPermission"));
    const save = buttonWithText(view.container, translate("en", "common.save"));
    await act(async () => retry.click());
    expect(save.disabled).toBe(true);
    const approval: InteractionView = { id: "extension-write-live", sessionId: "task-write", generation: 1n, kind: "permission",
      title: "Approve plugin task writes", message: "Allow edits for this task", createdAt: 1, fields: [], planSteps: [],
      options: [{ id: "1", label: "Allow once" }, { id: "4", label: "Deny once" }],
      permissionSubject: { kind: "customTool", toolId: "plugin_managed_task", displayName: "Plugin task", arguments: [] } };
    const snapshot = { ...view.snapshot, interactions: [
      { ...approval, id: "other-task", sessionId: "another-task", title: "Unrelated approval" }, approval
    ] };
    const state = view.controller.state;
    await view.rerenderController({ ...view.controller, state: { ...state, snapshot } }, snapshot);
    expect(retrySignal.aborted).toBe(false);
    expect(getExtension).toHaveBeenCalledOnce();
    expect(getPreferences).toHaveBeenCalledOnce();
    expect(view.container.querySelector('[aria-label="Approve plugin task writes"]')).not.toBeNull();
    expect(view.container.textContent).not.toContain("Unrelated approval");
    await act(async () => finish());
    expect(save.disabled).toBe(false);
    expect([...view.container.querySelectorAll("select")].find(select => select.textContent?.includes(translate("en", "extensions.tasks.ask")))?.value).toBe(String(PermissionMode.AUTO));
    expect(view.container.querySelector('[aria-label="Approve plugin task writes"]')).toBeNull();
  });

  it("uses the selected project's revision without changing global plugin availability", async () => {
    const extension = readyExtension(), project = { id: "a".repeat(64), name: "Project A", path: "/projects/a" };
    let state = { project, revision: 3n, disabledExtensionIds: [] as string[] };
    const setExtensionEnabled = vi.fn(async (_id: string, enabled: boolean) => { state = { ...state, revision: 4n, disabledExtensionIds: enabled ? [] : [extension.id] }; });
    const { container } = await renderExtensions({ extension, resources: [managedResource("resource-1")], controller: {
      listExtensions: vi.fn(async () => catalog(extension)), getExtension: vi.fn(async () => catalog(extension)),
      listExtensionProjects: vi.fn(async () => [project]), getExtensionProjectState: vi.fn(async () => state), setExtensionEnabled
    } });
    await settleMany();
    const select = [...container.querySelectorAll<HTMLSelectElement>("select")].find(select => [...select.options].some(option => option.value === project.id))!;
    await act(async () => { select.value = project.id; select.dispatchEvent(new Event("change", { bubbles: true })); }); await settleMany();
    const checkbox = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.closest("label")?.textContent?.includes("Available in this project"))!;
    expect(checkbox.checked).toBe(true);
    await act(async () => checkbox.click()); await settleMany();
    expect(setExtensionEnabled).toHaveBeenCalledWith(extension.id, false, extension.revision, { project, revision: 3n, disabledExtensionIds: [] });
    expect(checkbox.checked).toBe(false);
    expect(buttonWithText(container, "Use").disabled).toBe(true);
    await act(async () => { select.value = "global"; select.dispatchEvent(new Event("change", { bubbles: true })); }); await settleMany();
    const global = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.closest("label")?.textContent?.includes("Make this extension available"))!;
    expect(global.checked).toBe(true);
  });

  it("keeps a failed project selected and blocks its toggle instead of writing globally", async () => {
    const extension = readyExtension(), project = { id: "b".repeat(64), name: "Project B", path: "/projects/b" };
    const setExtensionEnabled = vi.fn();
    const { container } = await renderExtensions({ extension, resources: [managedResource("resource-1")], controller: {
      listExtensions: vi.fn(async () => catalog(extension)), getExtension: vi.fn(async () => catalog(extension)), listExtensionProjects: vi.fn(async () => [project]),
      getExtensionProjectState: vi.fn(async () => { throw new Error("Project settings unavailable"); }), setExtensionEnabled
    } });
    await settleMany();
    const select = [...container.querySelectorAll<HTMLSelectElement>("select")].find(select => [...select.options].some(option => option.value === project.id))!;
    await act(async () => { select.value = project.id; select.dispatchEvent(new Event("change", { bubbles: true })); }); await settleMany();
    expect(select.value).toBe(project.id); expect(container.textContent).toContain("Project settings unavailable");
    const checkbox = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.closest("label")?.textContent?.includes("Available in this project"))!;
    expect(checkbox.disabled).toBe(true); expect(setExtensionEnabled).not.toHaveBeenCalled();
  });
  it("opens the built-in creator in the retained ordinary task draft without inventing a model", async () => {
    const original: NewSessionLocalDraft = { selection: { kind: "unselected" }, nativeStart: { kind: "fresh" },
      providerId: "", modelId: "", fastMode: false, permissionMode: "ask", planMode: false,
      text: "Build a timer", editorDocument: plainTextToComposerDocument("Build a timer"), mentions: [], attachments: [] };
    const extension = readyExtension(), saveNewSessionDraft = vi.fn(async (_draft: NewSessionLocalDraft) => undefined), navigate = vi.fn();
    const { container } = await renderExtensions({ extension, controller: {
      listExtensions: vi.fn(async () => catalog(extension)), getExtension: vi.fn(async () => catalog(extension)),
      readNewSessionDraft: vi.fn(async () => original), saveNewSessionDraft, navigate
    } });
    await act(async () => buttonWithText(container, "Create plugin").click()); await settle();
    expect(saveNewSessionDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      selection: { kind: "unselected" }, providerId: "", modelId: "", text: "/joko-plugin-creator Build a timer", builtinSkillIntent: "plugin_creator"
    }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "newSession" });
    expect(saveNewSessionDraft.mock.invocationCallOrder[0]).toBeLessThan(navigate.mock.invocationCallOrder[0]!);
  });

  it("retires creator entry when the original connection changes while its draft is loading", async () => {
    let resolveDraft!: (draft: undefined) => void;
    const pending = new Promise<undefined>(resolve => { resolveDraft = resolve; });
    const extension = readyExtension(), saveNewSessionDraft = vi.fn(async () => undefined), navigate = vi.fn();
    const view = await renderExtensions({ extension, controller: {
      listExtensions: vi.fn(async () => catalog(extension)), getExtension: vi.fn(async () => catalog(extension)),
      readNewSessionDraft: vi.fn(() => pending), saveNewSessionDraft, navigate
    } });
    await act(async () => buttonWithText(view.container, "Create plugin").click());
    await view.rerenderController({ ...view.controller, state: { ...view.controller.state, connectionGeneration: 5 } });
    await act(async () => resolveDraft(undefined)); await settle();
    expect(saveNewSessionDraft).not.toHaveBeenCalled(); expect(navigate).not.toHaveBeenCalled();
    expect(view.actionErrors).toHaveLength(1);
  });

  it("delivers a ready declared main view and its window placement to the original Inspector owner", async () => {
    const extension = { ...readyExtension(), mainView: { title: "Review view", icon: "layout" as const } };
    const view = catalog(extension);
    const owner = JSON.stringify(["profile", "server", "http://node", null]);
    const requests: unknown[] = [], accept = vi.fn();
    const observe = (event: Event): void => { requests.push((event as CustomEvent<unknown>).detail); };
    window.addEventListener(INSPECTOR_EXTENSION_OPEN_EVENT, observe);
    try {
      const { container } = await renderExtensions({
        extension,
        controller: {
          listExtensions: vi.fn(async () => view),
          getExtension: vi.fn(async () => view)
        }
      });

      await act(async () => buttonWithText(container, "Open view").click());
      expect(requests).toEqual([{ extensionId: extension.id, owner, mode: undefined, id: expect.any(Number) }]);
      drainInspectorExtensionRequests("another-node-owner", accept);
      expect(accept).not.toHaveBeenCalled();
      drainInspectorExtensionRequests(owner, accept);
      expect(accept).toHaveBeenCalledExactlyOnceWith(extension.id, undefined);

      await act(async () => buttonWithText(container, "Open in new window").click());
      await settle();
      expect(requests).toEqual([
        { extensionId: extension.id, owner, mode: undefined, id: expect.any(Number) },
        { extensionId: extension.id, owner, mode: "window", id: expect.any(Number) }
      ]);
      drainInspectorExtensionRequests(owner, accept);
      expect(accept.mock.calls).toEqual([[extension.id, undefined], [extension.id, "window"]]);
      drainInspectorExtensionRequests(owner, accept);
      expect(accept).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(INSPECTOR_EXTENSION_OPEN_EVENT, observe);
      drainInspectorExtensionRequests(owner, () => undefined);
    }
  });

  it("filters by category, rotates available recommendations and falls back when an icon fails", async () => {
    const iconUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQYlWNQCu34jw8zjAwFAGmXf4FXBlnTAAAAAElFTkSuQmCC";
    const entries = Array.from({ length: 4 }, (_, index) => ({
      ...sourceExtension(), id: "listing-" + index, name: "Listing " + index, iconUrl,
      marketCategory: index === 3 ? "Mail" : "Tools",
      recommendations: [{ id: "review", label: "Review", prompt: "Review my recent work." }]
    }));
    const installed = { ...readyExtension(), name: "Already installed", recommendations: entries[0]!.recommendations };
    const extension = entries[0]!;
    const { container } = await renderExtensions({ extension, controller: {
      listExtensions: vi.fn(async () => ({ ...catalog(extension), extensions: [...entries, installed] })),
      getExtension: vi.fn(async () => catalog(extension))
    } });
    await act(async () => buttonWithText(container, "Catalog").click());
    await settle();
    const slots = () => container.querySelector('[aria-label="Recommended plugins"]')!;
    expect(slots().textContent).toContain("Listing 0");
    expect(slots().textContent).not.toContain("Already installed");
    expect(slots().textContent).not.toContain("Listing 3");
    await act(async () => buttonWithText(slots(), "Show other recommendations").click());
    expect(slots().textContent).toContain("Listing 3");
    await act(async () => container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Plugin category"]')!.click());
    const mail = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.trim() === "Mail");
    await act(async () => mail!.click());
    expect(container.querySelectorAll(".extension-card")).toHaveLength(1);
    expect(container.querySelector(".extension-card")?.textContent).toContain("Listing 3");
    const image = container.querySelector<HTMLImageElement>(".extension-card__icon img")!;
    expect(image.getAttribute("src")).toBe(iconUrl);
    await act(async () => { image.dispatchEvent(new Event("error")); });
    expect(container.querySelector(".extension-card__icon svg")).not.toBeNull();
  });

  it("shows a Source main-view declaration without allowing it to open before installation", async () => {
    const extension = { ...sourceExtension(), mainView: { title: "Catalog preview", icon: "globe" as const } };
    const view = catalog(extension);
    const { container } = await renderExtensions({
      extension,
      controller: {
        listExtensions: vi.fn(async () => view),
        getExtension: vi.fn(async () => view)
      }
    });

    expect(buttonWithText(container, "Open view").disabled).toBe(true);
    expect(buttonWithText(container, "Open in new window").disabled).toBe(true);
    expect(container.textContent).toContain("Install, enable, and finish setup before opening this view.");
  });

  it("carries an exact ready command into the delayed-create draft", async () => {
    const extension = readyExtension();
    const view = catalog(extension);
    const savePendingExtensionUse = vi.fn(async () => undefined);
    const navigate = vi.fn();
    const listExtensions = vi.fn(async () => view);
    const getExtension = vi.fn(async () => view);
    const { container } = await renderExtensions({
      extension,
      controller: {
        listExtensions,
        getExtension,
        savePendingExtensionUse,
        navigate
      }
    });

    expect(listExtensions).toHaveBeenCalledWith(expect.objectContaining({ installed: true, sessionId: "runtime-session" }));
    expect(getExtension).toHaveBeenCalledWith(extension.id, "runtime-session", expect.any(AbortSignal), true);
    await act(async () => buttonWithText(container, "Use").click());
    await settle();

    expect(savePendingExtensionUse).toHaveBeenCalledWith({
      extensionId: extension.id,
      extensionRevision: "7",
      commandName: "review",
      runtimeSessionId: "runtime-session",
      displayName: extension.name,
      owner: {
        kind: "resource",
        resourceId: "resource-1",
        discoveredRevision: "sha256:owner",
        resourceRevision: "4"
      }
    });
    expect(navigate).toHaveBeenCalledWith({ kind: "newSession", targetId: "target-1" });
  });

  it("revision-fences a suggested task enable step and exposes the one-shot return only after CAS readiness", async () => {
    const recommendation = { id: "review-mail", label: "Review the inbox", prompt: "Review messages needing attention." } as const;
    let extension: ExtensionCatalogEntryView = {
      ...readyExtension(),
      enabled: false,
      recommendations: [recommendation]
    };
    const pending = pendingSuggestion(extension, recommendation);
    let stored: PendingExtensionSuggestionView | undefined = pending;
    const setExtensionEnabled = vi.fn(async (_id: string, _enabled: boolean, revision: bigint) => {
      if (revision !== 7n) throw new Error("stale test mutation");
      extension = { ...extension, enabled: true, revision: 8n };
    });
    const compareAndSetPendingExtensionSuggestion = vi.fn(async (expected: PendingExtensionSuggestionView, next?: PendingExtensionSuggestionView) => {
      if (stored !== expected) return false;
      stored = next;
      return true;
    });
    const navigate = vi.fn();
    const { container, controller, snapshot } = await renderExtensions({
      extension,
      recommendationNonce: pending.nonce,
      snapshot: suggestionSnapshot(),
      controller: {
        listExtensions: vi.fn(async () => catalog(extension)),
        getExtension: vi.fn(async () => catalog(extension)),
        readPendingExtensionSuggestion: vi.fn(async () => stored),
        compareAndSetPendingExtensionSuggestion,
        setExtensionEnabled,
        navigate
      }
    });

    expect(pendingExtensionSuggestionContext(controller, snapshot, pending)).toBe(pending.contextKey);
    expect(container.textContent).toContain("Continue your suggested task");
    expect(container.textContent).toContain("Enable this Extension to continue your task.");
    const enable = buttonWithText(container, "Enable");
    expect(enable.disabled).toBe(false);
    await act(async () => enable.click());
    await settleMany();
    expect(setExtensionEnabled).toHaveBeenCalledWith(extension.id, true, 7n);
    expect(compareAndSetPendingExtensionSuggestion).toHaveBeenCalledWith(
      pending,
      expect.objectContaining({ phase: "ready", extensionRevision: "8" })
    );
    expect(container.textContent).toContain("This Extension is ready.");

    await act(async () => buttonWithText(container, "Continue task").click());
    expect(navigate).toHaveBeenCalledWith({
      kind: "newSession",
      targetId: "target-1",
      recommendationNonce: pending.nonce
    });
  });

  it("advances a source suggestion only from the exact package preview adoption proof", async () => {
    const recommendation = { id: "review-mail", label: "Review the inbox", prompt: "Review messages needing attention." } as const;
    const source = { ...sourceExtension(), recommendations: [recommendation] };
    let extension: ExtensionCatalogEntryView = source;
    const pending = pendingSuggestion(source, recommendation);
    let stored: PendingExtensionSuggestionView | undefined = pending;
    const preview = packagePreview(source, "install", "resource-1");
    const adoptExtensionPackage = vi.fn(async (captured: ExtensionPackagePreviewView) => {
      extension = {
        ...source,
        revision: 8n,
        owner: {
          kind: "resource",
          resourceId: captured.resourceId,
          discoveredRevision: "sha256:owner",
          resourceRevision: 1n
        },
        installed: true,
        installState: "installed",
        enabled: false
      };
    });
    const compareAndSetPendingExtensionSuggestion = vi.fn(async (expected: PendingExtensionSuggestionView, next?: PendingExtensionSuggestionView) => {
      if (stored !== expected) return false;
      stored = next;
      return true;
    });
    const refresh = vi.fn(async () => undefined);
    const getExtensionPackagePreview = vi.fn(async () => preview);
    const suggestionAuthority = suggestionSnapshot();
    const { container, controller, snapshot } = await renderExtensions({
      extension: source,
      recommendationNonce: pending.nonce,
      snapshot: {
        ...suggestionAuthority,
        backends: [packageBackend("foreign-backend"), ...(suggestionAuthority.backends ?? [])]
      },
      controller: {
        listExtensions: vi.fn(async () => catalog(extension)),
        getExtension: vi.fn(async () => catalog(extension)),
        readPendingExtensionSuggestion: vi.fn(async () => stored),
        compareAndSetPendingExtensionSuggestion,
        getExtensionPackagePreview,
        adoptExtensionPackage,
        refresh
      }
    });

    expect(pendingExtensionSuggestionContext(controller, snapshot, pending)).toBe(pending.contextKey);
    expect(container.textContent).toContain("Install this Extension to continue.");
    const install = buttonWithText(container, "Install");
    expect(install.disabled).toBe(false);
    await act(async () => install.click());
    await settle();
    const dialog = requiredDialog();
    expect(getExtensionPackagePreview).toHaveBeenCalledWith(source.id, source.revision, "backend-1", expect.any(AbortSignal));
    const backend = dialog.querySelector<HTMLSelectElement>("select");
    expect(backend?.value).toBe("backend-1");
    expect(backend?.disabled).toBe(true);
    await act(async () => buttonWithText(dialog, "Install").click());
    await settleMany();

    expect(adoptExtensionPackage).toHaveBeenCalledWith(preview, false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(compareAndSetPendingExtensionSuggestion).toHaveBeenCalledWith(
      pending,
      expect.objectContaining({
        phase: "setup",
        extensionRevision: "8",
        owner: expect.objectContaining({ kind: "resource", resourceId: preview.resourceId })
      })
    );
    expect(container.textContent).toContain("Enable this Extension to continue your task.");
  });

  it("shows the approved model from the original setup, clears access and prevents free-form providers", async () => {
    const choice = "pi / messages / approved", id = "task-engine-model:example";
    let extension: ExtensionCatalogEntryView = {
      ...readyExtension(), revision: 7n, useSupported: false,
      setup: { state: "inProgress", attemptId: "model-owner", revision: 1n, fields: [
        { id, kind: "text", label: "Local model", description: "", required: false, configured: true, options: [choice], selectedModel: choice },
        { id: "task-engine-model:blank", kind: "text", label: "Another model", description: "", required: false, configured: false, options: [], selectedModel: "" }
      ] }
    };
    const submitExtensionSetupInteraction = vi.fn(async (_extensionId: string, _attempt: string, fieldId: string, value: string | boolean) => {
      extension = { ...extension, revision: extension.revision + 1n, setup: { ...extension.setup,
        fields: extension.setup.fields.map(field => field.id === fieldId ? { ...field, selectedModel: String(value), configured: value !== "" } : field) } };
    });
    const { container } = await renderExtensions({ extension, controller: {
      listExtensions: async () => catalog(extension), getExtension: async () => catalog(extension), submitExtensionSetupInteraction
    } });
    await act(async () => buttonWithText(container, "Configure to use").click());
    await settleMany();
    const select = () => [...document.querySelectorAll<HTMLSelectElement>("select")].find(element =>
      [...element.options].some(option => option.value === choice))!;
    expect(select().value).toBe(choice);
    expect(document.body.textContent).toContain("Your account may be charged");
    expect(document.body.textContent).toContain("No compatible model is available");
    expect(document.querySelector(".extension-setup__field input")).toBeNull();
    for (const [value, revision] of [["", 7n], [choice, 8n]] as const) {
      await act(async () => { const field = select(); field.value = value; field.dispatchEvent(new Event("change", { bubbles: true })); });
      await settleMany();
      expect(submitExtensionSetupInteraction).toHaveBeenLastCalledWith(extension.id, "model-owner", id, value, revision);
      expect(select().value).toBe(value);
    }
  });

  it("gates Use on setup and sends secret fields only through the credential operation", async () => {
    let extension: ExtensionCatalogEntryView = {
      ...readyExtension(),
      revision: 7n,
      useSupported: false,
      setup: {
        state: "required" as const,
        revision: 0n,
        fields: [{
          id: "api-token",
          label: "API token",
          description: "Token used by the provider",
          kind: "secret" as const,
          required: true,
          configured: false,
          options: []
        }]
      }
    };
    const beginExtensionSetup = vi.fn(async () => {
      extension = {
        ...extension,
        revision: 8n,
        setup: { ...extension.setup, state: "inProgress", attemptId: "attempt-1", revision: 1n }
      };
    });
    const saveExtensionSetupCredential = vi.fn(async () => undefined);
    const submitExtensionSetupInteraction = vi.fn(async () => undefined);
    const savePendingExtensionUse = vi.fn(async () => undefined);
    const navigate = vi.fn();
    const { container, controller, rerenderController } = await renderExtensions({
      extension,
      controller: {
        listExtensions: async () => catalog(extension),
        getExtension: async () => catalog(extension),
        beginExtensionSetup,
        saveExtensionSetupCredential,
        submitExtensionSetupInteraction,
        savePendingExtensionUse,
        navigate
      }
    });

    await act(async () => buttonWithText(container, "Configure to use").click());
    expect(savePendingExtensionUse).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => buttonWithText(document.body, "Begin setup").click());
    await settle();
    expect(beginExtensionSetup).toHaveBeenCalledWith(extension.id, 7n);

    await rerenderController({ ...controller } as AppController);

    const secret = document.body.querySelector<HTMLInputElement>('input[type="password"]');
    if (secret === null) throw new Error("Secret setup input was not rendered.");
    await act(async () => setNativeValue(secret, "private-token"));
    await act(async () => buttonWithText(document.body, "Save").click());
    await settle();

    expect(saveExtensionSetupCredential).toHaveBeenCalledWith(
      extension.id,
      "attempt-1",
      "api-token",
      "apiKey",
      "private-token",
      8n
    );
    expect(secret.value).toBe("");
    expect(submitExtensionSetupInteraction).not.toHaveBeenCalled();
  });

  it("keeps source-owned entries read-only and revision-fences source lifecycle actions", async () => {
    const extension: ExtensionCatalogEntryView = {
      ...readyExtension(),
      owner: {
        kind: "source",
        sourceId: "extension_source_0123456789abcdef0123456789abcdef",
        sourceRevision: 3n,
        entryId: "extension_source_entry_0123456789abcdef0123456789abcdef",
        contentRevision: `sha256:${"a".repeat(64)}`
      },
      source: "market",
      installed: false,
      installState: "available",
      enabled: false,
      sidebarSupported: false,
      sidebarVisible: false,
      commands: [],
      setup: { state: "notRequired", revision: 0n, fields: [] },
      useSupported: false
    };
    const sourceCatalog: ExtensionSourceCatalogView = {
      revision: 12n,
      recoveredFromCorruption: false,
      sources: [{
        id: "extension_source_0123456789abcdef0123456789abcdef",
        revision: 3n,
        kind: "local",
        location: { kind: "local", path: "D:\\trusted\\extensions" },
        name: "trusted-tools",
        displayName: "Trusted tools",
        state: "ready",
        contentRevision: `sha256:${"a".repeat(64)}`,
        discoveredExtensionCount: 1,
        declaredEntryCount: 1,
        skippedEntryCount: 0,
        unreadableEntryCount: 0,
        addedAt: Date.UTC(2026, 8, 13)
      }]
    };
    const listExtensionSources = vi.fn(async () => sourceCatalog);
    const getExtensionSourceGitPreflight = vi.fn(async () => ({ available: true, version: "2.51.0", minimumVersion: "2.25.0" }));
    const addExtensionSource = vi.fn(async () => undefined);
    const refreshExtensionSource = vi.fn(async () => undefined);
    const removeExtensionSource = vi.fn(async () => undefined);
    const setExtensionEnabled = vi.fn(async () => undefined);
    const { container } = await renderExtensions({
      extension,
      controller: {
        listExtensions: async () => catalog(extension),
        getExtension: async () => catalog(extension),
        listExtensionSources,
        getExtensionSourceGitPreflight,
        addExtensionSource,
        refreshExtensionSource,
        removeExtensionSource,
        setExtensionEnabled
      }
    });

    expect(container.textContent).toContain("Available from a source");
    expect(container.textContent).toContain("Source catalog");
    expect(container.querySelector('.extension-detail__settings input[type="checkbox"]')).toBeNull();
    expect(setExtensionEnabled).not.toHaveBeenCalled();

    await act(async () => buttonWithText(container, "Manage sources").click());
    await settle();
    expect(listExtensionSources).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(getExtensionSourceGitPreflight).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(document.body.textContent).toContain("Trusted tools");

    await act(async () => buttonWithText(document.body, "Add source").click());
    const path = document.body.querySelector<HTMLInputElement>(".extension-source-editor input");
    if (path === null) throw new Error("Local source path input was not rendered.");
    await act(async () => setNativeValue(path, "D:\\more\\extensions"));
    await act(async () => buttonWithText(document.body, "Discover source").click());
    await settle();
    expect(addExtensionSource).toHaveBeenCalledWith({ kind: "local", path: "D:\\more\\extensions" }, 12n);

    await act(async () => buttonWithText(document.body, "Refresh").click());
    await settle();
    expect(refreshExtensionSource).toHaveBeenCalledWith(sourceCatalog.sources[0]?.id, 3n);

    await act(async () => buttonWithText(document.body, "Remove").click());
    const removeButtons = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .filter((button) => button.textContent?.trim() === "Remove");
    await act(async () => removeButtons.at(-1)?.click());
    await settle();
    expect(removeExtensionSource).toHaveBeenCalledWith(sourceCatalog.sources[0]?.id, 3n);
  });

  it("previews exact package facts before installing and reports the completed result", async () => {
    const source = sourceExtension();
    let current = source;
    const preview = packagePreview(source, "install", "resource-catalog");
    const getExtensionPackagePreview = vi.fn(async () => {
      if (current.owner.kind === "resource") throw new Error("The visual extension changed. Refresh and try again.");
      return preview;
    });
    const adoptExtensionPackage = vi.fn(async () => {
      current = {
        ...source,
        revision: 8n,
        owner: { kind: "resource", resourceId: "resource-catalog", discoveredRevision: `sha256:${"b".repeat(64)}`, resourceRevision: 1n },
        installed: true,
        installState: "installed",
        version: "2.0.0"
      };
    });
    const { container, controller, rerenderController } = await renderExtensions({
      extension: source,
      controller: {
        listExtensions: async () => catalog(current),
        getExtension: async () => {
          if (current.owner.kind === "resource") throw new Error("detail refresh failed after commit");
          return catalog(current);
        },
        getExtensionPackagePreview,
        adoptExtensionPackage
      }
    });

    await act(async () => buttonWithText(container, "Install").click());
    await settle();
    const dialog = requiredDialog();
    expect(getExtensionPackagePreview).toHaveBeenCalledWith(source.id, 7n, "backend-1", expect.any(AbortSignal));
    expect(dialog.textContent).toContain("@sample/review");
    expect(dialog.textContent).toContain("2.0.0");
    expect(dialog.textContent).toContain("Lifecycle scripts were disabled");
    expect(dialog.textContent).toContain("postinstall");
    expect(dialog.textContent).toContain("@earendil-works/pi-coding-agent");

    await act(async () => buttonWithText(dialog, "Install").click());
    await settleMany();
    expect(adoptExtensionPackage).toHaveBeenCalledWith(preview, false);
    expect(dialog.textContent).toContain("The package operation completed");

    await rerenderController({ ...controller } as AppController);
    expect(getExtensionPackagePreview).toHaveBeenCalledTimes(1);
    expect(dialog.textContent).toContain("The package operation completed");
    expect(dialog.textContent).not.toContain("The visual extension changed");
  });

  it("requires explicit confirmation for a package source replacement", async () => {
    const extension: ExtensionCatalogEntryView = {
      ...readyExtension(),
      installState: "updateAvailable",
      update: { source: sourceOwner("b"), availableVersion: "2.0.0", sourceReplacement: true }
    };
    const preview: ExtensionPackagePreviewView = {
      ...packagePreview(extension, "replace", "resource-replacement"),
      currentResource: { resourceId: "resource-1", resourceRevision: 4n, name: "Review tools", sourceDisplay: "Original source" },
      sourceReplacement: true,
      preservesEnabled: true,
      installedVersion: "1.0.0"
    };
    const adoptExtensionPackage = vi.fn(async () => undefined);
    const { container } = await renderExtensions({
      extension,
      controller: {
        listExtensions: async () => catalog(extension),
        getExtension: async () => catalog(extension),
        getExtensionPackagePreview: vi.fn(async () => preview),
        adoptExtensionPackage
      }
    });

    await act(async () => buttonWithText(container, "Replace").click());
    await settle();
    const dialog = requiredDialog();
    const confirm = buttonWithText(dialog, "Replace");
    expect(confirm.disabled).toBe(true);
    expect(dialog.textContent).toContain("Original source");
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (checkbox === null) throw new Error("Replacement confirmation was not rendered.");
    await act(async () => checkbox.click());
    expect(confirm.disabled).toBe(false);
    await act(async () => confirm.click());
    await settleMany();
    expect(adoptExtensionPackage).toHaveBeenCalledWith(preview, true);
  });

  it("revision-fences whole-package uninstall and keeps its result visible", async () => {
    const extension = readyExtension();
    const removeExtensionPackage = vi.fn(async () => undefined);
    const { container } = await renderExtensions({
      extension,
      controller: {
        listExtensions: async () => catalog(extension),
        getExtension: async () => catalog(extension),
        removeExtensionPackage
      }
    });

    await act(async () => buttonWithText(container, "Uninstall").click());
    const dialog = requiredDialog();
    expect(dialog.textContent).toContain("entire managed Resource package");
    await act(async () => buttonWithText(dialog, "Uninstall").click());
    await settleMany();
    expect(removeExtensionPackage).toHaveBeenCalledWith(extension.id, 7n);
    expect(dialog.textContent).toContain("Resource package was uninstalled");
  });

  it("confirms exact local-only export authority and exposes only a verified Artifact download", async () => {
    const extension = readyExtension();
    const preview = packageExportPreview(extension);
    const ready = packageExportJob(preview, "ready", 4n);
    const getExtensionPackageExportPreview = vi.fn(async () => preview);
    const listExtensionPackageExports = vi.fn(async () => ({ exports: [], recoveredFromCorruption: false }));
    const startExtensionPackageExport = vi.fn(async () => ready);
    const downloadArtifact = vi.fn(async () => "dispatched" as const);
    const { container } = await renderExtensions({
      extension,
      resources: [managedResource("resource-1")],
      backends: [{ ...packageBackend("backend-1"), instanceGeneration: 3 }],
      controller: {
        listExtensions: async () => catalog(extension),
        getExtension: async () => catalog(extension),
        getExtensionPackageExportPreview,
        listExtensionPackageExports,
        startExtensionPackageExport,
        downloadArtifact
      }
    });

    await act(async () => buttonWithText(container, "Prepare local package").click());
    await settleMany();
    const dialog = requiredDialog();
    expect(getExtensionPackageExportPreview).toHaveBeenCalledWith(extension.id, 7n, expect.any(AbortSignal));
    expect(listExtensionPackageExports).toHaveBeenCalledWith(extension.id, expect.any(AbortSignal));
    expect(dialog.textContent).toContain("Local export only");
    expect(dialog.textContent).toContain("does not upload or publish anything");
    expect(dialog.textContent).toContain("@sample/review");
    expect(dialog.textContent).toContain("Revision 9 · generation 3");
    expect(dialog.textContent).toContain("Revision 4");

    await act(async () => buttonWithText(dialog, "Prepare package").click());
    await settleMany();
    expect(startExtensionPackageExport).toHaveBeenCalledWith(preview);
    expect(dialog.textContent).toContain("re-opened, extracted, and verified");
    await act(async () => buttonWithText(dialog, "Download package").click());
    await settleMany();
    expect(downloadArtifact).toHaveBeenCalledWith(
      ready.artifact?.blobId,
      ready.fileName,
      expect.objectContaining({ ownerDocument: document, signal: expect.any(AbortSignal) })
    );
  });

  it("retries the complete export preview after an initial read failure", async () => {
    const extension = readyExtension();
    const preview = packageExportPreview(extension);
    const getExtensionPackageExportPreview = vi.fn()
      .mockRejectedValueOnce(new Error("temporary export read failure"))
      .mockResolvedValue(preview);
    const listExtensionPackageExports = vi.fn(async () => ({ exports: [], recoveredFromCorruption: false }));
    const { container } = await renderExtensions({
      extension,
      resources: [managedResource("resource-1")],
      controller: {
        listExtensions: async () => catalog(extension),
        getExtension: async () => catalog(extension),
        getExtensionPackageExportPreview,
        listExtensionPackageExports
      }
    });

    await act(async () => buttonWithText(container, "Prepare local package").click());
    await settleMany();
    const dialog = requiredDialog();
    expect(dialog.textContent).toContain("temporary export read failure");
    await act(async () => buttonWithText(dialog, "Retry").click());
    await settleMany();
    expect(getExtensionPackageExportPreview).toHaveBeenCalledTimes(2);
    expect(listExtensionPackageExports).toHaveBeenCalledTimes(2);
    expect(dialog.textContent).toContain("Local export only");
  });

  it("shows durable active export progress and revision-fences cancellation", async () => {
    const extension = readyExtension();
    const preview = packageExportPreview(extension);
    const active = packageExportJob(preview, "packaging", 3n);
    const cancelled = packageExportJob(preview, "cancelled", 4n);
    const cancelExtensionPackageExport = vi.fn(async () => cancelled);
    const { container } = await renderExtensions({
      extension,
      resources: [managedResource("resource-1")],
      controller: {
        listExtensions: async () => catalog(extension),
        getExtension: async () => catalog(extension),
        getExtensionPackageExportPreview: async () => ({ ...preview, activeExport: active }),
        listExtensionPackageExports: async () => ({ exports: [active], recoveredFromCorruption: false }),
        getExtensionPackageExport: async () => active,
        cancelExtensionPackageExport
      }
    });

    await act(async () => buttonWithText(container, "Prepare local package").click());
    await settleMany();
    const dialog = requiredDialog();
    expect(dialog.textContent).toContain("Packaging");
    expect(dialog.textContent).toContain("4 files");
    await act(async () => buttonWithText(dialog, "Cancel preparation").click());
    await settleMany();
    expect(cancelExtensionPackageExport).toHaveBeenCalledWith(active.id, 3n);
    expect(dialog.textContent).toContain("Package preparation was cancelled");
    expect(dialog.textContent).not.toContain("Download package");
  });

  it("deduplicates batch updates by Resource, skips source changes, and continues after a failure", async () => {
    const first = updateExtension("01", "resource-1", false);
    const duplicate = updateExtension("02", "resource-1", false);
    const second = updateExtension("03", "resource-2", false);
    const replacement = updateExtension("04", "resource-3", true);
    const extensions = [first, duplicate, second, replacement];
    const listExtensions = vi.fn(async () => ({ revision: 21n, extensions, recoveredFromCorruption: false }));
    const getExtensionPackagePreview = vi.fn(async (extensionId: string) => {
      const extension = extensions.find((candidate) => candidate.id === extensionId);
      if (extension === undefined || extension.owner.kind !== "resource") throw new Error("missing fixture");
      return packagePreview(extension, "update", extension.owner.resourceId);
    });
    const adoptExtensionPackage = vi.fn(async (preview: ExtensionPackagePreviewView) => {
      if (preview.resourceId === "resource-1") throw new Error("first package failed");
    });
    const { container } = await renderExtensions({
      extension: first,
      extensions,
      resources: [managedResource("resource-1"), managedResource("resource-2"), managedResource("resource-3")],
      controller: {
        listExtensions,
        getExtension: async () => ({ revision: 21n, extensions: [first], recoveredFromCorruption: false }),
        getExtensionPackagePreview,
        adoptExtensionPackage
      }
    });

    await act(async () => buttonWithText(container, "Update all").click());
    await settle();
    const dialog = requiredDialog();
    expect(dialog.querySelectorAll(".extension-package-batch__row")).toHaveLength(3);
    await act(async () => buttonWithText(dialog, "Update packages").click());
    await settleMany();

    expect(getExtensionPackagePreview).toHaveBeenCalledTimes(2);
    expect(adoptExtensionPackage).toHaveBeenCalledTimes(2);
    expect(adoptExtensionPackage.mock.calls.map(([preview]) => preview.resourceId)).toEqual(["resource-1", "resource-2"]);
    expect(dialog.textContent).toContain("first package failed");
    expect(dialog.textContent).toContain("Source changes require individual review");
    expect(dialog.textContent).toContain("1 updated, 1 failed, 1 skipped");
  });

  it("keeps a running batch through a snapshot refresh and stops before another package after reconnection", async () => {
    const first = updateExtension("01", "resource-1", false);
    const second = updateExtension("02", "resource-2", false);
    const extensions = [first, second];
    let finish!: () => void;
    const getExtensionPackagePreview = vi.fn(async () => packagePreview(first, "update", "resource-1"));
    const adoptExtensionPackage = vi.fn<AppController["adoptExtensionPackage"]>(() => new Promise(resolve => { finish = resolve; }));
    const { container, controller, rerenderController } = await renderExtensions({
      extension: first,
      extensions,
      resources: [managedResource("resource-1"), managedResource("resource-2")],
      controller: {
        listExtensions: async () => ({ revision: 21n, extensions, recoveredFromCorruption: false }),
        getExtension: async () => catalog(first), getExtensionPackagePreview, adoptExtensionPackage
      }
    });
    await act(async () => buttonWithText(container, "Update all").click());
    await settle();
    await act(async () => buttonWithText(requiredDialog(), "Update packages").click());
    expect(adoptExtensionPackage).toHaveBeenCalledOnce();
    const signal = adoptExtensionPackage.mock.calls[0]![2]!;
    await rerenderController({ ...controller, state: { ...controller.state } });
    expect(signal.aborted).toBe(false);
    expect(requiredDialog().querySelectorAll(".extension-package-batch__row.is-updating")).toHaveLength(1);
    await rerenderController({ ...controller, state: { ...controller.state, connectionGeneration: 5 } });
    expect(signal.aborted).toBe(true);
    await act(async () => finish());
    expect(getExtensionPackagePreview).toHaveBeenCalledOnce();
    expect(adoptExtensionPackage).toHaveBeenCalledOnce();
  });
});

async function renderExtensions(input: {
  readonly extension: ExtensionCatalogEntryView;
  readonly extensions?: readonly ExtensionCatalogEntryView[];
  readonly resources?: readonly ResourceView[];
  readonly backends?: readonly BackendView[];
  readonly recommendationNonce?: string;
  readonly snapshot?: Partial<AppSnapshot>;
  readonly controller: Partial<AppController>;
}): Promise<{
  readonly container: HTMLDivElement;
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly actionErrors: unknown[];
  readonly rerenderController: (next: AppController, nextSnapshot?: AppSnapshot) => Promise<void>;
}> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const actionErrors: unknown[] = [];
  roots.push(root);
  const snapshot = {
    ...emptySnapshot(),
    extensionCatalogRevision: 11n,
    extensions: input.extensions ?? [input.extension],
    backends: input.backends ?? [packageBackend("backend-1")],
    resources: input.resources ?? [{
      id: "resource-1",
      backendId: "backend-1",
      targetId: "target-1",
      name: "Review tools",
      kind: "extension" as const,
      scope: "project" as const,
      state: "loaded" as const,
      enabled: true,
      source: "local",
      discoveredRevision: "sha256:owner",
      compatibilityDetails: [],
      runtimeRequirements: [],
      warnings: [],
      disabledLifecycleScripts: [],
      canToggle: true,
      requiresExtensionApproval: false,
      postMutationNotice: false
    }],
    ...input.snapshot
  };
  const controller = {
    state: {
      preferences: { navigationOpen: true },
      activeProfile: { id: "profile", serverId: "server", deviceId: "device", name: "Node", origin: "http://node" },
      connectionState: "connected",
      connectionGeneration: 4,
      snapshot
    },
    extensionNetworkApi: () => ({ get: async (request: { extensionId: string }) => ({ state: { extensionId: request.extensionId, revision: { value: input.extension.revision }, slots: [] } }) }),
    extensionOAuthApi: () => undefined,
    ...input.controller
  } as unknown as AppController;
  const render = async (nextController: AppController, nextSnapshot = snapshot): Promise<void> => {
    await act(async () => root.render(<ToolsPage
      controller={nextController}
      snapshot={nextSnapshot}
      runtimeSessionId="runtime-session"
      selectedExtensionId={input.extension.id}
      recommendationNonce={input.recommendationNonce}
      locale="en"
      t={(key, values) => translate("en", key, values)}
      runAction={(_key, action) => { void action().catch(error => actionErrors.push(error)); }}
      onSelectExtension={() => undefined}
      onOpenNavigation={() => undefined}
    />));
    await settle();
  };
  await render(controller);
  return { container, controller, snapshot, rerenderController: render, actionErrors };
}

function packageBackend(id: string): BackendView {
  return {
    id,
    name: id === "backend-1" ? "Pi" : id,
    version: "0.84.4",
    health: "healthy",
    installationState: "installed",
    capabilities: new Map([["runtime.resources", {
      name: "runtime.resources",
      supported: true,
      options: ["package", "extension"],
      maximumItems: 1_000
    }]])
  };
}

function managedResource(id: string, backendId = "backend-1", version = "1.0.0"): ResourceView {
  return {
    id,
    backendId,
    name: id,
    version,
    kind: "package",
    scope: "managed",
    state: "loaded",
    enabled: true,
    source: "Review catalog",
    discoveredRevision: `sha256:${id}`,
    compatibilityDetails: [],
    runtimeRequirements: [],
    warnings: [],
    disabledLifecycleScripts: [],
    canToggle: true,
    requiresExtensionApproval: false,
    postMutationNotice: false
  };
}

function readyExtension(): ExtensionCatalogEntryView {
  return {
    id: "extension_0123456789abcdef0123456789abcdef",
    revision: 7n,
    owner: {
      kind: "resource",
      resourceId: "resource-1",
      discoveredRevision: "sha256:owner",
      resourceRevision: 4n
    },
    source: "local",
    installed: true,
    installState: "installed",
    name: "Review tools",
    version: "1.0.0",
    author: "Joko",
    description: "Review a change",
    enabled: true,
    sidebarSupported: true,
    sidebarVisible: true,
    tools: [],
    permissions: [],
    commands: [{ name: "review", description: "Review a change", sessionId: "runtime-session" }],
    setup: { state: "ready", attemptId: "ready-attempt", revision: 2n, fields: [] },
    useSupported: true
  };
}

function pendingSuggestion(
  extension: ExtensionCatalogEntryView,
  recommendation: NonNullable<ExtensionCatalogEntryView["recommendations"]>[number]
): PendingExtensionSuggestionView {
  return {
    nonce: "01234567-89ab-4cde-8fab-0123456789ab",
    phase: "setup",
    extensionId: extension.id,
    extensionRevision: extension.revision.toString(10),
    owner: serializeExtensionSuggestionOwner(extension.owner),
    recommendation,
    selectedLabel: recommendation.label,
    selectedPrompt: recommendation.prompt,
    contextKey: JSON.stringify([1, "server", "profile", 4, "0", "target", "target-1", "3", "backend-1", 2, "0.84.4", "", ""]),
    draft: {
      selection: { kind: "target", targetId: "target-1" },
      nativeStart: { kind: "fresh" },
      providerId: "provider",
      modelId: "model",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      text: "Original draft",
      editorDocument: plainTextToComposerDocument("Original draft"),
      mentions: [],
      attachments: []
    },
    backendId: "backend-1",
    targetId: "target-1"
  };
}

function suggestionSnapshot(): Partial<AppSnapshot> {
  return {
    generation: 0n,
    backends: [{
      ...packageBackend("backend-1"),
      instanceGeneration: 2,
      capabilities: new Map([
        ["runtime.resources", { name: "runtime.resources", supported: true, options: ["package", "extension"], maximumItems: 1_000 }],
        ["input.text", { name: "input.text", supported: true, options: [] }]
      ])
    }],
    targets: [{
      id: "target-1",
      revision: 3n,
      backendId: "backend-1",
      name: "Project",
      workspaceId: "workspace-1",
      workspaceName: "Project",
      trusted: true,
      pinned: false,
      archived: false
    }],
    resources: [managedResource("resource-1")].map((resource) => ({ ...resource, targetId: "target-1", discoveredRevision: "sha256:owner" }))
  };
}

function sourceOwner(seed = "a"): Extract<ExtensionCatalogEntryView["owner"], { readonly kind: "source" }> {
  return {
    kind: "source",
    sourceId: `extension_source_${seed.repeat(32)}`,
    sourceRevision: 3n,
    entryId: `extension_source_entry_${seed.repeat(32)}`,
    contentRevision: `sha256:${seed.repeat(64)}`
  };
}

function sourceExtension(): ExtensionCatalogEntryView {
  return {
    ...readyExtension(),
    owner: sourceOwner(),
    source: "market",
    installed: false,
    installState: "available",
    version: "2.0.0",
    enabled: false,
    sidebarSupported: false,
    sidebarVisible: false,
    commands: [],
    setup: { state: "notRequired", revision: 0n, fields: [] },
    useSupported: false
  };
}

function updateExtension(seed: string, resourceId: string, sourceReplacement: boolean): ExtensionCatalogEntryView {
  return {
    ...readyExtension(),
    id: `extension_${seed.padStart(32, "0")}`,
    owner: { kind: "resource", resourceId, discoveredRevision: `sha256:${resourceId}`, resourceRevision: 4n },
    name: `Package ${resourceId}`,
    installState: "updateAvailable",
    update: { source: sourceOwner(sourceReplacement ? "c" : "a"), availableVersion: "2.0.0", sourceReplacement }
  };
}

function packagePreview(
  extension: ExtensionCatalogEntryView,
  action: ExtensionPackagePreviewView["action"],
  resourceId: string
): ExtensionPackagePreviewView {
  const currentResource = extension.owner.kind !== "resource" || action === "install"
    ? undefined
    : {
        resourceId: extension.owner.resourceId,
        resourceRevision: extension.owner.resourceRevision,
        name: extension.name,
        sourceDisplay: "Review catalog"
      };
  return {
    extensionId: extension.id,
    extensionRevision: extension.revision,
    action,
    resourceId,
    backendId: "backend-1",
    packageName: "@sample/review",
    ...(currentResource === undefined ? {} : { currentResource, installedVersion: extension.version }),
    availableVersion: "2.0.0",
    sourceReplacement: action === "replace",
    preservesEnabled: action !== "install" && extension.enabled,
    compatibilityDetails: [{
      kind: "extension",
      name: "review",
      compatibility: "supported",
      issues: [],
      detectedApis: ["notify"],
      adaptedApis: ["notify"],
      unsupportedApis: []
    }],
    runtimeRequirements: [{
      packageName: "@earendil-works/pi-coding-agent",
      range: "^0.84.0",
      currentVersion: "0.84.4",
      status: "compatible"
    }],
    warnings: ["lifecycleScriptsDisabled"],
    disabledLifecycleScripts: ["postinstall"],
    canToggle: true
  };
}

function packageExportPreview(extension: ExtensionCatalogEntryView): ExtensionPackageExportPreviewView {
  if (extension.owner.kind !== "resource") throw new Error("Export fixture requires an installed Resource owner.");
  return {
    extensionId: extension.id,
    extensionRevision: extension.revision,
    resourceId: extension.owner.resourceId,
    resourceRevision: extension.owner.resourceRevision,
    discoveredRevision: `sha256:${"a".repeat(64)}`,
    backendId: "backend-1",
    backendRevision: 9n,
    backendGeneration: 3,
    packageName: "@sample/review",
    ...(extension.version === undefined ? {} : { packageVersion: extension.version }),
    archiveFormat: "npm-tar-gzip",
    fileName: "sample-review-1.0.0.tgz",
    maximumEntries: 10_000,
    maximumUncompressedBytes: 64 * 1024 * 1024,
    localOnly: true,
    recoveredFromCorruption: false
  };
}

function packageExportJob(
  preview: ExtensionPackageExportPreviewView,
  state: Extract<ExtensionPackageExportJobView["state"], "packaging" | "ready" | "cancelled">,
  revision: bigint
): ExtensionPackageExportJobView {
  const completed = state === "ready" || state === "cancelled";
  return {
    id: "extension-export-1",
    revision,
    state,
    authority: {
      extensionId: preview.extensionId,
      extensionRevision: preview.extensionRevision,
      resourceId: preview.resourceId,
      resourceRevision: preview.resourceRevision,
      discoveredRevision: preview.discoveredRevision,
      backendId: preview.backendId,
      backendRevision: preview.backendRevision,
      backendGeneration: preview.backendGeneration,
      packageName: preview.packageName,
      ...(preview.packageVersion === undefined ? {} : { packageVersion: preview.packageVersion })
    },
    archiveFormat: "npm-tar-gzip",
    fileName: preview.fileName,
    files: 4,
    uncompressedBytes: 5_632,
    ...(state === "ready" ? {
      artifact: {
        blobId: "extension-export-artifact",
        sha256: "b".repeat(64),
        byteSize: 2_048,
        mediaType: "application/gzip",
        fileName: preview.fileName
      }
    } : {}),
    createdAt: Date.UTC(2026, 8, 14),
    updatedAt: Date.UTC(2026, 8, 14, 0, 0, 1),
    ...(completed ? { completedAt: Date.UTC(2026, 8, 14, 0, 0, 1) } : {})
  };
}

function catalog(extension: ExtensionCatalogEntryView): ExtensionCatalogView {
  return { revision: 11n, extensions: [extension], recoveredFromCorruption: false };
}

function buttonWithText(container: ParentNode, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.trim() === text);
  if (button === undefined) throw new Error(`Expected button ${text}.`);
  return button;
}

function requiredDialog(): HTMLElement {
  const dialogs = [...document.body.querySelectorAll<HTMLElement>('[role="dialog"]')];
  const dialog = dialogs.at(-1);
  if (dialog === undefined) throw new Error("Expected an open dialog.");
  return dialog;
}

function setNativeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (setter === undefined) throw new Error("Native input setter is unavailable.");
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    await Promise.resolve();
  });
}

async function settleMany(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await settle();
}
