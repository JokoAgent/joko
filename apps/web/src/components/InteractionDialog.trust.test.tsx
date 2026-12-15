// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type { InteractionChannel, InteractionChannelMessageEvent, InteractionLock, InteractionLockManager } from "../interaction-ownership-coordinator.js";
import type { InteractionView } from "../model.js";
import { InteractionDialog, resolveInteractionShortcut } from "./InteractionDialog.js";
import type { Translator } from "./types.js";

const roots: Root[] = [];
const t: Translator = (key, params) => translate("en", key, params);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  Object.defineProperty(window.navigator, "locks", { configurable: true, value: new SingleWindowLockManager() });
  Object.defineProperty(window, "BroadcastChannel", { configurable: true, value: SilentChannel });
  let id = 0;
  Object.defineProperty(window.crypto, "randomUUID", { configurable: true, value: () => `trust-${++id}` });
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("InteractionDialog shared-provider credential trust", () => {
  const interaction: InteractionView = {
    id: "hosted-executor:2:cred-1",
    sessionId: "session-1",
    generation: 2n,
    kind: "permission",
    title: "Allow credential access",
    message: "This operation may expose task credentials to the shared Provider's computer.",
    risk: "high",
    sharedProviderTrust: { ownerName: "Magi", providerName: "Anthropic" },
    options: [
      { id: "1", label: "Allow once" },
      { id: "3", label: "Allow for task" },
      { id: "7", label: "Trust & allow" },
      { id: "4", label: "Deny" }
    ],
    fields: [],
    planSteps: [],
    createdAt: 1_000
  };

  it("renders inline trust scope notice and resolves decision 7 when clicking Trust & allow", async () => {
    const onResolve = vi.fn(async () => undefined);
    const controller = {
      state: {
        activeProfile: { id: "profile-1", serverId: "server-1", name: "Home", origin: "http://127.0.0.1:4100", deviceId: "device-1" },
        connectionState: "connected",
        effectiveLocale: "en"
      },
      resolveInteraction: vi.fn(),
      dismissInteraction: vi.fn(),
      openHttpLink: vi.fn()
    } as unknown as AppController;

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <InteractionDialog
          controller={controller}
          interaction={interaction}
          remaining={0}
          inline
          t={t}
          runAction={(_key, fn) => { void fn(); }}
          onResolve={onResolve}
        />
      );
    });
    await act(async () => {
      await Promise.resolve();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    });

    const notice = host.querySelector(".permission-trust-notice");
    expect(notice?.textContent).toContain("Shared provider from Magi (Anthropic)");
    expect(notice?.textContent).toContain("Settings → Provider sharing");

    const trustButton = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Trust & allow"))!;
    expect(trustButton).toBeDefined();
    expect(trustButton.textContent).toContain("Trust Magi’s Anthropic on this computer");
    await act(async () => { trustButton.click(); });
    expect(onResolve).toHaveBeenCalledExactlyOnceWith({ kind: "permission", decisionId: "7" });
  });

  it("keeps Enter and Cmd/Ctrl+Enter mapped to temporary approvals and never selects Trust & allow", () => {
    const baseKey = {
      key: "Enter",
      repeat: false,
      isComposing: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      editableTarget: false,
      buttonTarget: false
    };
    expect(resolveInteractionShortcut(baseKey, interaction)).toEqual({ kind: "resolve", decisionId: "1" });
    expect(resolveInteractionShortcut({ ...baseKey, metaKey: true }, interaction)).toEqual({ kind: "resolve", decisionId: "3" });
    expect(resolveInteractionShortcut({ ...baseKey, ctrlKey: true }, {
      kind: "permission",
      options: [{ id: "7", label: "Trust & allow" }, { id: "4", label: "Deny" }]
    })).toBeNull();
  });
});

class SilentChannel implements InteractionChannel {
  constructor(_name: string) {}
  postMessage(_message: unknown): void {}
  addEventListener(_type: "message", _listener: (event: InteractionChannelMessageEvent) => void): void {}
  removeEventListener(_type: "message", _listener: (event: InteractionChannelMessageEvent) => void): void {}
  close(): void {}
}

class SingleWindowLockManager implements InteractionLockManager {
  readonly #active = new Set<string>();
  request<T>(name: string, options: { readonly mode: "exclusive"; readonly ifAvailable?: boolean; readonly signal?: AbortSignal }, callback: (lock: InteractionLock | null) => Promise<T> | T): Promise<T> {
    if (this.#active.has(name)) return options.ifAvailable === true ? Promise.resolve().then(() => callback(null)) : Promise.reject(new DOMException("Aborted", "AbortError"));
    this.#active.add(name);
    return Promise.resolve(callback({ name })).finally(() => this.#active.delete(name));
  }
}
