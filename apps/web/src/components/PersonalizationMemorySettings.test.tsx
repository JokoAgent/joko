// @vitest-environment jsdom

import { act } from "react";
import { create } from "@bufbuild/protobuf";
import { SavedMemoryScopeSchema, SavedMemoryEntrySchema } from "@joko/contracts";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type AppSnapshot } from "../model.js";
import { PersonalizationMemorySettings } from "./PersonalizationMemorySettings.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("PersonalizationMemorySettings", () => {
  it("opens a private entry from settings and keeps the editor after a revision conflict", async () => {
    const scope = create(SavedMemoryScopeSchema, { count: 1 });
    const entry = create(SavedMemoryEntrySchema, { entryId: "language", kind: "user", title: "Language", revision: 3n });
    const api = { scopes: vi.fn(async () => [scope]), browse: vi.fn(async (_scope, selection) =>
      [selection.case === "query" ? entry : { ...entry, body: "English" }]), change: vi.fn(async () => { throw new Error("Memory entry changed"); }) };
    const controller = { state: { connectionState: "connected", effectiveLocale: "en", activeProfile: { id: "p", serverId: "server" },
      connectionGeneration: 1 }, savedMemoryApi: () => api } as unknown as AppController;
    const value = snapshot(true);
    await render(controller, { ...value, settings: { ...value.settings, memory: { ...value.settings.memory, savedEntriesAvailable: true } } });
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent?.trim() === label)!;
      await act(async () => button.click());
    };
    await click("View saved memories");
    await click("Language");
    const editor = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "German");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Save");
    expect(api.change).toHaveBeenCalledWith(scope, expect.objectContaining({ entryId: "language", revision: 3n }),
      { title: "Language", body: "German" }, expect.any(AbortSignal));
    expect(document.body.textContent).toContain("Memory entry changed");
    expect(editor.value).toBe("German");
  });
  it("renders Maker/backend rows and wires capability-scoped toggles", async () => {
    const update = vi.fn(async () => undefined);
    const restore = vi.fn(async () => undefined);
    const controller = {
      updateMemorySettings: update,
      restoreMemoryDefaults: restore,
      resetMemory: vi.fn(async () => ({ removedEntries: 0, removedTargets: 0 }))
    } as unknown as AppController;
    const onSuccess = vi.fn();
    const container = await render(controller, snapshot(true), undefined, onSuccess);

    expect(container.textContent).toContain("Maker Memory");
    expect(container.textContent).toContain("Pi Auto Memory");
    expect(container.querySelector(".memory-settings__notice")).toBeNull();
    const backendToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Pi Auto Memory"]')!;
    await act(async () => backendToggle.click());
    expect(update).toHaveBeenCalledWith({ backendId: "memory-capable", backendEnabled: false });
    expect(onSuccess).toHaveBeenCalledWith("Pi Auto Memory disabled — takes effect on the next agent session");

    const makerToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Maker Memory"]')!;
    await act(async () => makerToggle.click());
    expect(update).toHaveBeenCalledWith({ makerEnabled: false });
    expect(onSuccess).toHaveBeenCalledWith("Maker Memory disabled");

    const restoreButton = container.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]')!;
    await act(async () => restoreButton.click());
    expect(restore).toHaveBeenCalledOnce();
    expect(onSuccess).toHaveBeenCalledWith("Restored default settings");
  });

  it("confirms ordinary local Maker reset and Backend-only digest reset with distinct typed scopes", async () => {
    const reset = vi.fn(async () => ({ removedEntries: 2, removedTargets: 1 }));
    const controller = {
      updateMemorySettings: vi.fn(async () => undefined),
      restoreMemoryDefaults: vi.fn(async () => undefined),
      resetMemory: reset
    } as unknown as AppController;
    const onSuccess = vi.fn();
    const container = await render(controller, snapshot(true), undefined, onSuccess);
    const resetButtons = container.querySelectorAll<HTMLButtonElement>(".memory-settings__reset");

    await act(async () => resetButtons[1]!.click());
    expect(document.body.textContent).toContain("Reset Pi Auto Memory?");
    const alertDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(alertDialog).not.toBeNull();
    const layer = alertDialog?.parentElement;
    await act(async () => layer?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(document.body.querySelector('[role="alertdialog"]')).toBe(alertDialog);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Back");
    await act(async () => document.body.querySelector<HTMLButtonElement>(".modal .button--primary")!.click());
    expect(reset).toHaveBeenCalledWith("backend", "memory-capable");
    expect(onSuccess).toHaveBeenCalledWith("Pi Auto Memory reset — removed 2 entries");

    await act(async () => resetButtons[0]!.click());
    expect(document.body.textContent).toContain("Reset Maker Memory?");
    expect(document.body.textContent).toContain("curated Maker Memory and compression digests from ordinary local workspaces");
    await act(async () => document.body.querySelector<HTMLButtonElement>(".modal .button--primary")!.click());
    expect(reset).toHaveBeenCalledWith("ordinary_local");
    expect(onSuccess).toHaveBeenCalledWith("Maker Memory reset — removed 2 entries");
    expect(container.querySelector(".memory-settings__notice")).toBeNull();
  });

  it("disables Auto Memory controls when Maker Memory is off but keeps global reset reachable", async () => {
    const container = await render({} as AppController, snapshot(false), () => undefined);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Pi Auto Memory"]')?.disabled).toBe(true);
    const resetButtons = container.querySelectorAll<HTMLButtonElement>(".memory-settings__reset");
    expect(resetButtons[0]?.disabled).toBe(false);
    expect(resetButtons[1]?.disabled).toBe(true);
  });

  it("retains the effective native-memory switch when the saved update awaits confirmation", async () => {
    const update = vi.fn(async () => { throw Object.assign(new Error("Live native memory confirmation is pending."), { code: "NATIVE_MEMORY_APPLICATION_PENDING" }); });
    const controller = { updateMemorySettings: update } as unknown as AppController;
    const snapshot = nativeSnapshot(false, true);
    const settings = snapshot.settings;
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const container = await render(controller, { ...snapshot, settings: { ...settings, memory: { ...settings.memory,
      backends: [{ ...settings.memory.backends[0]!, enabled: false, reason: "Live native memory confirmation is pending." }]
    } } }, (_key, work) => { void work().catch(onError); }, onSuccess);
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Codex Auto Memory"]')!;
    await act(async () => toggle.click());
    expect(update).toHaveBeenCalledWith({ backendId: "codex", backendEnabled: true });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("Waiting for Codex to confirm the memory setting. Current work can finish first.");
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Saved the preference. The local memory update is pending; current work can finish first." }));
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("keeps Backend-native memory mutually exclusive with Maker Memory and hides an unimplemented reset", async () => {
    const update = vi.fn(async () => undefined);
    const reset = vi.fn(async () => ({}));
    const controller = { updateMemorySettings: update, resetMemory: reset } as unknown as AppController;
    const onSuccess = vi.fn();
    const blocked = await render(controller, nativeSnapshot(true), () => undefined);
    expect(blocked.textContent).toContain("Uses Claude Code's private native memory across tasks.");
    expect(blocked.textContent).toContain("Turn off Maker Memory to configure Backend-native memory.");
    expect(blocked.querySelector<HTMLButtonElement>('button[aria-label="Toggle Claude Code Auto Memory"]')?.disabled).toBe(true);
    expect(blocked.querySelector<HTMLButtonElement>('button[aria-label="Reset Claude Code Auto Memory?"]')).toBeNull();

    const available = await render(controller, nativeSnapshot(false));
    const toggle = available.querySelector<HTMLButtonElement>('button[aria-label="Toggle Claude Code Auto Memory"]')!;
    expect(toggle.disabled).toBe(false);
    await act(async () => toggle.click());
    expect(update).toHaveBeenCalledWith({ backendId: "claude-code", backendEnabled: false });

    const live = await render(controller, nativeSnapshot(false, true, true), undefined, onSuccess);
    expect(live.textContent).toContain("Changes apply to local sessions after current work finishes.");
    expect(live.textContent).toContain("Remote hosts keep their own setting.");
    const liveToggle = live.querySelector<HTMLButtonElement>('button[aria-label="Toggle Codex Auto Memory"]')!;
    await act(async () => liveToggle.click());
    expect(update).toHaveBeenCalledWith({ backendId: "codex", backendEnabled: false });
    expect(onSuccess).toHaveBeenLastCalledWith("Codex Auto Memory disabled");

    const resetButton = live.querySelector<HTMLButtonElement>('button[aria-label="Reset Codex Auto Memory?"]')!;
    await act(async () => resetButton.click());
    expect(document.body.textContent).toContain("deletes all Codex native memory owned by this local Joko service");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Back");
    await act(async () => document.body.querySelector<HTMLButtonElement>(".modal .button--primary")!.click());
    expect(reset).toHaveBeenCalledWith("backend", "codex");
    expect(onSuccess).toHaveBeenLastCalledWith("Codex Auto Memory reset");
  });
});

async function render(
  controller: AppController,
  value: AppSnapshot,
  runAction: (key: string, work: () => Promise<void>) => void = (_key, work) => { void work(); },
  onSuccess: (text: string) => void = () => undefined
): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<PersonalizationMemorySettings
    controller={controller}
    snapshot={value}
    runAction={runAction}
    onSuccess={onSuccess}
    t={(key, values) => translate("en", key, values)}
  />));
  return container;
}

function snapshot(makerEnabled: boolean): AppSnapshot {
  const base = emptySnapshot();
  return {
    ...base,
    backends: [{
      id: "memory-capable",
      name: "Pi",
      version: "test",
      health: "healthy",
      capabilities: new Map()
    }],
    settings: {
      ...base.settings,
      memory: {
        makerEnabled,
        makerSupported: true,
        makerReason: "",
        customized: true,
        entryCount: 4,
        backends: [{
          backendId: "memory-capable",
          enabled: true,
          supported: true,
          reason: "",
          entryCount: 2,
          kind: "compaction_digest",
          resettable: true,
          updatesActiveLocalSessions: false
        }]
      }
    }
  };
}

function nativeSnapshot(
  makerEnabled: boolean,
  updatesActiveLocalSessions = false,
  resettable = false
): AppSnapshot {
  const value = snapshot(makerEnabled);
  const backendId = updatesActiveLocalSessions ? "codex" : "claude-code";
  const name = updatesActiveLocalSessions ? "Codex" : "Claude Code";
  return {
    ...value,
    backends: [{ ...value.backends[0]!, id: backendId, name }],
    settings: {
      ...value.settings,
      memory: {
        ...value.settings.memory,
        backends: [{
          backendId,
          enabled: true,
          supported: true,
          reason: "",
          entryCount: 0,
          kind: "native_auto_memory",
          resettable,
          updatesActiveLocalSessions
        }]
      }
    }
  };
}
