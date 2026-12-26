// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import type { AppShortcutOverrides } from "../app-shortcuts.js";
import { dispatchGamepadOwnedAction, type GamepadOwnedAction } from "../gamepad-actions.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { emptySnapshot, type BackendView, type ModelView, type SessionView, type TargetView, type TimelineItemView } from "../model.js";
import { SessionPane } from "./SessionPane.js";

vi.mock("./Composer.js", () => ({ Composer: () => <button>Message input</button> }));
vi.mock("./ModelPicker.js", async load => {
  const actual = await load<typeof import("./ModelPicker.js")>();
  return { ModelPicker: (props: import("./ModelPicker.js").ModelPickerProps) => props.className === "control-select" ? null : <actual.ModelPicker {...props} /> };
});
const roots: Root[] = [];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  // Give the real virtualized Timeline a viewport. A pane-level fork
  // handler alone cannot say which retained rows have an available action.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("timeline") ? 640 : 80;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(656);
});
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  vi.restoreAllMocks();
  document.body.replaceChildren(); document.body.className = ""; Reflect.deleteProperty(window.navigator, "clipboard"); vi.unstubAllGlobals();
});
const model: ModelView = { backendId: "backend", providerId: "provider", providerName: "Provider", modelId: "model", name: "Model", available: true, supportsImages: false,
  supportsFast: true, efforts: ["low", "medium", "high"], inputModalities: ["text"], outputModalities: ["text"], contextWindow: 8192, maximumOutputTokens: 2048,
  inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD" };
const session: SessionView = { id: "task", backendId: "backend", targetId: "target", name: "Task", state: "idle", generation: 1n,
  pinned: false, archived: false, updatedAt: 1, fastMode: false, planMode: false, permissionMode: "ask", effort: "medium", model };
const backend: BackendView = { id: "backend", name: "Backend", health: "healthy", version: "1", capabilities: new Map(
  ["model.effort", "model.fast_mode", "plan_mode", "turn.abort", "session.fork", "session.clone"].map((name) => [name, { name, supported: true, options: [] }])) };
const message: TimelineItemView = { id: "message", kind: "assistant", text: "Finished response", nativeEntryId: "native-entry", sourceEventId: "event", sequence: 1n, createdAt: 1 };
const learningRun = { id: "learning", revision: 1n, state: "distilling" as const, sourceKind: "session" as const,
  backendId: "backend", targetId: "target", sourceSessionId: "task", distillationSessionId: "distillation",
  summary: "", createdAt: 1, updatedAt: 1, expiresAt: 100 };

describe("session gamepad actions", () => {
  it.each(["manual", "retained", "late"])("hands the selected user message to the chosen history route (%s)", async mode => {
    const view = await mount();
    const retained = mode !== "manual";
    const source = { ...session, generation: retained ? 2n : 1n, historyForkSourceAllowed: true };
    const prompt = { ...message, kind: "user" as const, text: "Resume this prompt", sourceSessionGeneration: 1n,
      nativeEntryId: retained ? message.nativeEntryId : undefined, nativeParentEntryId: retained ? "original-parent" : undefined };
    const destination = { ...backend, id: "hosted-approved", name: "Pi · Design Computer",
      capabilities: new Map(["input.text", "model.switch", "model.remote_execution"].map(name => [name, { name, supported: true, options: [] }])) };
    const selectedModel = { ...model, backendId: destination.id, providerId: "studio", providerName: "Studio", modelId: "m2", name: "Studio Model",
      source: { kind: "device" as const, displayName: "Design Computer", nodeId: "paired", nodeName: "Design Computer", nativeAdapterKind: "pi", groupMemberCount: 0, grouped: false } };
    const available = { ...emptySnapshot(), generation: 1n, sessions: [source], backends: [destination],
      providers: [{ id: "studio", backendId: destination.id, name: "Studio", authenticationState: "notRequired" as const, kind: "managed" as const,
        compatibility: "native" as const, endpoint: "", ownerManaged: true, supportsLogin: false, supportsLogout: false, supportsRefresh: false,
        loginMethods: [], credentialSurfaces: [], capabilities: new Set<string>() }],
      models: [selectedModel], timelineBySession: new Map([[source.id, [prompt]]]) };
    const sourceBackend = retained ? backend : { ...backend, health: "unavailable" as const, capabilities: new Map() };
    const hint = { backendId: destination.id, providerId: "studio", modelId: "m2", fastMode: false };
    let resolve!: (target: typeof hint) => void;
    if (mode === "retained") view.api.readHistoryForkSource.mockResolvedValueOnce(hint);
    if (mode === "late") view.api.readHistoryForkSource.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await view.render(source, sourceBackend, false, { snapshot: available }, [prompt]);
    await act(async () => view.host.querySelector<HTMLButtonElement>('button[aria-label="timeline.forkFromHere"]')!.click());
    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-message-fork-confirm]')!;
    expect(dialog.querySelector('[aria-label="timeline.forkMethod"]')?.textContent).toContain("timeline.forkHistory");
    expect(view.api.forkMessage).not.toHaveBeenCalled();
    if (retained) expect(view.api.readHistoryForkSource).toHaveBeenCalledExactlyOnceWith({ sessionId: source.id,
      expectedGeneration: 2n, messageId: prompt.id, eventId: prompt.sourceEventId }, expect.any(AbortSignal));
    else expect(view.api.readHistoryForkSource).not.toHaveBeenCalled();
    if (mode !== "retained") {
      expect(confirm.disabled).toBe(true);
      await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="timeline.forkBackend"]')!.click());
      await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(option => option.textContent === destination.name)!.click());
      if (mode === "late") {
        expect(view.api.readHistoryForkSource.mock.calls[0]![1].aborted).toBe(true);
        await act(async () => resolve(hint));
        expect(confirm.disabled).toBe(true);
      }
      await act(async () => dialog.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
      const row = [...document.querySelectorAll<HTMLElement>(".model-picker__row")].find(candidate => candidate.textContent?.includes("Studio Model"));
      expect(row).toBeDefined();
      await act(async () => row!.click());
    }
    expect(confirm.disabled).toBe(false);
    await act(async () => confirm.click());
    await view.flush();
    expect(view.api.forkMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceSessionId: source.id,
      sourceGeneration: source.generation.toString(), backendId: source.backendId, targetId: source.targetId, nativeEntryId: "", eventId: prompt.sourceEventId,
      messageId: prompt.id, historyTarget: expect.objectContaining({ backendId: destination.id, providerId: "studio", modelId: "m2", fastMode: false }),
      draft: expect.objectContaining({ text: "Resume this prompt" }) }), expect.any(Function), false);
    const revoked = { ...source, historyForkSourceAllowed: undefined };
    await view.render(revoked, sourceBackend, false, { snapshot: { ...available, sessions: [revoked] } }, [prompt]);
    expect(view.host.querySelector('button[aria-label="timeline.forkFromHere"]')).toBeNull();
    await view.action("fork-task");
    expect(document.querySelector("[data-message-fork-confirm]")).toBeNull();
    expect(view.api.forkMessage).toHaveBeenCalledTimes(1);
    if (retained) {
      await view.render(revoked, sourceBackend, false, {}, [{ ...prompt, sourceSessionGeneration: revoked.generation }]);
      expect(view.host.querySelector('button[aria-label="timeline.forkFromHere"]')).not.toBeNull();
    }
  });

  it("applies bounded reasoning and Fast changes to the current model and prevents overlapping model updates", async () => {
    const view = await mount();
    let complete!: () => void;
    view.api.setModel.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
    await view.action("effort-increase"); await view.action("toggle-fast");
    expect(view.api.setModel).toHaveBeenCalledExactlyOnceWith("task", "provider", "model", "high", false);
    await act(async () => { complete(); await Promise.all(view.pending); });
    await view.render({ ...session, effort: "high", fastMode: true });
    await view.action("effort-increase"); expect(view.api.setModel).toHaveBeenCalledOnce();
    await view.action("effort-decrease"); await view.flush();
    expect(view.api.setModel).toHaveBeenLastCalledWith("task", "provider", "model", "medium", true);
    await view.action("toggle-fast"); await view.flush();
    expect(view.api.setModel).toHaveBeenLastCalledWith("task", "provider", "model", "high", false);
    await view.action("toggle-plan"); await view.flush();
    expect(view.api.setPlanMode).toHaveBeenCalledExactlyOnceWith("task", true);
  });

  it("respects read-only and capability withdrawal while leaving the existing Stop owner available", async () => {
    const view = await mount();
    await view.render(session, { ...backend, capabilities: new Map() });
    await view.action("toggle-fast"); await view.action("toggle-plan"); await view.action("effort-increase");
    expect(view.api.setModel).not.toHaveBeenCalled(); expect(view.api.setPlanMode).not.toHaveBeenCalled();
    await view.render({ ...session, state: "running", activeRunId: "run" }, backend, true);
    await view.action("toggle-fast"); await view.action("toggle-pin"); await view.action("archive-task");
    expect(view.api.setModel).not.toHaveBeenCalled(); expect(view.api.pinSession).not.toHaveBeenCalled(); expect(view.archive).not.toHaveBeenCalled();
    await view.action("stop"); await view.flush(); expect(view.api.abort).toHaveBeenCalledExactlyOnceWith("run");
  });

  it("keeps side chat input and task actions while withholding immutable native controls", async () => {
    const view = await mount();
    const sideChat: SessionView = { ...session, derivationOrigin: {
      kind: "fork", sideChat: true, sourceSessionId: "parent",
      sourceSessionAvailable: true, sourceMessageAvailable: false
    } };
    await view.render(sideChat);
    await view.action("toggle-fast"); await view.action("effort-increase"); await view.action("toggle-plan");
    await view.action("fork-task");
    expect(view.api.setModel).not.toHaveBeenCalled();
    expect(view.api.setPlanMode).not.toHaveBeenCalled();
    expect(view.api.forkMessage).not.toHaveBeenCalled();
    expect(view.host.textContent).toContain("Message input");
    await view.action("toggle-pin"); await view.flush();
    expect(view.api.pinSession).toHaveBeenCalledExactlyOnceWith("task", true);
    await view.render({ ...sideChat, worktree: {
      leaseId: "0123456789abcdef01234567", workspaceId: "workspace", workingPath: "D:/independent",
      repositoryRoot: "D:/repository", branch: "joko/side-chat", sourceRef: "main",
      sourceCommit: "0123456789abcdef0123456789abcdef01234567", sourceStrategy: "explicit",
      sourceRefreshed: false, state: "active", acquiredAt: 1, updatedAt: 1
    } });
    await view.action("toggle-fast"); await view.flush();
    expect(view.api.setModel).toHaveBeenCalledOnce();
  });

  it.each(["succeeded", "failed", "pending"] as const)("checks a %s Side Chat from the previous task generation without dispatching it", async (state) => {
    const view = await mount();
    const record = { operationId: "original-side-chat", sourceSessionId: session.id, sourceGeneration: "1",
      backendId: session.backendId, targetId: session.targetId };
    const result = state === "succeeded" ? { state, sessionId: "confirmed-child", generation: 3n }
      : state === "failed" ? { state, error: "The old request was rejected", stateMayHaveChanged: false }
      : { state };
    view.api.readPendingSideChat.mockResolvedValue(record);
    view.api.readSideChatOperation.mockResolvedValue(result);
    await view.render({ ...session, generation: 2n, sideChatSourceAllowed: true });
    const button = (label: string) => [...view.host.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === label);

    expect(button("session.sideChatRetryOriginal")).toBeUndefined();
    await act(async () => button("session.sideChatCheck")!.click());
    await view.flush();
    expect(view.api.readSideChatOperation).toHaveBeenCalledExactlyOnceWith(record);
    expect(view.api.openSideChat).not.toHaveBeenCalled();
    if (state === "succeeded") {
      expect(view.api.adoptPendingSideChat).toHaveBeenCalledExactlyOnceWith(record, result, false, expect.any(Function));
      expect(view.api.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "confirmed-child" });
      expect(button("session.sideChatCheck")).toBeUndefined();
    } else {
      expect(view.api.navigate).not.toHaveBeenCalled();
      expect(view.api.adoptPendingSideChat).not.toHaveBeenCalled();
      if (state === "failed") {
        expect(button("session.sideChatStartAgain")).toBeUndefined();
        await act(async () => button("session.sideChatClearFailed")!.click());
        await view.flush();
        expect(view.api.savePendingSideChat).toHaveBeenCalledExactlyOnceWith(session.id, record, undefined);
        expect(button("session.sideChatCheck")).toBeUndefined();
      } else {
        expect(button("session.sideChatClearFailed")).toBeUndefined();
        expect(view.api.savePendingSideChat).not.toHaveBeenCalled();
      }
    }
  });

  it("delegates archive and copy to their existing owners and opens the fork confirmation before dispatch", async () => {
    const view = await mount();
    await view.action("toggle-pin"); await view.flush(); expect(view.api.pinSession).toHaveBeenCalledExactlyOnceWith("task", true);
    await view.action("archive-task"); expect(view.archive).toHaveBeenCalledOnce();
    await view.action("copy-task-link"); expect(view.copy).toHaveBeenCalledOnce();
    await view.action("fork-task");
    expect(document.querySelector("[data-message-fork-confirm='true']")).not.toBeNull();
    expect(view.api.forkMessage).not.toHaveBeenCalled();
    await view.action("approve"); expect(view.api.forkMessage).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>("[data-message-fork-confirm='true']")!.click());
    await view.flush(); expect(view.api.forkMessage).toHaveBeenCalledOnce();
    expect(view.api.forkMessage.mock.calls[0]?.[0]).toMatchObject({ sourceSessionId: "task", nativeEntryId: "native-entry" });
    expect(view.api.loadSessionTimelineAround).not.toHaveBeenCalled();
  });

  it("forks an already loaded cold user message from its durable event and native parent", async () => {
    const view = await mount();
    const coldMessage: TimelineItemView = {
      ...message, kind: "user", id: "user-entry", messageId: "user-entry", nativeEntryId: "user-entry",
      text: "Cold prompt", nativeParentEntryId: "native-parent"
    };
    await view.render(session, backend, false, {}, [coldMessage], []);
    view.api.loadSessionTimelineAround.mockResolvedValueOnce([coldMessage]);

    await view.derive("fork");
    await view.flush();

    expect(view.api.loadSessionTimelineAround).toHaveBeenCalledExactlyOnceWith("task", "event");
    expect(view.api.forkMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sourceSessionId: "task", nativeEntryId: "native-parent", displayName: "session.branchSuffix",
      messageId: "user-entry", eventId: "event", draft: expect.objectContaining({ text: "Cold prompt" })
    }), expect.any(Function), false);
    expect(view.api.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "forked" });
  });

  it("checks the original receipt without reopening cold history after interruption", async () => {
    const view = await mount();
    const record = { operationId: "552f5acb-0097-41e6-b653-03bd7010294e", sourceSessionId: "task", sourceGeneration: "1",
      backendId: session.backendId, targetId: session.targetId, nativeEntryId: "native-entry", messageId: "message", eventId: "event", displayName: "Original branch" };
    view.api.readPendingMessageFork.mockResolvedValueOnce(record);
    view.api.loadSessionTimelineAround.mockRejectedValue(new Error("Source execution device offline"));
    await view.render(session, backend, false, {}, [message], []);
    await view.derive("fork");
    await view.flush();
    expect(view.api.loadSessionTimelineAround).not.toHaveBeenCalled();
    expect(view.api.forkMessage).toHaveBeenCalledExactlyOnceWith(record, expect.any(Function), true);
    expect(view.api.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "forked" });
  });

  it.each(["event", "message", "boundary", "generation", "missing"] as const)("rejects a cold fork when the history read changes its %s", async (change) => {
    const view = await mount();
    const coldMessage = { ...message, messageId: "original-message" };
    const history = change === "missing" ? [] : [{
      ...coldMessage,
      ...(change === "event" ? { sourceEventId: "other-event" } : {}),
      ...(change === "message" ? { messageId: "other-message" } : {}),
      ...(change === "generation" ? { sourceSessionGeneration: 1n } : {}),
      ...(change === "boundary" ? { nativeEntryId: "other-boundary" } : {})
    }];
    await view.render(change === "generation" ? { ...session, generation: 2n } : session, backend, false, {}, [coldMessage], []);
    view.api.loadSessionTimelineAround.mockResolvedValueOnce(history);

    await view.derive("fork");
    await expect(view.flush()).rejects.toThrow("timeline.forkUnavailable");
    expect(view.api.forkMessage).not.toHaveBeenCalled();
  });

  it.each([true, false])("rechecks the stable assistant boundary during a running task with a later user row: %s", async (hasLaterUser) => {
    const view = await mount();
    const laterUser: TimelineItemView = { id: "later-user", sourceEventId: "later-event", kind: "user", sequence: 2n, createdAt: 2 };
    const running = { ...session, state: "running" as const, activeRunId: "later-run" };
    await view.render(running, backend, false, {}, [message, laterUser], []);
    view.api.loadSessionTimelineAround.mockResolvedValueOnce(hasLaterUser ? [message, laterUser] : [message]);

    await view.derive("fork");
    if (hasLaterUser) {
      await view.flush();
      expect(view.api.forkMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sourceSessionId: "task", nativeEntryId: "native-entry", displayName: "session.branchSuffix", messageId: "message", eventId: "event"
      }), expect.any(Function), false);
    } else {
      await expect(view.flush()).rejects.toThrow("timeline.forkBusy");
      expect(view.api.forkMessage).not.toHaveBeenCalled();
    }
  });

  it.each(["confirmation", "history read"] as const)("retires a cold message fork when its connection changes during %s", async (boundary) => {
    const view = await mount();
    await view.render(session, backend, false, {}, [message], []);
    await act(async () => view.host.querySelector<HTMLButtonElement>('button[aria-label="timeline.forkFromHere"]')!.click());
    const confirm = document.querySelector<HTMLButtonElement>("[data-message-fork-confirm='true']")!;
    let finishHistory!: (items: readonly TimelineItemView[]) => void;
    view.api.loadSessionTimelineAround.mockImplementationOnce(() => new Promise((resolve) => { finishHistory = resolve; }));
    if (boundary === "history read") {
      await act(async () => confirm.click());
      expect(view.api.loadSessionTimelineAround).toHaveBeenCalledOnce();
    }
    await view.render(session, backend, false, { connectionGeneration: 2 }, [message], []);
    if (boundary === "confirmation") {
      await act(async () => confirm.click());
      expect(view.api.loadSessionTimelineAround).not.toHaveBeenCalled();
    } else await act(async () => finishHistory([message]));
    await view.flush();
    expect(view.api.forkMessage).not.toHaveBeenCalled();
    expect(view.api.navigate).not.toHaveBeenCalled();
  });

  it("copies the complete current task through the configured gamepad action and reports the result", async () => {
    const view = await mount();
    const writeText = vi.fn(async (_value: string) => undefined);
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });
    view.api.loadSessionTimelinePage.mockResolvedValueOnce({ items: [
      { ...message, id: "user", kind: "user", text: "Question", sequence: 1n },
      { ...message, id: "answer", text: "Answer", sequence: 2n }
    ] });
    await view.action("copy-conversation-markdown");
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("## timeline.you\n\nQuestion\n\n## timeline.agent\n\nAnswer"));
    expect(view.api.loadSessionTimelinePage).toHaveBeenCalledExactlyOnceWith("task", undefined, 500);
    expect(view.host.textContent).toContain("session.conversationCopy.copied");
  });

  it("leaves the clipboard unchanged for empty or failed history and discards an old task response", async () => {
    const view = await mount();
    const writeText = vi.fn(async (_value: string) => undefined);
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });
    view.api.loadSessionTimelinePage.mockResolvedValueOnce({ items: [] });
    await view.action("copy-conversation-markdown");
    await vi.waitFor(() => expect(view.host.textContent).toContain("session.conversationCopy.empty"));
    expect(writeText).not.toHaveBeenCalled();
    view.api.loadSessionTimelinePage.mockRejectedValueOnce(new Error("offline"));
    await view.action("copy-conversation-markdown");
    await vi.waitFor(() => expect(view.host.textContent).toContain("session.conversationCopy.read-failed"));
    expect(writeText).not.toHaveBeenCalled();
    let resolvePage!: (value: { items: TimelineItemView[] }) => void;
    view.api.loadSessionTimelinePage.mockImplementationOnce(() => new Promise((resolve) => { resolvePage = resolve; }));
    await view.action("copy-conversation-markdown");
    await view.render({ ...session, id: "other-task" });
    await act(async () => resolvePage({ items: [message] }));
    expect(writeText).not.toHaveBeenCalled();
    expect(view.host.textContent).not.toContain("session.conversationCopy.copied");
  });

  it("reports clipboard rejection without claiming that the conversation was copied", async () => {
    const view = await mount();
    const writeText = vi.fn(async (_value: string) => { throw new Error("denied"); });
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });
    view.api.loadSessionTimelinePage.mockResolvedValueOnce({ items: [message] });
    await view.action("copy-conversation-markdown");
    await vi.waitFor(() => expect(view.host.textContent).toContain("session.conversationCopy.clipboard-failed"));
    expect(writeText).toHaveBeenCalledOnce();
    expect(view.host.textContent).not.toContain("session.conversationCopy.copied");
  });

  it("routes a saved keyboard binding only to the focused task pane", async () => {
    const overrides: AppShortcutOverrides = { "copy-conversation-markdown": { code: "KeyY", key: "y", meta: false, ctrl: true, alt: false, shift: false } };
    const first = await mount(overrides);
    const second = await mount(overrides);
    await second.render({ ...session, id: "other-task" });
    const writeText = vi.fn(async (_value: string) => undefined);
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });
    second.api.loadSessionTimelinePage.mockResolvedValueOnce({ items: [message] });
    const keydown = new KeyboardEvent("keydown", { key: "y", code: "KeyY", ctrlKey: true, bubbles: true, cancelable: true });
    second.host.querySelector<HTMLButtonElement>("button")!.focus();
    await act(async () => { second.host.querySelector<HTMLButtonElement>("button")!.dispatchEvent(keydown); });
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(keydown.defaultPrevented).toBe(true);
    expect(first.api.loadSessionTimelinePage).not.toHaveBeenCalled();
    expect(second.api.loadSessionTimelinePage).toHaveBeenCalledExactlyOnceWith("other-task", undefined, 500);
    document.body.classList.add("modal-open");
    const blocked = new KeyboardEvent("keydown", { key: "y", code: "KeyY", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => { second.host.querySelector<HTMLButtonElement>("button")!.dispatchEvent(blocked); });
    expect(blocked.defaultPrevented).toBe(false);
    expect(second.api.loadSessionTimelinePage).toHaveBeenCalledOnce();
  });

  it("exposes clone and message fork for an isolated workspace only when the backend can derive it", async () => {
    const view = await mount();
    const isolatedSession: SessionView = {
      ...session,
      worktree: {
        leaseId: "0123456789abcdef01234567",
        workspaceId: "workspace",
        workingPath: "D:/worktrees/task",
        repositoryRoot: "D:/repository",
        branch: "joko/task",
        sourceRef: "main",
        sourceCommit: "0123456789abcdef0123456789abcdef01234567",
        sourceStrategy: "explicit",
        sourceRefreshed: false,
        state: "active",
        acquiredAt: 1,
        updatedAt: 1
      }
    };

    await view.render(isolatedSession, backend);
    expect(view.menuLabels()).not.toContain("session.clone");
    expect(view.host.querySelector('button[aria-label="timeline.forkFromHere"]')).toBeNull();
    await view.action("fork-task");
    expect(document.querySelector("[data-message-fork-confirm='true']")).toBeNull();
    expect(view.api.forkMessage).not.toHaveBeenCalled();

    const derivingBackend: BackendView = {
      ...backend,
      capabilities: new Map([
        ...backend.capabilities,
        ["workspace.derive", { name: "workspace.derive", supported: true, options: [] }]
      ])
    };
    await view.render(isolatedSession, derivingBackend);
    expect(view.menuLabels()).toContain("session.clone");
    expect(view.host.querySelector('button[aria-label="timeline.forkFromHere"]')).not.toBeNull();

    await act(async () => view.menuButton("session.clone").click());
    await view.flush();
    expect(view.api.cloneSession).toHaveBeenCalledWith("task", "session.cloneSuffix", {
      messageId: "message",
      eventId: "event"
    });
    expect(view.api.navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "cloned" });

    await act(async () => view.host.querySelector<HTMLButtonElement>('button[aria-label="timeline.forkFromHere"]')!.click());
    expect(document.querySelector("[data-message-fork-confirm='true']")).not.toBeNull();
  });

  it.each(["fork", "clone", "learn"] as const)("does not let an old %s result replace a later task navigation", async (action) => {
    const view = await mount();
    let complete!: () => void;
    if (action === "fork") view.api.forkMessage.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve("forked"); }));
    if (action === "clone") view.api.cloneSession.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve("cloned"); }));
    if (action === "learn") view.api.startSkillLearning.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve(learningRun); }));
    await view.derive(action);
    await view.render({ ...session, id: "other-task" }, backend, false, { navigationRevision: 2 });
    await act(async () => { complete(); await Promise.all(view.pending); });
    expect(view.api.navigate).not.toHaveBeenCalled();
  });

  it("does not save a late user-message fork prompt into a replacement connection", async () => {
    const view = await mount();
    const userMessage: TimelineItemView = { ...message, kind: "user", text: "Keep my source prompt", nativeEntryId: undefined, nativeParentEntryId: "parent-entry" };
    await view.render(session, backend, false, {}, [userMessage]);
    let complete!: () => void;
    view.api.forkMessage.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve("forked"); }));
    await view.derive("fork");
    await view.render(session, backend, false, {
      activeProfile: { id: "replacement", serverId: "replacement-server", deviceId: "device", name: "Other node", origin: "https://other.example" },
      connectionGeneration: 2
    }, [userMessage]);
    await act(async () => { complete(); await Promise.all(view.pending); });
    expect(view.api.forkMessage.mock.calls[0]?.[1]()).toBe(false);
    expect(view.api.forkMessage.mock.calls[0]?.[0].draft?.text).toBe("Keep my source prompt");
    expect(view.api.navigate).not.toHaveBeenCalled();
    expect(userMessage.text).toBe("Keep my source prompt");
  });

  it.each(["fork", "clone", "learn"] as const)("keeps current %s success usable and reports its current failure", async (action) => {
    const view = await mount();
    await view.derive(action);
    await view.flush();
    expect(view.api.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: action === "fork" ? "forked" : action === "clone" ? "cloned" : "distillation" });
    view.api.navigate.mockClear();
    const failure = new Error("source operation failed");
    if (action === "fork") view.api.forkMessage.mockRejectedValueOnce(failure);
    if (action === "clone") view.api.cloneSession.mockRejectedValueOnce(failure);
    if (action === "learn") view.api.startSkillLearning.mockRejectedValueOnce(failure);
    await view.derive(action);
    await expect(view.flush()).rejects.toThrow("source operation failed");
    expect(view.api.navigate).not.toHaveBeenCalled();
  });

  it("uses the current SSH project policy for Clone and keeps message actions separate", async () => {
    const view = await mount();
    const remoteWorkspace = { kind: "ssh" as const, hostTargetId: "target", hostId: "ssh", workspaceRoot: "/srv/project" };
    const remoteSession = { ...session, remoteWorkspace };
    const derivingBackend: BackendView = { ...backend, capabilities: new Map([...backend.capabilities,
      ["workspace.derive", { name: "workspace.derive", supported: true, options: [] }]]) };
    const project: TargetView = { id: "target", revision: 1n, backendId: backend.id, name: "SSH project",
      workspaceId: "workspace", workspaceName: "SSH project", trusted: true, pinned: false, archived: false,
      remoteWorkspace, sshWorktreeDerivationAllowed: false };

    await view.render(remoteSession, derivingBackend, false, {}, [message], [message], project);
    expect(view.menuLabels()).not.toContain("session.clone");
    expect(view.host.querySelector('button[aria-label="timeline.forkFromHere"]')).not.toBeNull();
    expect(view.api.cloneSession).not.toHaveBeenCalled();

    await view.render(remoteSession, derivingBackend, false, {}, [message], [message],
      { ...project, revision: 2n, sshWorktreeDerivationAllowed: true });
    expect(view.menuLabels()).toContain("session.clone");
  });

  it.each(["fork", "clone", "learn"] as const)("discards a stale %s failure after leaving the source task", async (action) => {
    const view = await mount();
    let fail!: () => void;
    if (action === "fork") view.api.forkMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("old failure")); }));
    if (action === "clone") view.api.cloneSession.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("old failure")); }));
    if (action === "learn") view.api.startSkillLearning.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("old failure")); }));
    await view.derive(action);
    await view.render({ ...session, id: "other-task" });
    await act(async () => { fail(); await Promise.all(view.pending); });
    expect(view.api.navigate).not.toHaveBeenCalled();
  });

  it.each(["connection", "generation", "return", "pagehide"] as const)("retires an in-flight clone on %s even when the task ID is unchanged", async (change) => {
    const view = await mount();
    let complete!: () => void;
    view.api.cloneSession.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve("cloned"); }));
    await view.derive("clone");
    if (change === "connection") await view.render(session, backend, false, { connectionGeneration: 2 });
    if (change === "generation") await view.render({ ...session, generation: 2n });
    if (change === "return") {
      await view.render({ ...session, id: "other-task" }, backend, false, { navigationRevision: 2 });
      await view.render(session, backend, false, { navigationRevision: 3 });
    }
    if (change === "pagehide") await act(async () => window.dispatchEvent(new Event("pagehide")));
    await act(async () => { complete(); await Promise.all(view.pending); });
    expect(view.api.navigate).not.toHaveBeenCalled();
  });

  it.each(["fork", "clone"] as const)("allows a newer action to own navigation while an old %s completes and leaves Fork usable", async (action) => {
    const view = await mount();
    let complete!: () => void;
    if (action === "fork") view.api.forkMessage.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve("old-fork"); }));
    else view.api.cloneSession.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve("old-clone"); }));
    await view.derive(action);
    await view.derive("learn");
    await act(async () => { complete(); await Promise.all(view.pending); });
    expect(view.api.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "distillation" });
    await view.derive("fork");
    await view.flush();
    expect(view.api.navigate).toHaveBeenLastCalledWith({ kind: "session", sessionId: "forked" });
  });

  it("passes the original user fork draft before navigation and skips navigation if ownership changes before its receipt", async () => {
    const view = await mount();
    const userMessage: TimelineItemView = { ...message, kind: "user", text: "Keep my source prompt", nativeEntryId: undefined, nativeParentEntryId: "parent-entry" };
    await view.render(session, backend, false, {}, [userMessage]);
    let complete!: () => void;
    view.api.forkMessage.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve("forked"); }));
    await view.derive("fork");
    expect(view.api.forkMessage).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({ text: "Keep my source prompt", editorDocument: expect.any(Object) })
    }), expect.any(Function), false);
    expect(view.api.navigate).not.toHaveBeenCalled();
    await view.render({ ...session, id: "other-task" });
    await act(async () => { complete(); await Promise.all(view.pending); });
    expect(view.api.navigate).not.toHaveBeenCalled();
  });

  it("does not dispatch a cancelled fork confirmation", async () => {
    const view = await mount();
    await act(async () => view.host.querySelector<HTMLButtonElement>('button[aria-label="timeline.forkFromHere"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".modal button")].find((button) => button.textContent === "common.cancel")!.click());
    expect(view.api.forkMessage).not.toHaveBeenCalled();
    expect(view.api.navigate).not.toHaveBeenCalled();
  });
});

async function mount(overrides: AppShortcutOverrides = {}) {
  const api = { setModel: vi.fn<AppController["setModel"]>(async () => undefined), setPlanMode: vi.fn(async () => undefined),
    getPortableReplacementCleanup: vi.fn(async () => undefined),
    listPartners: vi.fn(async () => ({ partners: [], directory: { revision: 1n, activeCount: 0, archivedCount: 0, errorCount: 0, updatedAt: 0, templates: [], avatarPresets: [] } })),
    pinSession: vi.fn(async () => undefined), abort: vi.fn(async () => undefined), forkMessage: vi.fn<AppController["forkMessage"]>(async () => "forked"),
    readPendingMessageFork: vi.fn<AppController["readPendingMessageFork"]>(async () => undefined),
    readHistoryForkSource: vi.fn<NonNullable<AppController["readHistoryForkSource"]>>(async () => undefined),
    openSideChat: vi.fn<AppController["openSideChat"]>(async () => "unexpected-child"),
    readPendingSideChat: vi.fn<NonNullable<AppController["readPendingSideChat"]>>(async () => undefined),
    savePendingSideChat: vi.fn<NonNullable<AppController["savePendingSideChat"]>>(async () => true),
    readSideChatOperation: vi.fn<NonNullable<AppController["readSideChatOperation"]>>(async () => ({ state: "pending" })),
    adoptPendingSideChat: vi.fn<NonNullable<AppController["adoptPendingSideChat"]>>(async () => "adopted"),
    loadSessionTimelinePage: vi.fn<AppController["loadSessionTimelinePage"]>(async () => ({ items: [] })),
    loadSessionTimelineAround: vi.fn<AppController["loadSessionTimelineAround"]>(async () => []),
    saveDraft: vi.fn<AppController["saveDraft"]>(async () => undefined),
    startSkillLearning: vi.fn<AppController["startSkillLearning"]>(async () => learningRun),
    cloneSession: vi.fn<AppController["cloneSession"]>(async () => "cloned"), navigate: vi.fn(), exportSession: vi.fn(), getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn() };
  const archive = vi.fn(); const copy = vi.fn(); const pending: Promise<unknown>[] = [];
  const host = document.body.appendChild(document.createElement("div")); const root = createRoot(host); roots.push(root);
  const controller = { ...api } as unknown as AppController;
  const render = async (current = session, currentBackend = backend, readOnly = false, stateOverrides: Partial<AppController["state"]> = {},
    items: readonly TimelineItemView[] = [message], liveItems = items, target?: TargetView) => {
    const snapshot = { ...emptySnapshot(), revision: 1n, sessions: [current], backends: [currentBackend], models: [model],
      ...(target === undefined ? {} : { targets: [target] }),
      timelineBySession: liveItems.length === 0 ? new Map() : new Map([[current.id, liveItems]]) };
    Object.assign(controller, { ...api, state: { ready: true, connectionState: "connected", connectionGeneration: 1, navigationRevision: 1,
      activeProfile: { id: "profile", serverId: "server", deviceId: "device", name: "Node", origin: "https://node.example" },
      preferences: { ...DEFAULT_UI_PREFERENCES, appShortcutOverrides: overrides }, snapshot, route: { kind: "session", sessionId: current.id }, ...stateOverrides } });
    await act(async () => root.render(<SessionPane controller={controller} session={current} target={target} backend={currentBackend} reviewReadOnly={readOnly} models={[model]} timeline={items}
      timelineHasEarlier={false} timelineHistoryLoading={false} onLoadEarlierTimeline={async () => undefined} extensionWidgets={[]} extensionStatuses={[]}
      queue={[]} extraDirectories={[]} resources={[]} commandRefreshSignal={[]} remainingInteractions={0} navigationOpen inspectorOpen t={(key) => key}
      runAction={(_key, action) => { const result = action(); void result.catch(() => undefined); pending.push(result); }} onOpenNavigation={() => undefined} onOpenInspector={() => undefined} onRename={() => undefined} onDelete={() => undefined}
      onArchive={archive} onCopyTaskLink={copy} />));
    host.querySelector<HTMLButtonElement>("button")!.focus();
  };
  await render();
  return { api, archive, copy, render, pending, host,
    derive: async (action: "fork" | "clone" | "learn") => {
      await act(async () => {
        if (action === "fork") host.querySelector<HTMLButtonElement>('button[aria-label="timeline.forkFromHere"]')!.click();
        else [...host.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((candidate) => candidate.textContent?.trim() === (action === "clone" ? "session.clone" : "skills.learning.fromSession"))!.click();
      });
      if (action === "fork") await act(async () => document.querySelector<HTMLButtonElement>("[data-message-fork-confirm='true']")!.click());
    },
    menuLabels: () => [...host.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].map((item) => item.textContent?.trim()),
    menuButton: (label: string) => {
      const item = [...host.querySelectorAll<HTMLButtonElement>("[role='menuitem']")].find((candidate) => candidate.textContent?.trim() === label);
      if (item === undefined) throw new Error(`Missing menu item: ${label}`);
      return item;
    },
    action: async (action: GamepadOwnedAction) => act(async () => { dispatchGamepadOwnedAction(document, action); }),
    flush: async () => act(async () => { await Promise.all(pending); }) };
}
