import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as contract from "@joko/contracts";
import type { AdapterContext, PromptInput } from "@joko/core";
import type {
  FeishuCallbackUpdate,
  FeishuNormalizationResult,
  FeishuPollResult,
  FeishuTransportOptions,
  MessagingAddress,
  MessagingInboundMessage,
  MessagingSendReceipt
} from "@joko/messaging";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import {
  DEFAULT_FEISHU_MESSAGING_CONFIGURATION,
  MessagingManager,
  type FeishuMessagingConfiguration
} from "./messaging-manager.js";
import { SessionHost } from "./session-host.js";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

class ScriptedFakeAdapter extends FakeBackendAdapter {
  readonly received: Array<{ readonly sessionId: string; readonly text: string }> = [];
  nextReplyText = "Completed local answer.";
  openInteractionOnNextSend = false;

  constructor() {
    super(PI_LIKE_PROFILE);
  }

  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.received.push({ sessionId: context.sessionId, text: input.text });
    if (this.openInteractionOnNextSend) {
      this.openInteractionOnNextSend = false;
      const decision = await context.requestInteraction({
        id: `interaction-${this.received.length}`,
        kind: "permission",
        title: "Approve migration",
        toolName: "shell",
        summary: "Run schema migration script.",
        risk: "high",
        choices: ["allow_once", "deny_once"]
      });
      await context.emit({
        type: "message_complete",
        role: "assistant",
        blocks: [{ kind: "text", text: `Decision: ${decision.kind}` }]
      });
      await context.emit({ type: "done", outcome: "completed" });
      return;
    }
    const reply = this.nextReplyText;
    await context.emit({
      type: "message_complete",
      role: "assistant",
      blocks: [{ kind: "text", text: reply }]
    });
    await context.emit({ type: "done", outcome: "completed" });
  }
}

class ControllableFeishuTransport {
  readonly channel = "feishu" as const;
  readonly sentText: Array<{
    readonly messageId: string;
    readonly address: MessagingAddress;
    readonly text: string;
    readonly replyToMessageId?: string;
  }> = [];
  holdNextSend: Promise<void> | undefined;
  onNextSendEntered: (() => void) | undefined;
  #boundConnectionId = "";
  #boundGeneration = 0;
  #ownerUserId: string | null = null;
  #nextSentOrdinal = 0;
  #pollWaiter: ((result: FeishuPollResult) => void) | undefined;
  readonly #queuedBatches: FeishuNormalizationResult[] = [];
  #nextCursor = 0;

  get connectionId(): string { return this.#boundConnectionId; }
  get generation(): number { return this.#boundGeneration; }

  bind(options: FeishuTransportOptions): this {
    this.#boundConnectionId = options.connectionId;
    this.#boundGeneration = options.generation;
    this.#ownerUserId = options.ownerUserId;
    return this;
  }

  pushInbound(batch: FeishuNormalizationResult): void {
    this.#queuedBatches.push(batch);
    const waiter = this.#pollWaiter;
    if (waiter !== undefined) {
      this.#pollWaiter = undefined;
      waiter({ updates: [], nextCursor: `feishu-cursor-${++this.#nextCursor}` });
    }
  }

  async probe() {
    return {
      channel: "feishu" as const,
      connectionId: this.#boundConnectionId,
      generation: this.#boundGeneration,
      providerAccountId: "cli_notify_app",
      displayName: "Joko Feishu Notify Bot",
      username: null
    };
  }

  async poll(input: { readonly cursor: string | null; readonly signal?: AbortSignal }): Promise<FeishuPollResult> {
    if (this.#queuedBatches.length > 0) {
      return { updates: [], nextCursor: `feishu-cursor-${++this.#nextCursor}` };
    }
    return new Promise<FeishuPollResult>((resolve, reject) => {
      if (input.signal?.aborted) {
        reject(input.signal.reason);
        return;
      }
      const onAbort = () => {
        if (this.#pollWaiter === settle) this.#pollWaiter = undefined;
        reject(input.signal?.reason);
      };
      const settle = (value: FeishuPollResult) => {
        input.signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      this.#pollWaiter = settle;
      input.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  normalize(_updates: readonly FeishuCallbackUpdate[]): FeishuNormalizationResult {
    const batch = this.#queuedBatches.shift();
    if (batch === undefined) {
      return {
        events: [],
        ignored: [],
        groupObservations: [],
        interactionReplyCandidates: [],
        ownerClaimProviderUserId: null
      };
    }
    if (batch.ownerClaimProviderUserId !== null) this.#ownerUserId = batch.ownerClaimProviderUserId;
    const bindAddress = (address: MessagingAddress): MessagingAddress => ({
      ...address,
      connectionId: this.#boundConnectionId
    });
    return {
      ...batch,
      events: batch.events.map((event) => ({ ...event, address: bindAddress(event.address) })),
      interactionReplyCandidates: batch.interactionReplyCandidates.map((event) => ({
        ...event,
        address: bindAddress(event.address)
      })),
      groupObservations: batch.groupObservations.map((observation) => ({
        ...observation,
        address: bindAddress(observation.address)
      }))
    };
  }

  async loadGroupHistory() { return []; }
  async downloadAttachment(): Promise<never> { throw new Error("not used"); }

  async sendTextPart(input: {
    readonly address: MessagingAddress;
    readonly text: string;
    readonly replyToMessageId?: string;
    readonly signal?: AbortSignal;
    readonly assertCurrent?: () => void;
  }): Promise<MessagingSendReceipt> {
    input.signal?.throwIfAborted();
    input.assertCurrent?.();
    if (this.holdNextSend !== undefined) {
      const gate = this.holdNextSend;
      this.holdNextSend = undefined;
      const notify = this.onNextSendEntered;
      this.onNextSendEntered = undefined;
      notify?.();
      await gate;
    }
    const messageId = `om_bot_${++this.#nextSentOrdinal}`;
    this.sentText.push({
      messageId,
      address: input.address,
      text: input.text,
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId })
    });
    return { providerMessageId: messageId, address: input.address };
  }

  async sendRichReply(): Promise<MessagingSendReceipt> {
    throw new Error("ordinary messaging conversation rich reply must not be used for notification-only tasks");
  }
  async openReplyProgress(): Promise<MessagingSendReceipt> {
    throw new Error("ordinary messaging conversation progress card must not be used for notification-only tasks");
  }
  async updateReplyProgress(): Promise<void> {}
  async closeReplyProgress(): Promise<MessagingSendReceipt> {
    throw new Error("not used");
  }
  async sendAttachments(): Promise<MessagingSendReceipt> {
    throw new Error("not used");
  }
  async sendInteractionCard(): Promise<MessagingSendReceipt> {
    throw new Error("not used");
  }
  async clearInteractionCard(): Promise<MessagingSendReceipt> {
    throw new Error("not used");
  }
  async sendTyping(): Promise<void> {}
  async setReaction(): Promise<void> {}
  async answerInteraction(): Promise<void> {}
  ownerAddress(): MessagingAddress {
    if (this.#ownerUserId === null) throw new Error("No owner claimed");
    return {
      channel: "feishu",
      connectionId: this.#boundConnectionId,
      providerConversationId: this.#ownerUserId,
      providerThreadId: null,
      conversationKind: "direct"
    };
  }
  async close(): Promise<void> {}
}

function directOwnerReplyEvent(input: {
  readonly requestId: string;
  readonly messageId: string;
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly threadId?: string | null;
}): MessagingInboundMessage {
  return {
    kind: "message",
    providerRequestIds: [input.requestId],
    messageId: input.messageId,
    address: {
      channel: "feishu",
      connectionId: "placeholder",
      providerConversationId: "ou_owner",
      providerThreadId: input.threadId ?? null,
      conversationKind: "direct"
    },
    speaker: {
      providerUserId: "ou_owner",
      displayName: "Owner",
      username: null,
      isBot: false,
      isOwner: true
    },
    occurredAt: Date.now(),
    text: input.text,
    ambient: false,
    protectedContent: false,
    attachments: [],
    unsupported: [],
    replyContext: input.replyToMessageId === undefined
      ? null
      : {
          providerMessageId: input.replyToMessageId,
          author: "Joko Feishu Notify Bot",
          isBot: true,
          text: "Task completed",
          attachmentCount: 0
        }
  };
}

async function createNotificationFixture(options: {
  readonly sessionNotifications?: boolean;
  readonly directTopics?: boolean;
  readonly initiallyFocused?: boolean;
} = {}) {
  let focused = options.initiallyFocused ?? false;
  const directory = mkdtempSync(join(tmpdir(), "joko-feishu-notify-"));
  const store = new OperationalStore(join(directory, "store.db"), { assistantTextForSearch: contract.richAnswerText });
  const repository = new OperationalArtifactRepository(store);
  const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository, ingestRoots: [directory] });
  await artifacts.initialize();
  const vault = await CredentialVault.open(join(directory, "vault.key"));
  const credentials = new CredentialManager({
    vault,
    storagePath: join(directory, "credentials.json")
  });
  await credentials.initialize();
  const adapter = new ScriptedFakeAdapter();
  const transport = new ControllableFeishuTransport();
  let manager!: MessagingManager;
  const host = new SessionHost(store, artifacts, [adapter], {
    onServiceRunSettled: (input) => manager.onRunSettled(input),
    onServiceInteractionOpened: (input) => manager.onInteractionOpened(input),
    onServiceInteractionSettled: (input) => manager.onInteractionSettled(input)
  });
  await host.initialize();
  await host.registerTarget({
    id: "target-one",
    backendId: adapter.id,
    displayName: "Workspace",
    workspaceRoot: directory,
    managed: true,
    trusted: true
  });
  manager = new MessagingManager({
    store,
    credentials,
    contextVault: vault,
    sessionHost: host,
    artifacts,
    createFeishuTransport: (input) => transport.bind(input),
    isDesktopFocused: () => focused,
    retryDelayMs: 5,
    pollTimeoutSeconds: 0
  });
  await manager.initialize();
  cleanups.push(async () => {
    await manager.close().catch(() => undefined);
    await host.dispose().catch(() => undefined);
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  manager.putRoute({ targetId: "target-one", fastMode: false, permissionMode: "ask", planMode: false });
  const config: FeishuMessagingConfiguration = {
    ...DEFAULT_FEISHU_MESSAGING_CONFIGURATION,
    appId: "cli_notify_app",
    directTopics: options.directTopics ?? false,
    lifecycleAnnouncements: false,
    sessionNotifications: options.sessionNotifications ?? true
  };
  const created = manager.createFeishuConnection({ channel: "feishu", configuration: config });
  const claimed = store.claimMessagingConnectionOwner({
    connectionId: created.id,
    expectedRevision: created.revision,
    expectedGeneration: created.generation,
    ownerProviderUserId: "ou_owner"
  });
  const ticket = manager.beginCredentialUpload({
    clientConnectionId: "desktop-one",
    messagingConnectionId: claimed.id,
    expectedRevision: claimed.revision,
    expectedGeneration: claimed.generation
  });
  credentials.upload(ticket.credentialUploadTicketId, "feishu-secret-value-for-testing-1234567890", "desktop-one");
  const enabled = await manager.commitCredential({
    credentialUploadTicketId: ticket.credentialUploadTicketId,
    clientConnectionId: "desktop-one",
    enable: true
  });
  await vi.waitFor(() => {
    expect(store.getMessagingConnection(enabled.id).runtimeStatus).toBe("connected");
  }, { timeout: 5_000 });

  const clientConnection = store.createConnection({
    id: "desktop-client",
    name: "Desktop",
    authKeyDigest: "digest-desktop"
  });
  const { providerId, modelId } = PI_LIKE_PROFILE.models[0]!;
  const session = await host.createSession({
    operationId: "create-local-task",
    connection: clientConnection,
    targetId: "target-one",
    title: "Release Checklist",
    providerId,
    modelId,
    permissionMode: "ask",
    planMode: false,
    fastMode: false
  });

  return {
    store,
    host,
    manager,
    adapter,
    transport,
    clientConnection,
    connectionId: enabled.id,
    sessionId: session.value.sessionId,
    setFocused(value: boolean) { focused = value; }
  };
}

describe("D3-D2 Feishu unfocused DM notifications and isolated notification origins", () => {
  it("keeps Feishu notification topics out of command takeover and private topic creation", async () => {
    const fx = await createNotificationFixture({ sessionNotifications: true, directTopics: true, initiallyFocused: false });
    fx.host.enqueueInput({ operationId: "private-origin", connection: fx.clientConnection, sessionId: fx.sessionId,
      prompt: { text: "Summarize", images: [], files: [], mentions: [], disposition: "prompt" } });
    await vi.waitFor(() => expect(fx.transport.sentText).toHaveLength(1), { timeout: 5000 });
    const notification = fx.transport.sentText[0]!;
    fx.transport.pushInbound({ events: [directOwnerReplyEvent({ requestId: "feishu:command", messageId: "om_command",
      text: "/ctr " + fx.sessionId, replyToMessageId: notification.messageId, threadId: "omt_notice" })],
      ignored: [], groupObservations: [], interactionReplyCandidates: [], ownerClaimProviderUserId: null });
    await vi.waitFor(() => expect(fx.transport.sentText[1]?.text).toContain("main direct chat"), { timeout: 5000 });
    expect(fx.transport.sentText[1]?.address.providerThreadId).toBe("omt_notice");
    expect(fx.adapter.received).toHaveLength(1);
    expect(fx.store.listMessagingConversations()).toEqual([]);
  });

  it("notifies unfocused local task completion in isolated origins, routes a single reply turn back without binding messaging_conversations, and keeps later local turns local", async () => {
    const fx = await createNotificationFixture({ sessionNotifications: true, initiallyFocused: false });
    fx.adapter.nextReplyText = "Build artifacts verified.";

    const first = fx.host.enqueueInput({
      operationId: "local-turn-1",
      connection: fx.clientConnection,
      sessionId: fx.sessionId,
      prompt: { text: "Verify build artifacts", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => {
      expect(fx.store.getRun(first.value.runId).descriptor.state).toBe("completed");
      expect(fx.transport.sentText).toHaveLength(1);
    }, { timeout: 5_000 });

    const notification = fx.transport.sentText[0]!;
    expect(notification.address).toMatchObject({
      channel: "feishu",
      providerConversationId: "ou_owner",
      conversationKind: "direct"
    });
    expect(notification.text).toContain("Task completed: Release Checklist");
    expect(notification.text).toContain("Build artifacts verified.");

    // Strict isolation: notification-only tasks never bind messaging_conversations!
    expect(fx.store.listMessagingConversations({ sessionId: fx.sessionId })).toHaveLength(0);
    expect(fx.manager.hasFeishuOutputAssociation(fx.sessionId)).toBe(false);
    expect(fx.manager.hasFeishuOutputAssociation(fx.sessionId, { includeNotifications: true })).toBe(true);
    expect(fx.store.listMessagingNotificationOriginsBySession(fx.sessionId)).toHaveLength(1);

    // Replying to the notification DM routes ONLY that single turn back to the original local session.
    fx.adapter.nextReplyText = "Changelog updated as requested.";
    fx.transport.pushInbound({
      events: [directOwnerReplyEvent({
        requestId: "feishu:reply-1",
        messageId: "om_owner_reply_1",
        text: "Please also update CHANGELOG.md",
        replyToMessageId: notification.messageId,
        threadId: "omt_notify_1"
      })],
      ignored: [],
      groupObservations: [],
      interactionReplyCandidates: [],
      ownerClaimProviderUserId: null
    });

    await vi.waitFor(() => {
      expect(fx.transport.sentText).toHaveLength(2);
    }, { timeout: 5_000 });

    expect(fx.adapter.received[1]).toEqual({
      sessionId: fx.sessionId,
      text: "Please also update CHANGELOG.md"
    });
    const replyMessage = fx.transport.sentText[1]!;
    expect(replyMessage.text).toBe("Changelog updated as requested.");
    expect(replyMessage.replyToMessageId).toBe("om_owner_reply_1");
    expect(replyMessage.address).toMatchObject({
      providerConversationId: "ou_owner",
      providerThreadId: "omt_notify_1",
      conversationKind: "direct"
    });
    // Still zero messaging_conversations bindings!
    expect(fx.store.listMessagingConversations({ sessionId: fx.sessionId })).toHaveLength(0);
    expect(fx.manager.hasFeishuOutputAssociation(fx.sessionId)).toBe(false);

    // Subsequent focused local run on that SAME task never pushes output to Feishu.
    fx.setFocused(true);
    fx.adapter.nextReplyText = "Local-only follow-up while desktop is focused.";
    const later = fx.host.enqueueInput({
      operationId: "local-turn-2",
      connection: fx.clientConnection,
      sessionId: fx.sessionId,
      prompt: { text: "Run local check", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => {
      expect(fx.store.getRun(later.value.runId).descriptor.state).toBe("completed");
    }, { timeout: 5_000 });
    expect(fx.transport.sentText).toHaveLength(2);
    expect(fx.store.listMessagingConversations({ sessionId: fx.sessionId })).toHaveLength(0);
  });

  it("suppresses unfocused DM notifications when sessionNotifications is disabled or desktop is focused", async () => {
    const disabledFx = await createNotificationFixture({ sessionNotifications: false, initiallyFocused: false });
    const run1 = disabledFx.host.enqueueInput({
      operationId: "disabled-turn",
      connection: disabledFx.clientConnection,
      sessionId: disabledFx.sessionId,
      prompt: { text: "Quiet run", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => expect(disabledFx.store.getRun(run1.value.runId).descriptor.state).toBe("completed"), { timeout: 5_000 });
    expect(disabledFx.transport.sentText).toHaveLength(0);
    expect(disabledFx.store.listMessagingNotificationOriginsBySession(disabledFx.sessionId)).toHaveLength(0);

    const focusedFx = await createNotificationFixture({ sessionNotifications: true, initiallyFocused: true });
    const run2 = focusedFx.host.enqueueInput({
      operationId: "focused-turn",
      connection: focusedFx.clientConnection,
      sessionId: focusedFx.sessionId,
      prompt: { text: "Focused run", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => expect(focusedFx.store.getRun(run2.value.runId).descriptor.state).toBe("completed"), { timeout: 5_000 });
    expect(focusedFx.transport.sentText).toHaveLength(0);
    expect(focusedFx.store.listMessagingNotificationOriginsBySession(focusedFx.sessionId)).toHaveLength(0);
  });

  it("sends waiting_input DM notification when an unfocused local task opens an interaction", async () => {
    const fx = await createNotificationFixture({ sessionNotifications: true, initiallyFocused: false });
    fx.adapter.openInteractionOnNextSend = true;
    fx.host.enqueueInput({
      operationId: "interaction-turn",
      connection: fx.clientConnection,
      sessionId: fx.sessionId,
      prompt: { text: "Run migration", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => {
      expect(fx.transport.sentText).toHaveLength(1);
      expect(fx.store.listMessagingNotificationOriginsBySession(fx.sessionId)).toHaveLength(1);
    }, { timeout: 5_000 });
    expect(fx.transport.sentText[0]!.text).toContain("Task needs input: Release Checklist");
    expect(fx.store.listMessagingNotificationOriginsBySession(fx.sessionId)[0]!.kind).toBe("waiting_input");
    expect(fx.store.listMessagingConversations({ sessionId: fx.sessionId })).toHaveLength(0);
  });

  it("awaits an in-flight notification send before resolving a rapid reply and rejects archived target tasks without creating a new task", async () => {
    const fx = await createNotificationFixture({ sessionNotifications: true, initiallyFocused: false });
    let releaseSend!: () => void;
    let markSendEntered!: () => void;
    const sendEntered = new Promise<void>((resolve) => { markSendEntered = resolve; });
    fx.transport.holdNextSend = new Promise<void>((resolve) => { releaseSend = resolve; });
    fx.transport.onNextSendEntered = markSendEntered;

    fx.host.enqueueInput({
      operationId: "race-turn",
      connection: fx.clientConnection,
      sessionId: fx.sessionId,
      prompt: { text: "Slow notify", images: [], files: [], mentions: [], disposition: "prompt" }
    });

    // Wait until the notification send is actually in flight before pushing the rapid reply.
    await sendEntered;
    // Reply arrives BEFORE sendTextPart + recordMessagingNotificationOrigin settles.
    fx.adapter.nextReplyText = "Race reply settled.";
    fx.transport.pushInbound({
      events: [directOwnerReplyEvent({
        requestId: "feishu:race-reply",
        messageId: "om_race_reply",
        text: "Follow up during in-flight send",
        replyToMessageId: "om_bot_1"
      })],
      ignored: [],
      groupObservations: [],
      interactionReplyCandidates: [],
      ownerClaimProviderUserId: null
    });
    // Small tick then release the in-flight notification send.
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseSend();

    await vi.waitFor(() => {
      expect(fx.transport.sentText).toHaveLength(2);
    }, { timeout: 5_000 });
    expect(fx.adapter.received[1]).toEqual({
      sessionId: fx.sessionId,
      text: "Follow up during in-flight send"
    });
    expect(fx.transport.sentText[1]!.text).toBe("Race reply settled.");

    // Archive the local session, then reply again: must return unavailable notice and create ZERO new sessions/conversations.
    const sessionsBefore = fx.store.listSessions().length;
    const current = fx.store.getSession(fx.sessionId);
    fx.store.updateSession(fx.sessionId, { archived: true }, current.revision);
    fx.transport.pushInbound({
      events: [directOwnerReplyEvent({
        requestId: "feishu:archived-reply",
        messageId: "om_archived_reply",
        text: "Try replying after archive",
        replyToMessageId: "om_bot_1"
      })],
      ignored: [],
      groupObservations: [],
      interactionReplyCandidates: [],
      ownerClaimProviderUserId: null
    });
    await vi.waitFor(() => {
      expect(fx.transport.sentText).toHaveLength(3);
    }, { timeout: 5_000 });
    expect(fx.transport.sentText[2]!.text).toContain("no longer available");
    expect(fx.store.listSessions()).toHaveLength(0);
    expect(fx.store.listSessions({ includeArchived: true })).toHaveLength(sessionsBefore);
    expect(fx.store.listMessagingConversations()).toHaveLength(0);
  });
});
