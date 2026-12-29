// @vitest-environment jsdom
import type { JSONContent } from "@tiptap/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import type { AppController } from "../controller.js";
import { ListProviderSharesResponseSchema, RefreshProviderSharingResponseSchema, type ProviderGroupRebalanceView } from "@joko/contracts";
import { composerDocumentPlainText, plainTextToComposerDocument } from "../composer-quote-document.js";
import { deferred } from "../deferred.test-support.js";
import { dispatchGamepadOwnedAction } from "../gamepad-actions.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type BackendView, type ModelView, type PartnerProfileView, type ProviderRuntimeView, type SessionView } from "../model.js";
import { Composer } from "./Composer.js";
import { PartnerConversationProvider } from "./PartnerConversation.js";

vi.mock("./ComposerRichTextEditor.js", () => ({
  ComposerRichTextEditor: ({ document, placeholder }: { document: JSONContent; placeholder: string }) => <textarea aria-label="Draft" placeholder={placeholder} readOnly value={composerDocumentPlainText(document)} />
}));
const roots: Root[] = [];
const model: ModelView = {
  backendId: "backend-one", providerId: "source-one", providerName: "Source one", modelId: "model-one", name: "Model one",
  available: true, supportsImages: false, supportsFast: false, inputModalities: ["text"], outputModalities: ["text"],
  efforts: [], contextWindow: 8192, maximumOutputTokens: 2048, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD"
};
const visionModel: ModelView = { ...model, supportsImages: true, inputModalities: ["text", "image"] };
const provider: ProviderRuntimeView = {
  backendId: "backend-one", id: "source-one", name: "Source one", kind: "oauth", compatibility: "native",
  authenticationState: "authenticated", endpoint: "", ownerManaged: false, supportsLogin: true, loginMethods: ["deviceCode"],
  supportsLogout: true, supportsRefresh: true, credentialSurfaces: [], capabilities: new Set()
};
const session: SessionView = { id: "task-one", backendId: model.backendId, targetId: "target-one", name: "Task one", state: "idle",
  pinned: false, archived: false, generation: 1n, fastMode: false, permissionMode: "ask", planMode: false, updatedAt: 0, model };
const backend: BackendView = { id: model.backendId, name: "Backend one", version: "1", health: "healthy", capabilities: new Map([
  ["input.text", { name: "input.text", supported: true, options: [] }], ["turn.abort", { name: "turn.abort", supported: true, options: [] }]
]) };

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("requestAnimationFrame", () => 0); });
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.replaceChildren(); vi.unstubAllGlobals();
});

describe("Composer model authorization", () => {
  it("shows quota from the exact local subscription before any task usage and retires it on route change", async () => {
    const read = vi.fn<AppController["refreshProviderAccountUsage"]>().mockResolvedValue(undefined);
    const view = await mount(undefined, undefined, read);
    const subscription = { ...provider, kind: "subscription" as const, capabilities: new Set(["provider.account_usage"]),
      accountUsage: { primaryWindow: { usedPercent: 10, windowMinutes: 300, capacity: { status: "warming" as const, sampleCount: 1, observedDeltaPercent: 4, requiredDeltaPercent: 10, currentWindowUsd: 3, currentWindowTokens: 1000, updatedAt: Date.now() } }, modelWindows: [{ modelId: model.modelId, displayName: "Current model quota", window: { usedPercent: 30, windowMinutes: 10_080, capacity: { status: "ready" as const, fullUsd: 200, remainingUsd: 140, fullTokens: 40_000_000, remainingTokens: 28_000_000,
    sampleCount: 4, observedDeltaPercent: 28, requiredDeltaPercent: 10, currentWindowUsd: 100, currentWindowTokens: 20_000_000,
    cacheReadRatio: 0.8, updatedAt: Date.now() } } }] } };
    const unrelated = { ...subscription, backendId: "different-backend",
      accountUsage: { modelWindows: [{ modelId: model.modelId, displayName: "Other account quota", window: { usedPercent: 90 } }] } };
    await view.render([unrelated, subscription]);
    expect(read).toHaveBeenCalledExactlyOnceWith(model.backendId, model.providerId, expect.any(AbortSignal));
    const uses = view.host.querySelector<HTMLButtonElement>(".composer-account-usage > button")!;
    expect(uses.textContent).toBe("70% remaining");
    await act(async () => uses.click());
    const region = view.host.querySelector(".composer-account-usage [role='region']");
    expect(region?.textContent).toContain("Current model quota");
    expect(region?.textContent).not.toContain("Other account quota");
    expect(region?.textContent).toContain("~$140");
    expect(region?.textContent).toContain("~$200");
    expect(region?.textContent).toContain("40M");
    expect(region?.textContent).not.toContain("Learning");
    const signal = read.mock.calls[0]![2]!;
    await view.render([unrelated, subscription], { ...session, model: { ...model, source: {
      kind: "group", displayName: "Group", nodeId: "", nodeName: "", nativeAdapterKind: "codex", groupMemberCount: 2, grouped: true
    } } });
    expect(signal.aborted).toBe(true);
    expect(view.host.querySelector(".composer-account-usage")).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("keeps canonical Partner input, draft and Stop while profile settings own runtime and workspace controls", async () => {
    const partnerProfile: PartnerProfileView = { id: "partner", canonicalSessionId: session.id, homeTargetId: session.targetId, displayName: "Aster", description: "", avatar: "mint-crane",
      revision: 1n, profileVersion: 1n, lifecycle: "active", initializationState: "ready", invitationStage: "ready", identitySource: "Aster", templateId: "general",
      capabilities: { modelChain: [{ backendId: model.backendId, providerId: model.providerId, modelId: model.modelId, fastMode: false }], permissionMode: "ask", planMode: false },
      usesDirectoryDefaults: false, createdAt: 1, updatedAt: 1, activity: { partnerId: "partner", readThroughCursor: 0n, readUpdatedAt: 0, unreadReplyCount: 0, artifactCount: 0, activeDelegationCount: 0 } };
    const view = await mount(partnerProfile);
    const editor = view.host.querySelector("textarea");
    expect(editor?.getAttribute("placeholder")).toBe("partners.messagePlaceholder");
    expect(view.host.querySelector(".composer-statusbar")).toBeNull();
    expect(view.host.querySelector("[data-runtime-controls]")).toBeNull();
    expect(view.draft()).toBe("Keep this draft");
    expect(view.send().disabled).toBe(false);
    await view.render([provider], { ...session, state: "running", activeRunId: "run-one" });
    expect(view.host.querySelector("textarea")).toBe(editor);
    expect(view.draft()).toBe("Keep this draft");
    expect(view.host.querySelector("[aria-label='common.stop']")).not.toBeNull();
  });
  it("routes gamepad commands through the live composer, preserves attachment policy, and sends a draft only once", async () => {
    const view = await mount();
    view.host.className = "new-task-page";
    const file = view.host.querySelector<HTMLInputElement>("input[type='file']")!;
    const pick = vi.spyOn(file, "click").mockImplementation(() => undefined);
    await act(async () => { dispatchGamepadOwnedAction(document, "add-photos"); dispatchGamepadOwnedAction(document, "add-files"); });
    expect(pick).not.toHaveBeenCalled();
    const fileBackend = { ...backend, capabilities: new Map([...backend.capabilities, ["input.file", { name: "input.file", supported: true, options: [] }]]) };
    const attachmentsBackend = { ...fileBackend, capabilities: new Map([...fileBackend.capabilities, ["input.image", { name: "input.image", supported: true, options: [] }]]) };
    await view.render([provider], session, fileBackend);
    await act(async () => { dispatchGamepadOwnedAction(document, "add-photos"); dispatchGamepadOwnedAction(document, "add-files"); });
    expect(pick).toHaveBeenCalledOnce();
    await view.render([provider], { ...session, model: visionModel }, attachmentsBackend);
    await act(async () => { dispatchGamepadOwnedAction(document, "add-photos"); dispatchGamepadOwnedAction(document, "add-files"); });
    expect(pick).toHaveBeenCalledTimes(3);
    await view.render([provider], { ...session, model: visionModel }, attachmentsBackend, true);
    await act(async () => { dispatchGamepadOwnedAction(document, "submit"); dispatchGamepadOwnedAction(document, "add-photos"); dispatchGamepadOwnedAction(document, "add-files"); });
    expect(view.api.send).not.toHaveBeenCalled(); expect(pick).toHaveBeenCalledTimes(3);
    await view.render([provider], { ...session, model: visionModel }, attachmentsBackend, false, undefined, "disconnected");
    await act(async () => { dispatchGamepadOwnedAction(document, "add-photos"); dispatchGamepadOwnedAction(document, "add-files"); });
    expect(pick).toHaveBeenCalledTimes(3);
    await view.render([provider]);
    await act(async () => {
      dispatchGamepadOwnedAction(document, "submit"); dispatchGamepadOwnedAction(document, "submit");
      await Promise.all(view.actions);
    });
    expect(view.api.send).toHaveBeenCalledOnce();
    expect(view.api.send).toHaveBeenCalledWith(session.id, expect.objectContaining({ text: "Keep this draft" }), { expectedGeneration: session.generation });
    expect(view.draft()).toBe("");
    await act(async () => { dispatchGamepadOwnedAction(document, "open-commands"); });
    expect(document.body.textContent).toContain("/help");
  });

  it("retires a native chooser result when the owning task changes and leaves a cancelled draft untouched", async () => {
    const view = await mount();
    view.host.className = "new-task-page";
    const attachmentsBackend = { ...backend, capabilities: new Map([...backend.capabilities, ["input.file", { name: "input.file", supported: true, options: [] }]]) };
    await view.render([provider], session, attachmentsBackend);
    const file = view.host.querySelector<HTMLInputElement>("input[type='file']")!;
    vi.spyOn(file, "click").mockImplementation(() => undefined);

    await act(async () => { dispatchGamepadOwnedAction(document, "add-files"); });
    Object.defineProperty(file, "files", { configurable: true, value: [new File(["late"], "late.txt", { type: "text/plain" })] });
    await view.render([provider], { ...session, id: "task-two" }, attachmentsBackend);
    await act(async () => file.dispatchEvent(new Event("change", { bubbles: true })));
    expect(view.host.textContent).not.toContain("late.txt");
    expect(view.draft()).toBe("Keep this draft");
    expect(view.api.send).not.toHaveBeenCalled();

    const currentFile = view.host.querySelector<HTMLInputElement>("input[type='file']")!;
    await act(async () => { dispatchGamepadOwnedAction(document, "add-files"); });
    Object.defineProperty(currentFile, "files", { configurable: true, value: [] });
    await act(async () => currentFile.dispatchEvent(new Event("change", { bubbles: true })));
    expect(view.draft()).toBe("Keep this draft");
    expect(view.api.send).not.toHaveBeenCalled();
  });

  it("gates the native default with its Backend authentication while leaving unrelated provider states out of the decision", async () => {
    const view = await mount();
    const nativeSession = { ...session, model: undefined };
    for (const authenticationState of ["signedOut", "pending", "expired", "refreshing", "error", "unknown"] as const) {
      await view.render([provider], nativeSession, { ...backend, authenticationState });
      expect(view.send().disabled, authenticationState).toBe(true);
      expect(view.host.querySelector('.composer__source-notice')?.textContent).toContain(`providerAuth.${authenticationState}`);
      expect(view.draft()).toBe("Keep this draft");
    }
    for (const authenticationState of ["authenticated", "notRequired"] as const) {
      await view.render([{ ...provider, authenticationState: "expired" }], nativeSession, { ...backend, authenticationState });
      expect(view.send().disabled, authenticationState).toBe(false);
      expect(view.host.querySelector('.composer__source-notice')).toBeNull();
    }
    expect(view.api.send).not.toHaveBeenCalled();
    await act(async () => { view.send().click(); await Promise.all(view.actions); });
    expect(view.api.send).toHaveBeenCalledOnce();
  });

  it("restores the native-default draft when its authorization expires during durable clearing", async () => {
    const view = await mount();
    const nativeSession = { ...session, model: undefined };
    await view.render([provider], nativeSession, { ...backend, authenticationState: "authenticated" });
    let release!: () => void;
    vi.mocked(view.api.saveDraft).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await act(async () => view.send().click());
    await view.render([provider], nativeSession, { ...backend, authenticationState: "expired" });
    await act(async () => { release(); await Promise.all(view.actions); });
    expect(view.api.send).not.toHaveBeenCalled();
    expect(view.draft()).toBe("Keep this draft");
    await view.render([provider], nativeSession, { ...backend, authenticationState: "authenticated" });
    expect(view.send().disabled).toBe(false);
    expect(view.api.send).not.toHaveBeenCalled();
  });

  it("releases both image previews when a submitted draft is rejected after switching tasks", async () => {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL(blob: Blob): string { return `blob:${(blob as File).name}`; }
      static override revokeObjectURL = revokeObjectURL;
    });
    const view = await mount();
    const source = { ...session, id: "image-task", model: visionModel };
    const imageBackend = { ...backend, capabilities: new Map([...backend.capabilities, ["input.image", { name: "input.image", supported: true, options: [] }]]) };
    const file = (name: string) => new File(["frame"], name, { type: "image/png" });
    const photo = { id: "photo", kind: "image" as const, file: file("photo.png") };
    const screenshot = { id: "capture", kind: "image" as const, file: file("capture.png") };
    const comment = { id: "note", markerNumber: 1, pageUrl: "https://example.test/", comment: "Review this",
      target: { kind: "element" as const, point: { x: 10, y: 20 }, viewport: { width: 800, height: 600 } }, screenshot };
    vi.mocked(view.api.readDraftSnapshot).mockResolvedValueOnce({ revision: 2, draft: {
      text: "Two images", attachments: [photo], browserComments: [comment], mentions: [], deliveryMode: "prompt"
    } });
    vi.mocked(view.api.readDraft).mockResolvedValueOnce(undefined);
    const rejected = deferred<void>();
    vi.mocked(view.api.send).mockImplementationOnce(() => rejected.promise);
    await view.render([provider], source, imageBackend);
    expect(view.draft()).toBe("Two images");
    await act(async () => view.send().click());
    expect(view.api.send).toHaveBeenCalledOnce();
    await view.render([provider], session);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    await act(async () => { rejected.reject(new Error("Send rejected")); await Promise.all(view.actions); });
    expect(revokeObjectURL.mock.calls).toEqual([["blob:photo.png"], ["blob:capture.png"]]);
    expect(view.draft()).toBe("Keep this draft");
    expect(view.api.saveDraft).toHaveBeenCalledWith(source.id, expect.objectContaining({
      text: "Two images", attachments: [expect.objectContaining(photo)],
      browserComments: [expect.objectContaining({ id: comment.id, screenshot: expect.objectContaining(screenshot) })]
    }));
    expect(view.api.send).toHaveBeenCalledOnce();
  });

  it("applies one rejected-first-input recovery after an older draft hydration without duplicating it", async () => {
    const view = await mount();
    const rejected = { text: "Rejected first input", editorDocument: plainTextToComposerDocument("Rejected first input"), attachments: [], mentions: [], deliveryMode: "prompt" as const };
    const recovery = {
      eventId: 1,
      sessionId: session.id,
      input: rejected,
      draft: { ...rejected, text: "Rejected first input\n\nKeep this draft", editorDocument: plainTextToComposerDocument("Rejected first input\n\nKeep this draft") },
      revision: 2
    };

    await view.render([provider], session, backend, false, recovery);
    expect(view.draft()).toBe("Rejected first input\n\nKeep this draft");
    await view.render([provider], session, backend, false, recovery);
    expect(view.draft()).toBe("Rejected first input\n\nKeep this draft");
  });

  it("uses only the selected route's authentication and keeps Stop reachable while that route needs recovery", async () => {
    const view = await mount();
    await view.render([{ ...provider, backendId: "other-backend", authenticationState: "expired" }, provider]);
    expect(view.send().disabled).toBe(false);
    expect(view.host.querySelector('.composer__source-notice')).toBeNull();
    await view.render([{ ...provider, authenticationState: "refreshing" }]);
    expect(view.send().disabled).toBe(true);
    expect(view.host.querySelector('.composer__source-notice')?.textContent).toContain("providerAuth.refreshing");
    expect(view.host.querySelector<HTMLButtonElement>('.composer__source-notice button')?.disabled).toBe(true);
    expect(view.draft()).toBe("Keep this draft");
    await view.render([{ ...provider, authenticationState: "expired" }], { ...session, state: "running", activeRunId: "run-one" });
    const stop = view.host.querySelector<HTMLButtonElement>('button[aria-label="common.stop"]')!;
    expect(stop.disabled).toBe(false);
    await act(async () => stop.click());
    expect(view.stop).toHaveBeenCalledOnce();
    expect(view.api.send).not.toHaveBeenCalled();
    await view.render([{ ...provider, authenticationState: "notRequired", kind: "localKeyless" }]);
    expect(view.host.querySelector('.composer__source-notice')).toBeNull();
    expect(view.send().disabled).toBe(false);
  });

  it("shows provider restart and ordinary reconnect progress without granting send access", async () => {
    const view = await mount();
    const source = { kind: "device" as const, nativeAdapterKind: "codex", displayName: "Original", nodeId: "node",
      nodeName: "Computer", groupMemberCount: 0, grouped: false };
    const assigned = { ...session, model: { ...model, source, available: false } };
    const unavailable = { ...backend, health: "unavailable" as const };
    for (const providerRestarting of [true, false]) {
      const maximumAttempts = providerRestarting ? 6 : 5;
      await view.render([provider], { ...assigned, providerReconnect: { attempt: maximumAttempts, maximumAttempts, providerRestarting } }, unavailable);
      expect(view.send().disabled).toBe(true);
      expect(view.host.textContent).toContain(providerRestarting ? "modelPicker.providerRestarting" : "modelPicker.providerReconnecting");
    }
    await view.render([provider], assigned, unavailable);
    expect(view.host.textContent).not.toContain("modelPicker.providerReconnecting");
  });

  it("queues only an assigned offline Codex prompt with current owner permission", async () => {
    const rebalance = vi.fn(), view = await mount(undefined, rebalance);
    const source = { kind: "device" as const, nativeAdapterKind: "codex", displayName: "Original", nodeId: "node",
      nodeName: "Computer", groupMemberCount: 0, grouped: false };
    const assigned = { ...session, model: { ...model, source, available: false }, pairedCodexReconnect: true };
    const unavailable = { ...backend, health: "unavailable" as const };
    for (const blocked of [{ ...assigned, pairedCodexReconnect: false }, { ...assigned, archived: true },
      ...[{ ...source, grouped: true }, { ...source, kind: "share" as const }, { ...source, nativeAdapterKind: "pi" }]
        .map(other => ({ ...assigned, model: { ...assigned.model, source: other } }))]) {
      await view.render([provider], blocked, unavailable);
      expect(view.send().disabled).toBe(true);
    }
    await view.render([{ ...provider, authenticationState: "expired" }], assigned, unavailable);
    expect(view.send().disabled).toBe(true);
    await view.render([provider], assigned, unavailable);
    expect(view.send().disabled).toBe(false);
    expect(view.host.querySelector(".composer__source-notice")?.textContent).toContain("modelPicker.pairedCodexReconnect");
    await act(async () => { view.send().click(); await Promise.all(view.actions); });
    expect(rebalance).not.toHaveBeenCalled();
    expect(view.api.send).toHaveBeenCalledOnce();
    expect(vi.mocked(view.api.send).mock.calls[0]!.slice(0, 2)).toEqual([session.id, expect.objectContaining({ text: "Keep this draft" })]);
  });

  it("recovers a revoked shared model from the current task composer and keeps the original draft", async () => {
    const view = await mount();
    const grant = { joinId: "original-share", backendId: model.backendId, providerId: model.providerId,
      providerName: "Original received share", state: "removed" };
    const list = vi.fn(async () => create(ListProviderSharesResponseSchema, { received: [grant] }));
    const refresh = vi.fn(async () => create(RefreshProviderSharingResponseSchema, { received: [grant] }));
    const reload = vi.fn(async () => undefined), refreshProviderModels = vi.fn(async () => undefined);
    Object.assign(view.api, { providerSharing: { list, refresh }, refresh: reload, refreshProviderModels });
    await view.render([{ ...provider, authenticationState: "expired" }], {
      ...session, model: { ...model, available: false },
    });
    const notice = view.host.querySelector(".composer__source-notice")!;
    const button = (label: string) => [...notice.querySelectorAll("button")].find(candidate => candidate.textContent === label)!;
    expect(notice.textContent).toContain("modelPicker.shareRemoved");
    expect(notice.textContent).toContain(grant.providerName);
    expect(notice.textContent).not.toContain("providerLogin.signIn");
    expect(view.send().disabled).toBe(true);
    expect(view.draft()).toBe("Keep this draft");
    await act(async () => button("modelPicker.checkSource").click());
    expect(refresh).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(refreshProviderModels).not.toHaveBeenCalled();
    const url = window.location.href;
    try {
      await act(async () => button("modelPicker.connectSource").click());
      expect(window.location.hash).toBe("#/settings/sharing");
      expect(view.api.send).not.toHaveBeenCalled();
    } finally { window.history.replaceState(null, "", url); }
  });

  it("retires a send when authorization expires during durable draft clearing and restores the draft", async () => {
    const view = await mount();
    let release!: () => void;
    vi.mocked(view.api.saveDraft).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await act(async () => view.send().click());
    expect(view.api.send).not.toHaveBeenCalled();
    expect(view.draft()).toBe("");
    await view.render([{ ...provider, authenticationState: "expired" }]);
    await act(async () => { release(); await Promise.all(view.actions); });
    expect(view.api.send).not.toHaveBeenCalled();
    expect(view.draft()).toBe("Keep this draft");
    expect(view.api.saveDraft).toHaveBeenLastCalledWith(session.id, expect.objectContaining({ text: "Keep this draft" }));
    expect(view.send().disabled).toBe(true);
  });
});

describe("Composer quota balancing confirmation", () => {
  const suggestion: ProviderGroupRebalanceView = { suggestionKey: `rebalance_${"a".repeat(64)}`, fromLabel: "Current computer", toLabel: "Other computer", generation: 1n, automatic: false };
  const action = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label)!;

  it("keeps the original draft until explicit consent and submits the fixed choice with the original send", async () => {
    const read = vi.fn(async () => suggestion), view = await mount(undefined, read);
    await act(async () => view.send().click());
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Other computer");
    expect(view.draft()).toBe("Keep this draft"); expect(view.api.send).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(session.id, 1n, expect.any(AbortSignal));
    await act(async () => document.querySelector<HTMLButtonElement>('button[role="checkbox"]')!.click());
    await act(async () => { action("Switch and send").click(); await Promise.all(view.actions); await Promise.all(view.actions); });
    expect(view.api.send).toHaveBeenCalledExactlyOnceWith(session.id, expect.objectContaining({ text: "Keep this draft" }),
      { expectedGeneration: 1n, providerGroupRebalance: { suggestionKey: suggestion.suggestionKey, remember: true } });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it.each(["Cancel", "Keep this account"])("preserves the original draft/route choice on %s", async label => {
    const view = await mount(undefined, vi.fn(async () => suggestion));
    await act(async () => view.send().click()); expect(view.draft()).toBe("Keep this draft");
    await act(async () => { action(label).click(); await Promise.all(view.actions); await Promise.all(view.actions); });
    if (label === "Cancel") {
      expect(view.api.send).not.toHaveBeenCalled(); expect(view.draft()).toBe("Keep this draft"); expect(view.send().disabled).toBe(false);
    } else expect(view.api.send).toHaveBeenCalledExactlyOnceWith(session.id, expect.objectContaining({ text: "Keep this draft" }), { expectedGeneration: 1n });
  });

  it("retires delayed quota results when the original native generation changes without clearing or sending", async () => {
    let release!: (value: ProviderGroupRebalanceView) => void;
    const read = vi.fn(() => new Promise<ProviderGroupRebalanceView>(resolve => { release = resolve; })), view = await mount(undefined, read);
    await act(async () => view.send().click()); expect(read).toHaveBeenCalledOnce();
    await view.render([provider], { ...session, generation: 2n });
    await act(async () => { release(suggestion); await Promise.all(view.actions); });
    expect(view.api.send).not.toHaveBeenCalled(); expect(view.draft()).toBe("Keep this draft");
    expect(document.querySelector('[role="alertdialog"]')).toBeNull(); expect(view.send().disabled).toBe(false);
  });

  it("uses the original send when a read-only suggestion is unavailable and honors a remembered fixed proposal", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("quota read unavailable")).mockResolvedValueOnce({ ...suggestion, automatic: true });
    const view = await mount(undefined, read);
    await act(async () => { view.send().click(); await Promise.all(view.actions); await Promise.all(view.actions); });
    expect(view.api.send).toHaveBeenCalledExactlyOnceWith(session.id, expect.objectContaining({ text: "Keep this draft" }), { expectedGeneration: 1n });
    await view.render([provider], { ...session, id: "remembered-task" });
    await act(async () => { view.send().click(); await Promise.all(view.actions); await Promise.all(view.actions); });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(view.api.send).toHaveBeenLastCalledWith("remembered-task", expect.objectContaining({ text: "Keep this draft" }),
      { expectedGeneration: 1n, providerGroupRebalance: { suggestionKey: suggestion.suggestionKey, remember: false } });
  });
});

async function mount(partnerProfile?: PartnerProfileView, readRebalance?: AppController["readTaskProviderGroupRebalance"], refreshUsage?: AppController["refreshProviderAccountUsage"]) {
  const initial = emptySnapshot();
  const api = { state: { connectionState: "connected", effectiveLocale: "en", snapshot: { ...initial, sessions: [session], providers: [provider] }, preferences: DEFAULT_UI_PREFERENCES },
    ...(readRebalance === undefined ? {} : { readTaskProviderGroupRebalance: readRebalance }),
    ...(refreshUsage === undefined ? {} : { refreshProviderAccountUsage: refreshUsage }),
    readDraft: vi.fn(async () => ({ text: "Keep this draft" })),
    readDraftSnapshot: vi.fn(async () => ({ revision: 1, draft: { text: "Keep this draft", attachments: [], mentions: [], deliveryMode: "prompt" as const } })),
    saveDraft: vi.fn(async () => undefined), send: vi.fn(async () => undefined),
    getVoiceInputCapabilities: vi.fn(async () => ({})),
    listPartners: vi.fn(async () => ({ partners: partnerProfile === undefined ? [] : [partnerProfile], directory: { revision: 1n, activeCount: 1, archivedCount: 0, errorCount: 0, updatedAt: 1, templates: [] } })),
    listPartnerSessions: vi.fn(async () => [{ partnerId: "partner", sessionId: session.id, role: "canonical", available: true, deleted: false, profileVersion: 1n }])
  } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host); roots.push(root);
  const actions: Promise<unknown>[] = []; const stop = vi.fn();
  const render = async (providers: readonly ProviderRuntimeView[], currentSession = session, currentBackend = backend, readOnly = false, rejectedFirstInputRecovery?: AppController["state"]["rejectedFirstInputRecovery"], connectionState: AppController["state"]["connectionState"] = "connected") => act(async () => {
    const controller: AppController = { ...api, state: { ...api.state, ready: true, connectionState, snapshot: { ...api.state.snapshot, sessions: [currentSession], providers }, ...(rejectedFirstInputRecovery === undefined ? {} : { rejectedFirstInputRecovery }) } };
    const content = <Composer controller={controller} session={currentSession} backend={currentBackend}
    readOnly={readOnly}
    autoFocus={false} queue={[]} extraDirectories={[]} resources={[]} commands={[]} messageHistory={[]}
    controls={<span data-runtime-controls>Runtime controls</span>}
    t={(key, values) => key === "settings.providerGroups.remaining" ? translate("en", key, values) : key} runAction={(_key, action) => { actions.push(action().catch(() => undefined)); }} onLocalSend={() => undefined} onStop={stop} />;
    root.render(partnerProfile === undefined ? content : <PartnerConversationProvider controller={controller} session={currentSession} active t={(key) => key}>{content}</PartnerConversationProvider>);
  });
  await render([provider]);
  return { api, host, render, actions, stop,
    send: () => host.querySelector<HTMLButtonElement>('.send-button')!, draft: () => host.querySelector<HTMLTextAreaElement>('textarea')!.value };
}
