// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { mapSnapshot } from "../gateway.js";
import { emptySnapshot, type PartnerActivityView, type PartnerPrivateThreadDetailView, type PartnerPrivateThreadView, type PartnerProfileView, type SessionView, type TimelineItemView } from "../model.js";
import { PartnerConversationProvider, usePartnerConversation } from "./PartnerConversation.js";
import { PartnerConversationHeader } from "./PartnerConversationHeader.js";
import { Timeline } from "./Timeline.js";
import { observePrivateThreadHeaders } from "./partner-private-thread.test-support.js";
import { setPendingPartnerReplyQuote } from '../partner-reply-quote.js';
import { ListPartnerHomeTargetsResponseSchema, InspectPartnerHomeTargetResponseSchema, MovePartnerHomeResponseSchema,
  GetPartnerHomeMoveResponseSchema, RetryPartnerHomeMoveResponseSchema, GetPartnerGlanceResponseSchema, PartnerTaskOutputSchema,
  PartnerTaskOutputReadiness, PartnerTaskOutputSourceKind, SnapshotSchema, ToolCallState, type PartnerAutonomyApi,
  type PartnerHomeApi, type PartnerMemoryApi, type PartnerConnectionsApi, type ConnectionsDetail, type PartnerLearningFeedbackView } from "@joko/contracts";

vi.mock("@tanstack/react-virtual", () => ({
  defaultRangeExtractor: () => [],
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey?: (index: number) => string }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: getItemKey?.(index) ?? index, start: index * 80, size: 80, end: (index + 1) * 80 })),
    getTotalSize: () => count * 80, measureElement: () => undefined, measurementsCache: [],
    getOffsetForIndex: () => [0], scrollToOffset: () => undefined
  })
}));

const roots: Root[] = [];
let frames: Map<number, FrameRequestCallback>;
let frameId = 0;
let focused = true;
let foreground = true;
let replyVisible = true;
const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
beforeEach(() => {
  frames = new Map(); focused = foreground = replyVisible = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => foreground ? "visible" : "hidden");
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = !replyVisible && this.dataset.timelineItemId === "answer" ? 1_000 : 0;
    return { top, bottom: top + 600, height: 600, left: 0, right: 600, width: 600, x: 0, y: top, toJSON: () => ({}) };
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value(this: HTMLElement) { this.scrollTop = 0; } });
});
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  setPendingPartnerReplyQuote(JSON.stringify(['node', 'profile', 'session', '1']), undefined);
  document.body.replaceChildren(); document.body.className = "";
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (originalScrollTo === undefined) Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  else Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo);
});

describe("mounted Partner conversation", () => {
  it.each([false, true])("opens a verified glance output only while its connection is current (reconnected=%s)", async reconnected => {
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host); roots.push(root);
    const session: SessionView = { id: "session", targetId: "home", backendId: "backend", name: "Task", state: "idle", generation: 1n,
      pinned: false, archived: false, fastMode: false, planMode: false, permissionMode: "ask", updatedAt: 1 };
    const file = "reports/result.pdf";
    const rows = [create(PartnerTaskOutputSchema, { sourceId: "output", sessionId: "source-task", execution: 1n,
      sourceKind: PartnerTaskOutputSourceKind.SESSION_TASK, sessionGeneration: 3n, completedAt: { seconds: 123n },
      runIds: ["accepted-run"], sourceRevision: { value: 2n }, readiness: PartnerTaskOutputReadiness.READY,
      files: [{ path: "reports/result.md" }, { path: file }] })];
    const outputs = vi.fn<PartnerAutonomyApi["outputs"]>().mockResolvedValue(rows);
    const home = controller().partnerHomeApi("home"), navigate = vi.fn();
    const app = controller({ navigate, partnerHomeApi: ownerKey => ({ ...home, ownerKey }),
      partnerAutonomyApi: ownerKey => ({ readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey, outputs, glance: async () => create(GetPartnerGlanceResponseSchema) }) });
    const render = async (connectionGeneration: number) => act(async () => {
      const current = { ...app, state: { ...app.state, connectionGeneration } };
      root.render(<PartnerConversationProvider controller={current} session={session} active t={key => key}>
        <PartnerConversationHeader session={session} navigationOpen onOpenNavigation={() => undefined} t={key => key}>{null}</PartnerConversationHeader>
      </PartnerConversationProvider>); await settle();
    });
    await render(1);
    const glance = host.querySelector<HTMLDetailsElement>("details.partner-glance")!;
    await act(async () => { glance.open = true; glance.dispatchEvent(new Event("toggle")); });
    const verified = deferred<typeof rows>();
    outputs.mockImplementationOnce(() => verified.promise);
    expect(glance.textContent).not.toContain("result.md");
    await act(async () => [...glance.querySelectorAll("button")].find(button => button.textContent?.includes("result.pdf"))!.click());
    expect(outputs).toHaveBeenCalledTimes(2);
    const signal = outputs.mock.calls[1]![1];
    await render(reconnected ? 2 : 1);
    expect(signal.aborted).toBe(reconnected);
    await act(async () => verified.resolve(rows));
    if (reconnected) expect(navigate).not.toHaveBeenCalled();
    else {
      expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "files", sessionId: "source-task", file });
      expect(home.list).toHaveBeenCalledOnce();
    }
  });
  it('retries opening the exact original topic operation and navigates only after its receipt', async () => {
    const root = { sessionId: 'session', generation: 1n, eventId: 'event-answer', messageId: 'answer' };
    const ensurePartnerTopic = vi.fn().mockRejectedValueOnce(new Error('Reply lost')).mockResolvedValueOnce({
      partnerId: 'partner', sessionId: 'separate-topic', role: 'topic', topicRoot: root, available: true, deleted: false, profileVersion: 1n
    });
    const navigate = vi.fn(), view = await mount(controller({ ensurePartnerTopic, navigate }));
    const button = () => [...view.host.querySelectorAll<HTMLButtonElement>("button[aria-label='Discuss in a separate topic']")].at(-1)!;
    await act(async () => { button().click(); await settle(); });
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => { button().click(); await settle(); });
    expect(ensurePartnerTopic).toHaveBeenCalledTimes(2);
    expect(ensurePartnerTopic.mock.calls[0]![0]).toBe(ensurePartnerTopic.mock.calls[1]![0]);
    expect(ensurePartnerTopic.mock.calls[1]!.slice(1)).toEqual(['partner', 1n, root]);
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: 'session', sessionId: 'separate-topic' });
  });

  it.each(["memory", "skills"] as const)("opens the original %s settings from a completed assistant learning receipt", async destination => {
    const selected = { ...partner(), capabilities: { ...partner().capabilities,
      modelChain: [{ backendId: "backend", providerId: "provider", modelId: "model", fastMode: false }] } }, owner = { partnerId: selected.id, homeTargetId: selected.homeTargetId,
      canonicalSessionId: selected.canonicalSessionId!, revision: 1n, readOnly: false, memoryEnabled: true };
    const memoryApi: PartnerMemoryApi = { ownerKey: "", list: vi.fn(async () => ({ owner, groups: [], truncated: false })),
      read: vi.fn(async () => ({ owner })), save: vi.fn(), remove: vi.fn(),
      preferences: vi.fn(async () => ({ owner, enabled: true, userContext: "" })), savePreferences: vi.fn() };
    const detail: ConnectionsDetail = { owner, catalogRevision: "a".repeat(64), revision: 1n, entries: [{
      kind: "skills", id: "personal", name: "Release", available: true, inherited: false, personal: true }],
      skills: { mode: "allowlist", ids: ["personal"] }, mcp: { mode: "inherit", ids: [] }, toolsets: { mode: "inherit", ids: [] } };
    const connectionsApi: PartnerConnectionsApi = { ownerKey: "", read: vi.fn(async () => detail), save: vi.fn() };
    const memory = vi.fn((_id: string, ownerKey: string) => ({ ...memoryApi, ownerKey }));
    const skills = vi.fn((_id: string, ownerKey: string) => ({ ...connectionsApi, ownerKey }));
    const learning: PartnerLearningFeedbackView = { revision: 2n, receipts: [{
      kind: destination === "memory" ? "memory" : "skill", entryId: "saved", title: "Release", action: "updated" }] };
    const app = controller({ partnerMemoryApi: memory, partnerConnectionsApi: skills, getPartner: vi.fn(async () => selected),
      listPartners: vi.fn(async () => ({ ...(await controller().listPartners()), partners: [selected] })) });
    const view = await mount(app, true, false,
      [message("answer", "assistant", { text: "Done.", learning, completionCursor: 91n })]);
    const footer = view.host.querySelector<HTMLElement>("[data-partner-learning-footer]")!;
    expect(footer).not.toBeNull();
    await act(async () => { footer.querySelector<HTMLButtonElement>("button")!.click(); await settle(); });
    const factory = destination === "memory" ? memory : skills;
    expect(factory).toHaveBeenCalledExactlyOnceWith("partner", expect.any(String));
    if (destination === "memory") expect(document.body.textContent).toContain("No saved memories.");
    else {
      expect(document.body.textContent).toContain("Release");
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Skill references");
    }
    expect(memoryApi.save).not.toHaveBeenCalled();
    expect(connectionsApi.save).not.toHaveBeenCalled();
  });

  it("keeps saved learning feedback on a stopped original reply without exposing it on private or streaming content", async () => {
    const learning: PartnerLearningFeedbackView = { revision: 1n, receipts: [{ kind: "memory", entryId: "memory", title: "Clear language", action: "created" }] };
    const original = message("answer", "assistant", { text: "Partial useful reply.", learning });
    const view = await mount(controller(), true, false, [original, message("stop", "status", { runTerminal: "aborted" })]);
    expect(view.host.querySelector("[data-partner-learning-footer]")?.textContent).toContain("Clear language");
    await view.render([{ ...original, partnerPrivateOrigin: { messageId: "private", threadId: "thread", senderPartnerId: "sender",
      recipientPartnerId: "partner", senderDisplayName: "Sender" } }]);
    expect(view.host.querySelector("[data-partner-learning-footer]")).toBeNull();
    await view.render([{ ...original, streaming: true }]);
    expect(view.host.querySelector("[data-partner-learning-footer]")).toBeNull();
  });
  it("keeps an explicit Partner route failed when its canonical relationship disappears instead of adopting an ordinary task", async () => {
    const original = controller();
    const app = controller({ state: { ...original.state, route: { kind: "session", sessionId: "session", profileId: "profile", partnerId: "partner" } },
      listPartners: vi.fn(async () => ({ partners: [], directory: { revision: 1n, activeCount: 0, archivedCount: 0, errorCount: 0, updatedAt: 1, templates: [] } })) });
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host); roots.push(root);
    function Probe() { const view = usePartnerConversation(); return <output>{JSON.stringify({ kind: view?.kind, failed: view?.failed, confirmed: view?.confirmed })}</output>; }
    const session: SessionView = { id: "session", targetId: "home", backendId: "backend", name: "Task", state: "idle", generation: 1n, pinned: false, archived: false, fastMode: false, planMode: false, permissionMode: "ask", updatedAt: 1 };
    await act(async () => { root.render(<PartnerConversationProvider controller={app} session={session} active t={key => key}><Probe /></PartnerConversationProvider>); await settle(); });
    expect(JSON.parse(host.textContent!)).toEqual({ failed: true, confirmed: false });
  });
  it("renders the canonical avatar, frozen unread boundary and Reply while retaining ordinary message actions", async () => {
    const view = await mount();
    expect(view.host.querySelector(".partner-message-avatar .partner-avatar--mint-crane")).not.toBeNull();
    expect(view.host.querySelector(".partner-time-group")).not.toBeNull();
    expect(view.host.querySelector(".partner-unread-divider")?.textContent).toBe("partners.unreadDivider");
    expect(view.host.querySelector("[aria-label='timeline.forkFromHere']")).toBeNull();
    expect(view.host.querySelector(".message-usage")).toBeNull();
    expect(view.host.querySelector("[aria-label='timeline.copy']")).not.toBeNull();
    await act(async () => view.host.querySelector<HTMLButtonElement>(".message-assistant [aria-label='timeline.reply']")!.click());
    expect(view.reply).not.toHaveBeenCalled();
    expect(view.host.querySelector('[data-pending-reply-quote]')?.textContent).toBe('A useful answer.');
    await flushFrames();
    expect(view.app.recordViewedPartnerReply).toHaveBeenCalledExactlyOnceWith({ partnerId: "partner", canonicalSessionId: "session",
      expectedRuntimeGeneration: "1", throughCursor: "91" }, expect.any(AbortSignal));
    expect(view.host.querySelector(".partner-unread-divider")).not.toBeNull();
    await act(async () => window.dispatchEvent(new Event("focus"))); await flushFrames();
    expect(view.app.recordViewedPartnerReply).toHaveBeenCalledOnce();
  });

  it("retains the original canonical Partner reply only after its rendered message becomes visible", async () => {
    replyVisible = false;
    const record = vi.fn(async () => ({ ...partner().activity, readThroughCursor: 91n }));
    const view = await mount(controller({ recordViewedPartnerReply: record }));
    await flushFrames();
    expect(record).not.toHaveBeenCalled();
    replyVisible = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await flushFrames();
    expect(record).toHaveBeenCalledExactlyOnceWith({ partnerId: "partner", canonicalSessionId: "session",
      expectedRuntimeGeneration: "1", throughCursor: "91" }, expect.any(AbortSignal));
  });

  it.each(["focus", "foreground", "viewport", "streaming", "selection"])("does not read a reply outside its %s owner", async (condition) => {
    focused = condition !== "focus"; foreground = condition !== "foreground"; replyVisible = condition !== "viewport";
    const view = await mount(undefined, condition !== "selection", condition === "streaming");
    await flushFrames();
    expect(view.app.recordViewedPartnerReply).not.toHaveBeenCalled();
    if (["focus", "foreground", "viewport"].includes(condition)) {
      focused = foreground = replyVisible = true;
      await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await flushFrames();
      expect(view.app.recordViewedPartnerReply).toHaveBeenCalledOnce();
    }
  });

  it("retires a delayed read revalidation on pagehide and preserves the reply for later viewing", async () => {
    const pending = deferred<PartnerProfileView>();
    const app = controller({ getPartner: vi.fn(() => pending.promise) });
    await mount(app); await flushFrames();
    expect(app.getPartner).toHaveBeenCalledOnce();
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    await act(async () => { pending.resolve(partner()); await settle(); });
    expect(app.recordViewedPartnerReply).not.toHaveBeenCalled();
  });

  it("revalidates the exact canonical link before acknowledging the visible tail", async () => {
    const app = controller({ listPartnerSessions: vi.fn(async () => [{ partnerId: "partner", sessionId: "session", role: "canonical", available: false, deleted: true, profileVersion: 1n }])
      .mockResolvedValueOnce([{ partnerId: "partner", sessionId: "session", role: "canonical", available: true, deleted: false, profileVersion: 1n }]) } as unknown as Partial<AppController>);
    const view = await mount(app); await flushFrames();
    expect(app.recordViewedPartnerReply).not.toHaveBeenCalled();
    expect(view.host.querySelector(".partner-read-error")).not.toBeNull();
  });

  it("serializes monotonic reads while a newer visible reply arrives", async () => {
    const first = deferred<PartnerActivityView>();
    const app = controller({ recordViewedPartnerReply: vi.fn(async () => ({ ...partner().activity, readThroughCursor: 100n })).mockImplementationOnce(() => first.promise) });
    const view = await mount(app); await flushFrames();
    expect(app.recordViewedPartnerReply).toHaveBeenCalledOnce();
    await view.render([message("prompt", "user", { text: "Question", inputDelivery: "prompt" }),
      message("answer", "assistant", { text: "Answer", completionCursor: 91n }), message("new-answer", "assistant", { text: "More answer", completionCursor: 100n }),
      message("seal", "status", { runTerminal: "completed" })]);
    await flushFrames();
    expect(app.recordViewedPartnerReply).toHaveBeenCalledOnce();
    await act(async () => { first.resolve({ ...partner().activity, readThroughCursor: 91n }); await settle(); }); await flushFrames();
    expect(app.recordViewedPartnerReply).toHaveBeenCalledTimes(2);
    expect(app.recordViewedPartnerReply).toHaveBeenLastCalledWith({ partnerId: "partner", canonicalSessionId: "session",
      expectedRuntimeGeneration: "1", throughCursor: "100" }, expect.any(AbortSignal));
    await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await flushFrames();
    expect(app.recordViewedPartnerReply).toHaveBeenCalledTimes(2);
  });

  it("shows a failed read and retries only after a fresh visible tail check", async () => {
    const app = controller({ recordViewedPartnerReply: vi.fn(async () => ({ ...partner().activity, readThroughCursor: 91n })).mockRejectedValueOnce(new Error("offline")) });
    const view = await mount(app); await flushFrames();
    expect(view.host.querySelector(".partner-read-error")?.textContent).toContain("partners.markReadFailed");
    replyVisible = false;
    await act(async () => view.host.querySelector<HTMLButtonElement>(".partner-read-error button")!.click()); await flushFrames();
    expect(app.recordViewedPartnerReply).toHaveBeenCalledOnce();
    replyVisible = true;
    await act(async () => window.dispatchEvent(new Event("focus"))); await flushFrames();
    expect(app.recordViewedPartnerReply).toHaveBeenCalledTimes(2);
    expect(view.host.querySelector(".partner-read-error")).toBeNull();
  });

  it("excludes typed private replies from read-through and hides the internal incoming prompt", async () => {
    const origin = { messageId: "private", threadId: "thread", senderPartnerId: "sender", recipientPartnerId: "partner", senderDisplayName: "Sender" };
    const view = await mount(undefined, true, false, [message("incoming", "user", { partnerPrivateOrigin: origin, text: "Internal service instruction" }),
      message("answer", "assistant", { partnerPrivateOrigin: origin, text: "Private useful answer", completionCursor: 91n }), message("seal", "status", { runTerminal: "completed" })]);
    await flushFrames();
    expect(view.host.textContent).not.toContain("Internal service instruction");
    expect(view.host.querySelector(".partner-private-receipt")?.textContent).toBe("partners.privateMessageFrom");
    expect(view.host.querySelector(".partner-private-reply")?.textContent).toBe("partners.privateReply");
    expect(view.host.querySelector(".partner-unread-divider")).toBeNull();
    expect(view.app.recordViewedPartnerReply).not.toHaveBeenCalled();
  });

  it.each([false, true])("opens the exact receipt thread without substituting another conversation (missing: %s)", async (missing) => {
    const thread: PartnerPrivateThreadView = { id: "receipt-thread", firstPartnerId: "sender", secondPartnerId: "partner", status: "active",
      messageCount: 0, maxMessages: 12, expiresAt: 60_000, createdAt: 1_000, updatedAt: 1_000 };
    const getThread = vi.fn(async () => {
      if (missing) throw new Error("Receipt thread is unavailable.");
      return { thread, messages: [] };
    });
    const app = controller({ getPartnerPrivateThread: getThread,
      listPartnerPrivateThreads: vi.fn(async () => missing ? [] : [{ ...thread, id: "unrelated-thread" }, thread]),
      listPartnerDelegations: vi.fn(async () => []), listSessionArtifacts: vi.fn(async () => []) });
    const origin = { messageId: "private", threadId: thread.id, senderPartnerId: "sender", recipientPartnerId: "partner", senderDisplayName: "Sender" };
    const view = await mount(app, true, false, [message("incoming", "user", { partnerPrivateOrigin: origin, text: "Internal service instruction" })]);
    await act(async () => { view.host.querySelector<HTMLButtonElement>(".partner-private-receipt button")!.click(); await settle(); });
    expect(getThread).toHaveBeenCalledExactlyOnceWith("partner", thread.id, expect.any(AbortSignal));
    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    if (missing) expect(dialog.querySelector(".partner-private-thread [role='alert']")?.textContent).toContain("Receipt thread is unavailable.");
    else expect(dialog.querySelectorAll(".partner-private-list button")[1]?.classList.contains("is-selected")).toBe(true);
    expect(view.app.recordViewedPartnerReply).not.toHaveBeenCalled();
  });

  it("expands an outbound receipt in the canonical timeline and opens only the verified thread", async () => {
    const viewport = observePrivateThreadHeaders();
    const thread: PartnerPrivateThreadView = { id: "sent-thread", firstPartnerId: "partner", secondPartnerId: "recipient", status: "active",
      messageCount: 1, maxMessages: 12, expiresAt: 60_000, createdAt: 1_000, updatedAt: 1_000 };
    const messageId = `partner-private-message:${"a".repeat(64)}`;
    const detail: PartnerPrivateThreadDetailView = { thread, messages: [{ id: messageId, threadId: thread.id, sequence: 1,
      senderPartnerId: "partner", recipientPartnerId: "recipient", content: "FYI from the durable thread", deliveryStatus: "delivered", createdAt: 1_000 }] };
    const getThread = vi.fn<AppController["getPartnerPrivateThread"]>(async () => detail).mockResolvedValueOnce({
      thread, messages: [{ ...detail.messages[0]!, senderPartnerId: "recipient", recipientPartnerId: "partner", content: "Wrong message" }]
    });
    const app = controller({ getPartnerPrivateThread: getThread,
      listPartnerPrivateThreads: vi.fn(async () => [{ ...thread, id: "another-thread" }, thread]),
      markPartnerPrivateThreadRead: vi.fn(async (partnerId, threadId, throughSequence) => ({ partnerId, threadId, throughSequence, updatedAt: 2_000 })),
      listPartnerDelegations: vi.fn(async () => []), listSessionArtifacts: vi.fn(async () => []) });
    const output = JSON.stringify({ thread_id: thread.id, message_id: messageId, target_partner: { id: "recipient", display_name: "Birch", avatar: "nightfall", status: "active", ready: true },
      delivery_status: "delivered", remaining_messages: 11, conversation_ended: false });
    const timeline = mapSnapshot(create(SnapshotSchema, { timeline: [false, true].map((truncated, index) => ({
      eventId: `event-${index}`, identity: { sessionId: "session", runId: "run", attemptId: "attempt" }, cursor: { sequence: BigInt(index + 1) },
      payload: { kind: { case: "toolCallCompleted" as const, value: { toolCall: { toolCallId: `call-${index}`,
        toolId: "mcp__joko_partners__send_private_message", sessionId: "session", runId: "run", attemptId: "attempt", state: ToolCallState.SUCCEEDED,
        result: { truncated, parts: [{ content: { case: "text" as const, value: output } }] } } } } }
    })) })).timelineBySession.get("session")!;
    const view = await mount(app, true, false, timeline);
    const cards = view.host.querySelectorAll<HTMLElement>(".partner-private-sent");
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    const toggle = card.querySelector<HTMLButtonElement>("button")!;
    expect(toggle.textContent).toBe("partners.privateMessageTo");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(getThread).not.toHaveBeenCalled();
    expect(view.host.textContent).not.toContain(output);

    await act(async () => { toggle.click(); await settle(); });
    expect(getThread).toHaveBeenCalledExactlyOnceWith("partner", thread.id, expect.any(AbortSignal));
    expect(card.querySelector('[role="alert"]')?.textContent).toBe("partners.privateThreadLoadFailed");
    expect(card.textContent).not.toContain("Wrong message");
    const retry = Array.from(card.querySelectorAll("button")).find(button => button.textContent === "common.retry")!;
    await act(async () => { retry.click(); await settle(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(card.textContent).toContain("FYI from the durable thread");
    expect(app.markPartnerPrivateThreadRead).not.toHaveBeenCalled();

    const open = Array.from(card.querySelectorAll("button")).find(button => button.textContent === "partners.openPrivateThread")!;
    await act(async () => { open.click(); await settle(); });
    expect(getThread).toHaveBeenCalledTimes(3);
    expect(getThread).toHaveBeenLastCalledWith("partner", thread.id, expect.any(AbortSignal));
    expect(document.querySelector(".partner-private-list button.is-selected")?.closest("[role='dialog']")).not.toBeNull();
    await act(async () => { viewport.show(); await settle(); });
    expect(app.markPartnerPrivateThreadRead).not.toHaveBeenCalled();
    await act(async () => { viewport.show(1); await settle(); });
    expect(app.markPartnerPrivateThreadRead).toHaveBeenCalledExactlyOnceWith("partner", thread.id, 1, expect.any(AbortSignal), "recipient");
  });
});

it("folds a local task letter in the original Partner timeline until the user expands it", async () => {
  const { host } = await mount(controller(), true, false, [message("received", "user", {
    text: "First line\nHidden details", userInputAccepted: true,
    taskMessageSource: { senderSessionId: "sender-task", senderSessionTitle: "Draft review" }
  })]);
  await flushFrames();
  const row = host.querySelector<HTMLElement>('[data-user-msg-id="received"]')!;
  expect(row.textContent).toContain("From task Draft review");
  expect(row.textContent).toContain("First line");
  expect(row.textContent).not.toContain("Hidden details");
  const toggle = row.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  await act(async () => toggle.click());
  expect(row.textContent).toContain("Hidden details");
  await act(async () => toggle.click());
  expect(row.textContent).not.toContain("Hidden details");
});

async function mount(app = controller(), active = true, streaming = false, items: readonly TimelineItemView[] = [
  message("prompt", "user", { text: "A question", inputDelivery: "prompt" }),
  message("answer", "assistant", { text: "A useful answer.", completionCursor: 91n }), message("seal", "status", { runTerminal: "completed" })
]) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host); roots.push(root);
  const reply = vi.fn();
  const session: SessionView = { id: "session", targetId: "home", backendId: "backend", name: "Task", state: streaming ? "running" : "idle", generation: 1n,
    pinned: false, archived: false, fastMode: false, planMode: false, permissionMode: "ask", updatedAt: 1 };
  const ownerKey = `mounted-partner-${frameId}`;
  const render = async (currentItems: readonly TimelineItemView[] = items) => act(async () => {
    root.render(<PartnerConversationProvider controller={app} session={session} active={active} t={(key) => key}><PendingQuoteProbe /><Timeline
      ownerKey={ownerKey} viewportOwnerKey={ownerKey} sessionId={session.id} sessionName={session.name}
      sessionActive={streaming} items={currentItems} hasEarlier={false} historyLoading={false} locale="en" streamFadeEnabled={false} messageNavRailEnabled={false}
      t={(key) => key} onLoadEarlier={async () => undefined} onArtifactUrl={async () => ""} onArtifactUrlRelease={vi.fn()} onArtifactDownload={vi.fn()}
      onAddMessageToComposer={reply} onForkMessage={vi.fn()} />
    </PartnerConversationProvider>); await settle();
  });
  await render();
  return { host, app, reply, render };
}
function PendingQuoteProbe() { const value = usePartnerConversation(); return <output data-pending-reply-quote="">{value?.replyQuote?.excerpt}</output>; }
function controller(overrides: Partial<AppController> = {}): AppController {
  return { state: { ready: true, connectionState: "connected", activeProfile: { id: "profile", serverId: "node", origin: "https://node.invalid" }, snapshot: emptySnapshot() },
    partnerHomeApi: (ownerKey: string): PartnerHomeApi => ({ ownerKey,
      list: vi.fn(async () => create(ListPartnerHomeTargetsResponseSchema)), inspect: vi.fn(async () => create(InspectPartnerHomeTargetResponseSchema)),
      move: vi.fn(async () => create(MovePartnerHomeResponseSchema)), status: vi.fn(async () => create(GetPartnerHomeMoveResponseSchema)),
      retry: vi.fn(async () => create(RetryPartnerHomeMoveResponseSchema)) }),
    listPartners: vi.fn(async () => ({ partners: [partner()], directory: { revision: 1n, activeCount: 1, archivedCount: 0, errorCount: 0, updatedAt: 1, templates: [] } })),
    listPartnerSessions: vi.fn(async () => [{ partnerId: "partner", sessionId: "session", role: "canonical", available: true, deleted: false, profileVersion: 1n }]),
    getPartner: vi.fn(async () => partner()), recordViewedPartnerReply: vi.fn(async () => ({ ...partner().activity, readThroughCursor: 91n })),
    listPartnerSessionTasks: vi.fn(async () => []), ...overrides
  } as unknown as AppController;
}
function partner(): PartnerProfileView {
  return { id: "partner", canonicalSessionId: "session", homeTargetId: "home", displayName: "Aster", description: "", avatar: "mint-crane", revision: 1n, profileVersion: 1n,
    lifecycle: "active", initializationState: "ready", invitationStage: "ready", identitySource: "Aster", templateId: "general", usesDirectoryDefaults: true,
    capabilities: { modelChain: [], permissionMode: "ask", planMode: false }, createdAt: 1, updatedAt: 1,
    activity: { partnerId: "partner", readThroughCursor: 10n, readUpdatedAt: 1, unreadReplyCount: 1, artifactCount: 0, activeDelegationCount: 0 } };
}
function message(id: string, kind: TimelineItemView["kind"], extra: Partial<TimelineItemView> = {}): TimelineItemView {
  return { id, kind, createdAt: 1_000, sequence: 2n, sourceEventId: `event-${id}`, runId: "run", streaming: false, ...extra };
}
async function settle() { for (let index = 0; index < 6; index += 1) await Promise.resolve(); }
async function flushFrames() {
  for (let pass = 0; pass < 5; pass += 1) await act(async () => { const batch = [...frames]; frames.clear(); batch.forEach(([, callback]) => callback(0)); await settle(); });
}
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>((done) => { resolve = done; }), resolve }; }
