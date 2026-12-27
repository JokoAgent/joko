// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ControlDesktopVoiceConversationRequestSchema, ControlDesktopVoiceConversationResponseSchema, DesktopVoiceCallRecordSchema,
  DesktopVoiceConversationAction as Action, ListPartnerHomeTargetsResponseSchema, InspectPartnerHomeTargetResponseSchema, MovePartnerHomeResponseSchema,
  GetPartnerHomeMoveResponseSchema, RetryPartnerHomeMoveResponseSchema, type ControlDesktopVoiceConversationRequest,
  type DesktopVoiceCallRecord, type PartnerHomeApi } from "@joko/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { emptySnapshot, type PartnerListView, type PartnerProfileView, type PartnerSessionView, type SessionView, type TimelineItemView } from "../model.js";
import { DesktopMessageReadAloudProvider } from "./DesktopMessageReadAloud.js";
import { DesktopVoiceConversationEntry } from "./DesktopVoiceConversation.js";
import { PartnerConversationHeader } from "./PartnerConversationHeader.js";
import { PartnerConversationProvider } from "./PartnerConversation.js";
import { MessageActions } from "./Timeline.js";

const roots: Root[] = [];
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("canonical Partner conversation header", () => {
  it("opens the local trusted workbench from the canonical header and retires its entry for a remote owner", async () => {
    const base = controller(); const setInspectorOpen = vi.fn(async () => undefined);
    const local = { ...base, setInspectorOpen, state: { ...base.state, activeProfile: { ...base.state.activeProfile, origin: "http://127.0.0.1" },
      snapshot: { ...base.state.snapshot, targets: [{ id: "home-one", backendId: "backend-one", trusted: true, workspaceRoot: "D:/home" }] } } } as unknown as AppController;
    const view = await mount(local);
    const trigger = required(view.host.querySelector<HTMLButtonElement>("button[aria-label='workbench.title']"));
    expect(trigger.disabled).toBe(false);
    await act(async () => { trigger.click(); await settle(); });
    await act(async () => { trigger.click(); await settle(); });
    expect(setInspectorOpen).toHaveBeenCalledTimes(2);
    expect(setInspectorOpen).toHaveBeenCalledWith(true);
    await view.render(base);
    expect(view.host.querySelector("button[aria-label='workbench.title']")).toBeNull();
  });

  it("opens the same profile settings from name and gear, saves authoritative identity, and preserves the conversation", async () => {
    vi.useFakeTimers();
    const updated = partner({ displayName: "Aster updated", avatar: "spark", revision: 9n, profileVersion: 3n });
    const updatePartner = vi.fn(async () => ({ partner: updated, directory: catalog().directory }));
    const view = await mount(controller({ updatePartner }));
    const message = required(view.host.querySelector<HTMLInputElement>("input[data-composer]"));
    message.value = "Unsent message";
    const name = required(view.host.querySelector<HTMLButtonElement>(".partner-conversation-identity"));
    expect(name.textContent).toBe("Aster");
    expect(view.host.querySelector("[data-task-controls]")).toBeNull();
    await act(async () => { name.focus(); name.click(); });
    const dialog = required(document.querySelector<HTMLElement>("[role='dialog']"));
    expect(dialog.querySelector("[role='tab'][aria-selected='true']")?.textContent).toBe("partners.profileSettings");
    const input = required(dialog.querySelector<HTMLInputElement>("input[required]"));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Aster updated");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      required(dialog.querySelector<HTMLButtonElement>("[aria-label='partners.avatarOption:spark']")).click();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(updatePartner).toHaveBeenCalledExactlyOnceWith("partner-one", 8n, expect.objectContaining({ displayName: "Aster updated", avatar: "spark" }));
    expect(name.textContent).toBe("Aster updated");
    expect(name.querySelector(".partner-avatar--spark")).not.toBeNull();
    await act(async () => required(dialog.querySelector<HTMLButtonElement>("[aria-label='common.close']")).click());
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(document.activeElement).toBe(name);
    const gear = required(view.host.querySelector<HTMLButtonElement>("[aria-label='partners.profileSettings']"));
    await act(async () => { gear.focus(); gear.click(); });
    expect(required(document.querySelector<HTMLInputElement>("[role='dialog'] input[required]")).value).toBe("Aster updated");
    await act(async () => required(document.querySelector<HTMLElement>("[role='dialog']")).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.activeElement).toBe(gear);
    expect(view.host.querySelector("input[data-composer]")).toBe(message);
    expect(message.value).toBe("Unsent message");
  });

  it("keeps ordinary and historical tasks on their normal controls", async () => {
    const listPartnerSessions = vi.fn(async () => [link()]);
    const app = controller({ listPartnerSessions });
    const view = await mount(app, session({ id: "history-one" }));
    expect(view.host.querySelector("[data-task-controls]")).not.toBeNull();
    expect(listPartnerSessions).not.toHaveBeenCalled();
    expect(view.host.querySelector(".partner-conversation-identity")).toBeNull();
    await view.render({ ...app, state: { ...app.state, connectionState: "disconnected" } });
    expect(view.host.querySelector("[data-task-controls]")).not.toBeNull();
  });

  it("preserves settings drafts across a visibility refresh and keeps a newer save over a stale directory reply", async () => {
    vi.useFakeTimers();
    const reload = deferred<PartnerListView>();
    const updatePartner = vi.fn(async () => ({ partner: partner({ displayName: "New profile", revision: 9n }), directory: catalog().directory }));
    const listPartners = vi.fn(async () => catalog()).mockImplementationOnce(async () => catalog()).mockImplementationOnce(() => reload.promise);
    const view = await mount(controller({ listPartners, updatePartner }));
    await act(async () => required(view.host.querySelector<HTMLButtonElement>("[aria-label='partners.profileSettings']")).click());
    const input = required(document.querySelector<HTMLInputElement>("[role='dialog'] input[required]"));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "New profile");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(listPartners).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[role='dialog'] input[required]")).toBe(input);
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(updatePartner).toHaveBeenCalledOnce();
    await act(async () => { reload.resolve(catalog()); await settle(); });
    expect(view.host.querySelector(".partner-conversation-identity")?.textContent).toBe("New profile");
    expect(input.value).toBe("New profile");
  });

  it.each(["target", "link"])("requires exact canonical %s ownership and recovers through an explicit retry", async (mismatch) => {
    let bad = true;
    const app = controller({
      listPartners: vi.fn(async () => catalog([partner({ ...(mismatch === "target" && bad ? { homeTargetId: "another-target" } : {}) })])),
      listPartnerSessions: vi.fn(async () => [link({ ...(mismatch === "link" && bad ? { role: "history" } : {}) })])
    });
    const view = await mount(app);
    expect(view.host.querySelector("[data-task-controls]")).toBeNull();
    expect(view.host.querySelector("[role='status']")?.textContent).toBe("partners.reloadFailed");
    bad = false;
    await act(async () => { required(view.host.querySelector<HTMLButtonElement>("[aria-label='common.retry']")).click(); await settle(); });
    expect(view.host.querySelector(".partner-conversation-identity")?.textContent).toBe("Aster");
  });

  it("shows the ordinary task actions as soon as the authenticated Partner roster is empty", async () => {
    const pendingRoster = deferred<PartnerListView>();
    const getPartnerTopic = vi.fn(() => new Promise<PartnerSessionView | undefined>(() => undefined));
    const view = await mount(controller({ listPartners: () => pendingRoster.promise, getPartnerTopic }));
    expect(view.host.querySelector("[data-task-controls]")).toBeNull();
    await act(async () => { pendingRoster.resolve(catalog([])); await settle(); });
    expect(view.host.querySelector("[data-task-controls]")?.textContent).toContain("Export");
    expect(getPartnerTopic).not.toHaveBeenCalled();
  });

  it("retires directory and canonical-link replies with their connection and Session owners", async () => {
    const old = deferred<PartnerListView>();
    let oldSignal: AbortSignal | undefined;
    const first = controller({ listPartners: vi.fn((_lifecycle, signal) => { oldSignal = signal; return old.promise; }) }, "old");
    const view = await mount(first);
    expect(view.host.textContent).toContain("partners.loading");
    const pendingLink = deferred<readonly PartnerSessionView[]>();
    const next = controller({ listPartners: vi.fn(async () => catalog([partner({ displayName: "Current owner" })])), listPartnerSessions: vi.fn(() => pendingLink.promise) }, "current");
    await view.render(next);
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => { old.resolve(catalog([partner({ displayName: "Old owner" })])); await settle(); });
    expect(view.host.textContent).not.toContain("Old owner");
    await view.render(next, session({ id: "other-task" }));
    await act(async () => { pendingLink.resolve([link()]); await settle(); });
    expect(view.host.querySelector("[data-task-controls]")).not.toBeNull();
    expect(view.host.textContent).not.toContain("Current owner");
  });

  it.each(["disconnect", "pagehide"])("closes settings on %s, ignores the late save, and requires fresh ownership before reopening", async (retirement) => {
    vi.useFakeTimers();
    const pending = deferred<{ readonly partner: PartnerProfileView; readonly directory: PartnerListView["directory"] }>();
    const app = controller({ updatePartner: vi.fn(() => pending.promise) });
    const view = await mount(app);
    await act(async () => required(view.host.querySelector<HTMLButtonElement>("[aria-label='partners.profileSettings']")).click());
    const input = required(document.querySelector<HTMLInputElement>("[role='dialog'] input[required]"));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Late save");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    const disconnected = { ...app, state: { ...app.state, connectionState: "disconnected" as const } };
    if (retirement === "disconnect") await view.render(disconnected);
    else await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      pending.resolve({ partner: partner({ displayName: "Late save", revision: 9n }), directory: catalog().directory });
      await settle();
    });
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(required(view.host.querySelector<HTMLButtonElement>("[aria-label='partners.profileSettings']")).disabled).toBe(true);
    await act(async () => { pending.resolve({ partner: partner({ displayName: "Late save", revision: 9n }), directory: catalog().directory }); await settle(); });
    expect(view.host.textContent).not.toContain("Late save");
    if (retirement === "disconnect") await view.render(app);
    else await act(async () => { window.dispatchEvent(new Event("pageshow")); await settle(); });
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(required(view.host.querySelector<HTMLButtonElement>("[aria-label='partners.profileSettings']")).disabled).toBe(false);
  });

  it("keeps a newer authoritative profile when a prior successful save returns late", async () => {
    vi.useFakeTimers();
    const save = deferred<{ readonly partner: PartnerProfileView; readonly directory: PartnerListView["directory"] }>();
    const listPartners = vi.fn(async () => catalog()).mockImplementationOnce(async () => catalog())
      .mockImplementationOnce(async () => catalog([partner({ displayName: "Latest profile", revision: 10n })]));
    const view = await mount(controller({ listPartners, updatePartner: vi.fn(() => save.promise) }));
    await act(async () => required(view.host.querySelector<HTMLButtonElement>("[aria-label='partners.profileSettings']")).click());
    const input = required(document.querySelector<HTMLInputElement>("[role='dialog'] input[required]"));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Earlier save");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(view.host.querySelector(".partner-conversation-identity")?.textContent).toBe("Latest profile");
    await act(async () => { save.resolve({ partner: partner({ displayName: "Earlier save", revision: 9n }), directory: catalog().directory }); await settle(); });
    expect(view.host.querySelector(".partner-conversation-identity")?.textContent).toBe("Latest profile");
  });
});

describe("canonical Partner message read aloud", () => {
  it.each(["local", "share", "device"] as const)("limits ordinary task voice controls to the matching %s source", async source => {
    const host = installReadAloudHost();
    const view = await mountReadAloud([reply("first", "First exact reply")], source);
    const call = view.host.querySelector<HTMLButtonElement>("button[aria-label='Open voice conversation']");
    if (source === "device") {
      expect(call).toBeNull();
      expect(readAloudButton(view.host, "first")).toBeNull();
      return;
    }
    if (source === "local") {
      await act(async () => { required(readAloudButton(view.host, "first")).click(); await settle(); });
      expect(host.requests.find(row => row.action === Action.START)).toMatchObject({ sessionId: "ordinary", playbackOnly: true });
    } else {
      expect(readAloudButton(view.host, "first")).toBeNull();
    }
    await act(async () => { required(call).click(); await settle(); });
    const button = (label: string) => required([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find(row => row.textContent === label));
    await act(async () => { button("Speech settings").click(); await settle(); });
    const dialog = required(document.querySelector('[role="dialog"]'));
    if (source === "share") {
      expect(dialog.textContent).toContain("Choose a local two-way realtime voice model.");
      expect(dialog.querySelector("textarea")).toBeNull();
      expect(host.requests.some(row => row.action === Action.START)).toBe(false);
    } else {
      expect(dialog.textContent).toContain("Read aloud");
    }
    await view.render(controller());
    expect(view.host.querySelector("button[aria-label='Open voice conversation']")).toBeNull();
  });

  it("reads the completed reply as bounded prose and plays PCM through the existing client", async () => {
    const host = installReadAloudHost();
    const long = `First ${"x".repeat(493)}😀 follows [guide](https://example.invalid/private).\n\n~~~ts\ncodeNeverSpoken()\n~~~\n\nhttps://example.invalid/bare`;
    const items = [reply("first", long), reply("partial", "Streaming", { streaming: true }), reply("code", "```\ncode only\n```")];
    const view = await mountReadAloud(items);
    expect(readAloudButton(view.host, "partial")).toBeNull();
    expect(readAloudButton(view.host, "code")).toBeNull();
    await act(async () => { required(readAloudButton(view.host, "first")).click(); });
    await act(async () => vi.waitFor(() => expect(host.requests.at(-1)?.action).toBe(Action.END)));
    expect(host.requests.map(request => request.action)).toEqual([
      Action.SNAPSHOT, Action.START, Action.SPEAK, Action.READ_SPEECH, Action.SPEAK, Action.READ_SPEECH, Action.END
    ]);
    const [first, second] = host.requests.filter(request => request.action === Action.SPEAK);
    const started = host.requests.find(request => request.action === Action.START)!;
    expect(started).toMatchObject({ sessionId: "session-one", sessionGeneration: 1n, playbackOnly: true, selection: { voice: "alloy" } });
    expect(first?.text).toBe(`First ${"x".repeat(493)}`);
    expect(second?.text).toBe("😀 follows guide.");
    expect(first?.speechRequestId).not.toBe(second?.speechRequestId);
    expect(host.requests.filter(request => request.action === Action.READ_SPEECH).map(request => request.speechRequestId))
      .toEqual([first?.speechRequestId, second?.speechRequestId]);
    expect(host.requests.at(-1)).toMatchObject({ callId: started.callId, operationId: started.operationId, playbackOnly: true });
    expect(host.played).toEqual([[0.25], [0.25]]);
    expect(required(readAloudButton(view.host, "first")).getAttribute("aria-pressed")).toBe("false");
  });

  it("ends the old pending START on switch and the replacement on the same message button", async () => {
    const originalStart = deferred<void>(), replacementPcm = deferred<void>();
    let starts = 0;
    const host = installReadAloudHost(request => {
      if (request.action === Action.START && ++starts === 1) return originalStart.promise;
      if (request.action === Action.READ_SPEECH) return replacementPcm.promise;
      return undefined;
    });
    const view = await mountReadAloud([reply("first", "First exact reply"), reply("second", "Second exact reply")]);
    try {
      await act(async () => { required(readAloudButton(view.host, "first")).click(); await settle(); });
      const original = required(host.requests.find(request => request.action === Action.START));
      await act(async () => { required(readAloudButton(view.host, "second")).click(); });
      await act(async () => vi.waitFor(() => expect(host.requests.at(-1)?.action).toBe(Action.READ_SPEECH)));
      const replacement = required(host.requests.find(request => request.action === Action.START && request.callId !== original.callId));
      expect(host.requests[2]).toMatchObject({ action: Action.END, callId: original.callId, operationId: original.operationId, playbackOnly: true });
      expect(host.requests.filter(request => request.action === Action.SPEAK)).toEqual([
        expect.objectContaining({ callId: replacement.callId, text: "Second exact reply" })
      ]);
      await act(async () => { required(readAloudButton(view.host, "second", "Stop playback")).click(); await settle(); });
      expect(host.requests.at(-1)).toMatchObject({ action: Action.END, callId: replacement.callId, operationId: replacement.operationId });
      await act(async () => { originalStart.resolve(); replacementPcm.resolve(); await settle(); });
      expect(host.played).toEqual([]);
      expect(host.requests.filter(request => request.action === Action.SPEAK)).toHaveLength(1);
      expect(host.requests.filter(request => request.action === Action.END)).toHaveLength(2);
    } finally { originalStart.resolve(); replacementPcm.resolve(); }
  });

  it("releases inline playback when the voice panel opens and removes the action from a nonlocal profile", async () => {
    const delayed = deferred<void>();
    const host = installReadAloudHost(request => request.action === Action.START ? delayed.promise : undefined);
    const view = await mountReadAloud([reply("first", "First exact reply")]);
    try {
      await act(async () => { required(readAloudButton(view.host, "first")).click(); await settle(); });
      const original = required(host.requests.find(request => request.action === Action.START));
      await act(async () => { required(view.host.querySelector<HTMLButtonElement>("button[aria-label='Open voice conversation']")).click(); await settle(); });
      expect(required(readAloudButton(view.host, "first")).disabled).toBe(true);
      expect(host.requests.find(request => request.action === Action.END)).toMatchObject({ callId: original.callId, operationId: original.operationId });
      await view.render(controller());
      expect(readAloudButton(view.host, "first")).toBeNull();
      await act(async () => { delayed.resolve(); await settle(); });
      expect(host.requests.some(request => request.action === Action.SPEAK)).toBe(false);
    } finally { delayed.resolve(); }
  });
});

function installReadAloudHost(hold?: (request: ControlDesktopVoiceConversationRequest) => Promise<void> | undefined) {
  const requests: ControlDesktopVoiceConversationRequest[] = [];
  const played: number[][] = [];
  let active: DesktopVoiceCallRecord | undefined;
  vi.stubGlobal("jokoDesktop", { voiceConversation: { control: async (serverId: string, bytes: Uint8Array) => {
    expect(serverId).toBe("owner-one");
    const request = fromBinary(ControlDesktopVoiceConversationRequestSchema, bytes);
    requests.push(request);
    if (request.action === Action.START) active = create(DesktopVoiceCallRecordSchema, {
      callId: request.callId, sessionId: request.sessionId, sessionGeneration: request.sessionGeneration, kind: "playback"
    });
    else if (request.action === Action.END && active?.callId === request.callId) active = undefined;
    const call = active;
    await hold?.(request);
    return toBinary(ControlDesktopVoiceConversationResponseSchema, create(ControlDesktopVoiceConversationResponseSchema, {
      call, accepted: true, sampleRate: 24_000,
      ...(request.action === Action.READ_SPEECH ? { pcm: new Uint8Array([0, 32]), speechDone: true } : {}),
      models: [{ backendId: "backend-one", providerId: "provider-one", modelId: "tts", displayName: "TTS", providerName: "Fixture", protocol: "openai", protocolLocked: true }],
      preference: { playback: { backendId: "backend-one", providerId: "provider-one", modelId: "tts", protocol: "openai", voice: "alloy" } }
    }));
  } } });
  vi.stubGlobal("AudioContext", class {
    state: AudioContextState = "suspended";
    destination = {};
    #time = 0;
    get currentTime() { return ++this.#time; }
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createBuffer(_channels: number, samples: number) {
      const data = new Float32Array(samples);
      return { getChannelData: () => data };
    }
    createBufferSource() {
      return { buffer: null as { getChannelData(): Float32Array } | null,
        connect() {}, start() { played.push(Array.from(this.buffer!.getChannelData())); } };
    }
  });
  return { requests, played };
}

function reply(id: string, text: string, overrides: Partial<TimelineItemView> = {}): TimelineItemView {
  return { id, text, kind: "assistant", sourceEventId: `event-${id}`, completionCursor: 1n, sequence: 1n, createdAt: 1, ...overrides };
}

function readAloudButton(host: HTMLElement, id: string, label = "Read aloud") {
  return host.querySelector<HTMLButtonElement>(`[data-speech-row='${id}'] button[aria-label='${label}']`);
}

async function mountReadAloud(items: readonly TimelineItemView[], source?: "local" | "share" | "device") {
  const app = controller();
  const task = source ? session({ id: "ordinary", composerDraftSync: true,
    model: { ...app.state.snapshot.models[0]!, source: { kind: source, displayName: "Original", nodeId: "owner-one",
      nodeName: "Desktop", nativeAdapterKind: "pi", groupMemberCount: 0, grouped: false } } }) : session();
  const local = { ...app, state: { ...app.state, effectiveLocale: "en" as const,
    snapshot: { ...app.state.snapshot, targets: [{ id: task.targetId, backendId: task.backendId, trusted: true,
      revision: 1n, name: "Home", workspaceId: "home", workspaceName: "Home", pinned: false, archived: false }] },
    activeProfile: { ...app.state.activeProfile!, managedLocal: true },
    managedOrchestratorStatus: { state: "ready" as const, connection: {
      profileId: "owner-one", serverId: "owner-one", deviceId: "desktop", name: "Local Desktop", origin: "http://127.0.0.1"
    } } } };
  return mount(local, task, (current, task) => <DesktopMessageReadAloudProvider controller={current} session={task} items={items} enabled>
    {items.map(item => <div key={item.id} data-speech-row={item.id}><MessageActions ownerKey="test" sessionId={task.id} sessionName={task.name}
      item={item} text={item.text ?? ""} align="left" locale="en" t={translate} forking={false} editable={false} /></div>)}
    <DesktopVoiceConversationEntry controller={current} session={task} disabled={false} />
  </DesktopMessageReadAloudProvider>);
}

async function mount(app: AppController, initialSession = session(), renderBody?: (app: AppController, session: SessionView) => ReactNode) {
  const host = document.body.appendChild(document.createElement("main"));
  const root = createRoot(host); roots.push(root);
  const render = async (current: AppController, task = initialSession): Promise<void> => act(async () => {
    root.render(<PartnerConversationProvider controller={current} session={task} active t={translate}><PartnerConversationHeader session={task} navigationOpen onOpenNavigation={() => undefined} t={translate}>
      <header data-task-controls>Rename · Pin · Archive · Export</header>
    </PartnerConversationHeader><input data-composer />{renderBody?.(current, task)}</PartnerConversationProvider>);
    await settle();
  });
  await render(app);
  return { host, render };
}

function controller(overrides: Partial<AppController> = {}, ownerId = "owner-one"): AppController {
  const snapshot = { ...emptySnapshot(), backends: [{ id: "backend-one", name: "Backend", version: "1", health: "healthy" as const,
    installationState: "installed" as const, authenticationState: "notRequired" as const,
    capabilities: new Map([["permission.modes", { name: "permission.modes", supported: true, options: ["ask"] }]]) }],
  models: [{ backendId: "backend-one", providerId: "provider-one", modelId: "model-one", providerName: "Provider", name: "Model", available: true,
    routingEnabled: true, supportsImages: false, supportsFast: false, inputModalities: ["text"] as const, outputModalities: ["text"] as const,
    efforts: [], contextWindow: 8192, maximumOutputTokens: 2048, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD" }] };
  return {
    state: { ready: true, connectionState: "connected", activeProfile: { id: ownerId, serverId: ownerId, origin: "https://node.invalid" }, snapshot },
    partnerHomeApi: (ownerKey: string): PartnerHomeApi => ({ ownerKey,
      list: vi.fn(async () => create(ListPartnerHomeTargetsResponseSchema)), inspect: vi.fn(async () => create(InspectPartnerHomeTargetResponseSchema)),
      move: vi.fn(async () => create(MovePartnerHomeResponseSchema)), status: vi.fn(async () => create(GetPartnerHomeMoveResponseSchema)),
      retry: vi.fn(async () => create(RetryPartnerHomeMoveResponseSchema)) }),
    listPartners: vi.fn(async () => catalog()), listPartnerSessions: vi.fn(async () => [link()]),
    getPartner: vi.fn(async () => partner()), updatePartner: vi.fn(), navigate: vi.fn(),
    ...overrides
  } as unknown as AppController;
}

function session(overrides: Partial<SessionView> = {}): SessionView {
  return { id: "session-one", backendId: "backend-one", targetId: "home-one", name: "Canonical task", state: "idle", pinned: false, archived: false,
    generation: 1n, fastMode: false, permissionMode: "ask", planMode: false, updatedAt: 1_000, ...overrides };
}

function partner(overrides: Partial<PartnerProfileView> = {}): PartnerProfileView {
  return { id: "partner-one", revision: 8n, profileVersion: 2n, displayName: "Aster", description: "", avatar: "orbit", identitySource: "You are Aster.", templateId: "general",
    lifecycle: "active", initializationState: "ready", invitationStage: "ready", homeTargetId: "home-one", canonicalSessionId: "session-one",
    capabilities: { modelChain: [{ backendId: "backend-one", providerId: "provider-one", modelId: "model-one", fastMode: false }], permissionMode: "ask", planMode: false },
    usesDirectoryDefaults: true, createdAt: 1_000, updatedAt: 2_000,
    activity: { partnerId: "partner-one", unreadReplyCount: 0, artifactCount: 0, activeDelegationCount: 0, readThroughCursor: 0n, readUpdatedAt: 0 }, ...overrides };
}

function catalog(partners = [partner()]): PartnerListView {
  return { partners, directory: { revision: 4n, activeCount: 1, archivedCount: 0, errorCount: 0, updatedAt: 2_000,
    templates: [{ id: "general", displayName: "General", description: "General work", identitySource: "You are a partner." }], avatarPresets: ["orbit", "spark"], defaultCapabilities: partner().capabilities } };
}

function link(overrides: Partial<PartnerSessionView> = {}): PartnerSessionView {
  return { sessionId: "session-one", partnerId: "partner-one", role: "canonical", profileVersion: 1n, displayName: "Canonical", available: true, readOnly: false,
    archived: false, deleted: false, createdAt: 1_000, ...overrides };
}

function translate(key: string, values?: Readonly<Record<string, string | number>>): string {
  return values?.name === undefined ? key : `${key}:${values.name}`;
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected conversation element.");
  return value;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => { resolve = done; }), resolve };
}

async function settle(): Promise<void> { for (let index = 0; index < 5; index += 1) await Promise.resolve(); }
