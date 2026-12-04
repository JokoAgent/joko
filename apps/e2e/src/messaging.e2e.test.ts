import { readFile } from "node:fs/promises";

import { create } from "@bufbuild/protobuf";
import {
  MessagingChannel,
  MessagingConnectionRuntimeStatus,
  PermissionMode,
  TelegramEmojiReactions,
  TelegramGroupActivation,
  TelegramMessagingConfigurationSchema,
  TelegramReplyQuoteMode
} from "@joko/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { waitFor } from "./fixture.js";
import {
  REAL_PI_MODEL_ID,
  REAL_PI_PROVIDER_ID,
  RealPiSystemFixture
} from "./real-pi-fixture.js";
import {
  TELEGRAM_SYSTEM_OWNER_ID,
  TELEGRAM_SYSTEM_TOKEN,
  TelegramSystemFixture
} from "./telegram-system-fixture.js";

const FIRST_REPLY = "TELEGRAM_E2_REPLY: the attached note reached the durable task.";
const SECOND_REPLY = "TELEGRAM_E2_RESTART_REPLY: the existing task resumed after restart.";

describe("Telegram Messaging production product chain", () => {
  let fixture: RealPiSystemFixture | undefined;
  let telegram: TelegramSystemFixture | undefined;

  afterEach(async () => {
    await fixture?.close({ removeRoot: true });
    fixture = undefined;
    await telegram?.close();
    telegram = undefined;
  });

  it("uses authenticated Connect, one-shot credentials, real HTTP, SQLite, attachments, and restart recovery", { timeout: 120_000 }, async () => {
    const chatId = -100123;
    telegram = await TelegramSystemFixture.start();
    const attachmentBytes = new TextEncoder().encode("telegram attachment product-chain evidence\n");
    telegram.addFile({
      fileId: "telegram-note-1",
      path: "documents/product-chain-note.txt",
      bytes: attachmentBytes,
      mimeType: "text/plain"
    });

    fixture = await startSystem(telegram, ({ requestNumber }) => requestNumber === 1 ? FIRST_REPLY : SECOND_REPLY);
    const rootDirectory = fixture.rootDirectory;
    const paired = await fixture.pair("Telegram Messaging E2 owner");
    const authKey = paired.authKey;

    await paired.clients.messaging.putMessagingRoute({
      targetId: "workspace-real-pi",
      providerId: REAL_PI_PROVIDER_ID,
      modelId: REAL_PI_MODEL_ID,
      effort: "off",
      fastMode: false,
      permissionMode: PermissionMode.ASK,
      planMode: false
    });
    const created = required((await paired.clients.messaging.createMessagingConnection({
      channel: MessagingChannel.TELEGRAM,
      ownerProviderUserId: String(TELEGRAM_SYSTEM_OWNER_ID),
      telegramConfiguration: create(TelegramMessagingConfigurationSchema, {
        emojiReactions: TelegramEmojiReactions.OFF,
        replyQuoteDm: TelegramReplyQuoteMode.FIRST,
        replyQuoteGroup: TelegramReplyQuoteMode.FIRST,
        groupActivationRules: [{ chatId: String(chatId), activation: TelegramGroupActivation.MENTION }]
      })
    })).connection, "created Telegram connection");
    const ticket = required((await paired.clients.messaging.beginMessagingCredentialUpload({
      connectionId: created.connectionId,
      expectedRevision: created.revision,
      expectedGeneration: created.generation
    })).ticket, "Telegram credential upload ticket");
    const upload = await fetch(new URL(ticket.relativeEndpoint, fixture.baseUrl), {
      method: "PUT",
      headers: {
        authorization: `Bearer ${paired.authKey}`,
        "content-type": "application/octet-stream"
      },
      body: Buffer.from(TELEGRAM_SYSTEM_TOKEN)
    });
    expect(upload.status).toBe(204);
    await paired.clients.messaging.commitMessagingCredential({
      credentialUploadTicketId: ticket.ticketId,
      enable: true
    });

    await waitFor(
      () => paired.clients.messaging.getMessagingSettings({}),
      (settings) => settings.connections.some((connection) =>
        connection.connectionId === created.connectionId
        && connection.runtimeStatus === MessagingConnectionRuntimeStatus.CONNECTED
        && connection.providerAccountId === "700"
        && connection.credentialConfigured),
      "the production Telegram worker to connect",
      15_000
    );

    telegram.enqueueGroupMessage({ chatId: -700, updateId: 9000, messageId: 99, text: "Background before the bot went idle." });
    await waitFor(async () => fixture!.application.store.getMessagingConnection(created.connectionId).cursor,
      cursor => cursor === "9001", "the last offset before the idle sequence reset", 15_000);
    telegram.startNewUpdateSequence();
    let admittedAtAcknowledgement: boolean | undefined;
    telegram.onPoll = offset => {
      if (offset === 200 && admittedAtAcknowledgement === undefined) {
        admittedAtAcknowledgement = fixture!.application.store.listMessagingInboundRequests()
          .some(request => request.providerRequestIds.includes("telegram:update:199"));
      }
    };
    for (let updateId = 100; updateId < 199; updateId++) {
      telegram.enqueueGroupMessage({ chatId: -700, updateId, messageId: updateId, text: "Unaddressed group update." });
    }
    telegram.enqueueDirectMessage({
      updateId: 199,
      messageId: 100,
      text: "Inspect the attached product-chain note.",
      fileId: "telegram-note-1",
      fileName: "product-chain-note.txt",
      mimeType: "text/plain"
    });
    await waitFor(
      async () => telegram?.outboundMessages ?? [],
      (messages) => messages.some((message) => message.text === FIRST_REPLY),
      "the real Pi reply to leave through Telegram HTTP",
      60_000
    );

    const firstRequest = required(fixture.application.store.listMessagingInboundRequests()[0], "first Messaging request");
    expect(firstRequest).toMatchObject({
      status: "completed",
      providerRequestIds: ["telegram:update:199"],
      providerMessageId: "100",
      protectedContent: false
    });
    expect(firstRequest.artifactIds).toHaveLength(1);
    const staged = fixture.application.store.getArtifact(firstRequest.artifactIds[0]!);
    expect((await fixture.application.artifacts.readBlob(staged.blob)).data).toEqual(Buffer.from(attachmentBytes));
    const conversation = fixture.application.store.getMessagingConversation(firstRequest.conversationId!);
    expect(conversation.status).toBe("active");
    const sessionId = required(conversation.sessionId, "Telegram task Session");
    expect((await paired.clients.session.getSession({ sessionId })).session).toMatchObject({
      sessionId,
      targetId: "workspace-real-pi",
      backendId: "pi"
    });
    expect(fixture.providerRequests).toHaveLength(1);
    expect(telegram.methodCount("getFile")).toBe(1);

    const probesBeforeConflict = telegram.methodCount("getMe");
    telegram.failNextPollWithConflict();
    await waitFor(
      async () => fixture!.application.store.getMessagingConnection(created.connectionId),
      (connection) => connection.runtimeStatus === "conflict" && connection.errorCode === "polling_conflict",
      "the durable Telegram polling-conflict state",
      10_000
    );
    await waitFor(
      async () => fixture!.application.store.getMessagingConnection(created.connectionId),
      (connection) => connection.runtimeStatus === "connected"
        && telegram!.methodCount("getMe") > probesBeforeConflict,
      "the Telegram worker to recover after conflict",
      10_000
    );

    const firstCursor = fixture.application.store.getMessagingConnection(created.connectionId).cursor;
    expect(firstCursor).toBe("200");
    expect(admittedAtAcknowledgement).toBe(true);
    telegram.onPoll = undefined;
    await fixture.close({ removeRoot: false });
    fixture = undefined;

    let heldProviderReply: Promise<void> | undefined;
    fixture = await startSystem(telegram, async () => {
      await heldProviderReply;
      return SECOND_REPLY;
    }, rootDirectory);
    const restartedClients = fixture.clients(authKey);
    await waitFor(
      async () => fixture!.application.store.getMessagingConnection(created.connectionId),
      (connection) => connection.runtimeStatus === "connected" && connection.cursor === firstCursor,
      "the persisted Telegram connection to reconnect after restart",
      15_000
    );
    telegram.redeliverOnNextPoll(199);
    telegram.enqueueDirectMessage({
      updateId: 200,
      messageId: 101,
      text: "Continue in the same visible task after restart."
    });
    await waitFor(
      async () => telegram?.outboundMessages ?? [],
      (messages) => messages.some((message) => message.text === SECOND_REPLY),
      "the restarted Telegram worker to deliver the second reply",
      60_000
    );

    const requests = fixture.application.store.listMessagingInboundRequests();
    expect(requests).toHaveLength(2);
    expect(requests.flatMap((request) => request.providerRequestIds).sort()).toEqual([
      "telegram:update:199",
      "telegram:update:200"
    ]);
    const restartedConversation = required(
      fixture.application.store.listMessagingConversations({ connectionId: created.connectionId }).find(item => item.id === conversation.id),
      "restarted Telegram conversation"
    );
    expect(restartedConversation.sessionId).toBe(sessionId);
    expect(fixture.application.store.getMessagingConnection(created.connectionId).cursor).toBe("201");
    expect((await restartedClients.session.getSession({ sessionId })).session?.sessionId).toBe(sessionId);
    expect(fixture.providerRequests).toHaveLength(1);

    const audio = await readFile(new URL("../../desktop/resources/native-task-status-sounds/ring-chime.mp3", import.meta.url));
    telegram.addFile({ fileId: "native-audio-102", path: "music/chime.mp3", bytes: audio, mimeType: "audio/mpeg" });
    telegram.enqueueDirectMessage({
      updateId: 201, messageId: 102, text: "Compare this native audio and the quoted note.",
      fileId: "native-audio-102", attachmentKind: "audio", mimeType: "application/octet-stream", replyToMessageId: 100
    });
    await waitFor(
      async () => telegram?.outboundMessages ?? [],
      (messages) => messages.some((message) => message.replyToMessageId === 102 && message.text === SECOND_REPLY),
      "the native Telegram audio and quoted attachment turn to finish",
      30_000
    );
    const audioRequest = required(fixture.application.store.listMessagingInboundRequests()
      .find((request) => request.providerMessageId === "102"), "native Telegram audio request");
    expect(audioRequest).toMatchObject({ status: "completed", conversationId: restartedConversation.id });
    expect(audioRequest.artifactIds).toHaveLength(2);
    const storedAudio = fixture.application.store.getArtifact(audioRequest.artifactIds[0]!);
    expect(storedAudio.blob).toMatchObject({ fileName: "chime.mp3", mimeType: "audio/mpeg", byteLength: audio.byteLength });
    expect((await fixture.application.artifacts.readBlob(storedAudio.blob)).data).toEqual(audio);
    const quoted = fixture.application.store.getArtifact(audioRequest.artifactIds[1]!);
    expect(quoted).toMatchObject({
      blob: { fileName: "product-chain-note.txt", mimeType: "text/plain" },
      sessionId, runId: audioRequest.runId
    });
    expect(quoted.blob.id).not.toBe(staged.blob.id);
    expect((await fixture.application.artifacts.readBlob(quoted.blob)).data).toEqual(Buffer.from(attachmentBytes));
    expect(telegram.methodCount("getFile")).toBe(3);
    expect(fixture.providerRequests).toHaveLength(2);
    const audioPath = await fixture.application.artifacts.resolveBlobPath(storedAudio.blob);
    const quotedPath = await fixture.application.artifacts.resolveBlobPath(quoted.blob);
    const messages = fixture.providerRequests[1]?.body["messages"];
    expect(Array.isArray(messages)).toBe(true);
    const lastUser = Array.isArray(messages) ? messages.findLast((message: unknown) =>
      typeof message === "object" && message !== null && "role" in message && message.role === "user") : undefined;
    const userInput = JSON.stringify(lastUser);
    expect(userInput).toContain("Compare this native audio and the quoted note.");
    expect(userInput).toContain(JSON.stringify(audioPath).slice(1, -1));
    expect(userInput).toContain(JSON.stringify(quotedPath).slice(1, -1));

    const photo = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"
    );
    telegram.addFile({ fileId: "group-photo-103", path: "photos/group-photo.png", bytes: photo, mimeType: "image/png" });
    const threadId = 7;
    const groupPrompt = "Describe the earlier group photo.";
    telegram.enqueueGroupMessage({ chatId, threadId, updateId: 202, messageId: 103, text: "Photo from the group", photoFileId: "group-photo-103" });
    await waitFor(
      async () => fixture?.application.store.getMessagingConnection(created.connectionId).cursor,
      (cursor) => cursor === "203", "Telegram to observe the group photo", 15_000
    );
    expect(telegram.methodCount("getFile")).toBe(3);
    expect(fixture.providerRequests).toHaveLength(2);
    telegram.enqueueGroupMessage({ chatId, threadId, updateId: 203, messageId: 104, text: `@joko_system_bot ${groupPrompt}` });
    await waitFor(
      async () => telegram?.outboundMessages ?? [],
      (replies) => replies.some((message) => message.chatId === chatId && message.threadId === threadId
        && message.replyToMessageId === 104 && message.text === SECOND_REPLY),
      "the Telegram group photo turn to finish", 30_000
    );
    const groupRequest = required(fixture.application.store.listMessagingInboundRequests()
      .find((request) => request.providerMessageId === "104"), "Telegram group request");
    expect(groupRequest).toMatchObject({ status: "completed", artifactIds: [] });
    const groupQueue = fixture.application.store.getQueueItem(groupRequest.queueItemId!);
    expect(groupQueue.body).toMatchObject({ images: [], files: [] });
    expect(groupQueue.body.text).toContain("Photo from the group");
    expect(fixture.application.store.listArtifacts({ sessionId: groupQueue.sessionId })).toEqual([]);
    expect(telegram.methodCount("getFile")).toBe(4);
    expect(fixture.providerRequests).toHaveLength(3);
    const providerGroupInput = JSON.stringify(fixture.providerRequests[2]?.body["messages"]);
    expect(providerGroupInput).toContain(groupPrompt);
    expect(providerGroupInput).toContain(`data:image/png;base64,${photo.toString("base64")}`);
    const nativeGroupFile = fixture.application.store.getSession(groupQueue.sessionId).descriptor.binding.opaqueRef;
    const nativeGroupHistory = await readFile(nativeGroupFile, "utf8");
    expect(nativeGroupHistory).toContain(groupPrompt);
    expect(nativeGroupHistory).not.toContain(photo.toString("base64"));

    let releaseProvider!: () => void;
    heldProviderReply = new Promise<void>(resolve => { releaseProvider = resolve; });
    try {
      const store = fixture.application.store;
      const requestFor = (id: string) => store.listMessagingInboundRequests().find(request => request.providerMessageId === id);
      telegram.enqueueDirectMessage({ updateId: 204, messageId: 105, text: "Keep this original turn running." });
      await waitFor(async () => fixture?.providerRequests.length ?? 0, count => count === 4, "the held Pi request", 15_000);
      const active = required(requestFor("105"), "active Telegram request");
      await waitFor(async () => store.getQueueItem(active.queueItemId!).state, state => state === "backend_accepted",
        "Pi to accept the original Telegram input", 15_000);
      telegram.enqueueDirectMessage({ updateId: 205, messageId: 106, text: "This queued input must be cancelled." });
      const queued = required(await waitFor(async () => requestFor("106"), request => request?.status === "queued",
        "the next Telegram message to queue", 15_000), "queued Telegram request");
      expect(store.getQueueItem(queued.queueItemId!).state).toBe("accepted");

      telegram.enqueueDirectMessage({ updateId: 206, messageId: 107, text: "!stop" });
      const replies = await waitFor(async () => telegram?.outboundMessages ?? [],
        messages => messages.some(message => message.replyToMessageId === 107),
        "the stop receipt on the original Telegram message", 20_000);
      expect(replies.find(message => message.replyToMessageId === 107)?.text)
        .toMatch(/^(?:Stopped the current turn|Stop requested for the current turn)\. Cancelled 1 queued message\.$/u);
      await waitFor(async () => requestFor("105")?.status, status => status === "cancelled", "Pi to settle the aborted turn", 15_000);
      expect(store.getRun(active.runId!).descriptor.state).toBe("aborted");
      expect(store.getQueueItem(queued.queueItemId!).state).toBe("cancelled");
      expect(requestFor("106")?.status).toBe("cancelled");
      expect(requestFor("107")).toBeUndefined();
      expect(store.getMessagingConversation(restartedConversation.id).sessionId).toBe(sessionId);
      expect(fixture.providerRequests).toHaveLength(4);
    } finally {
      releaseProvider();
    }

    telegram.enqueueDirectMessage({ updateId: 207, messageId: 108, text: "/new" });
    await waitFor(async () => telegram?.outboundMessages ?? [], messages => messages.some(message =>
      message.replyToMessageId === 108 && message.text === "A new conversation is ready. Previous task history was archived."),
    "the new direct Telegram conversation", 25_000);
    const freshId = required(fixture.application.store.getMessagingConversation(restartedConversation.id).sessionId, "fresh Telegram task");
    expect(freshId).not.toBe(sessionId);
    expect(fixture.application.store.getSession(sessionId).descriptor.archived).toBe(true);
    expect(fixture.application.store.getArtifact(staged.blob.id).sessionId).toBe(sessionId);
    expect(fixture.providerRequests).toHaveLength(4);

    const freshPrompt = "Use only this fresh conversation.";
    telegram.enqueueDirectMessage({ updateId: 208, messageId: 109, text: freshPrompt });
    await waitFor(async () => telegram?.outboundMessages ?? [], messages => messages.some(message =>
      message.replyToMessageId === 109 && message.text === SECOND_REPLY), "a reply from the fresh Telegram task", 25_000);
    const freshRequest = required(fixture.application.store.listMessagingInboundRequests()
      .find(request => request.providerMessageId === "109"), "fresh Telegram request");
    expect(fixture.application.store.getQueueItem(freshRequest.queueItemId!).sessionId).toBe(freshId);
    expect(fixture.providerRequests).toHaveLength(5);
    const freshProviderInput = JSON.stringify(fixture.providerRequests[4]?.body["messages"]);
    expect(freshProviderInput).toContain(freshPrompt);
    expect(freshProviderInput).not.toContain("Keep this original turn running.");
    expect(freshProviderInput).not.toContain("Compare this native audio and the quoted note.");

    const store = fixture.application.store;
    const topic = store.getMessagingConversation(groupRequest.conversationId!);
    const otherTopicText = "A message in the neighboring topic.";
    const newBackground = "An update since the last accepted topic message.";
    telegram.enqueueGroupMessage({ chatId, threadId: 8, updateId: 209, messageId: 110, text: otherTopicText });
    telegram.enqueueGroupMessage({ chatId, threadId, updateId: 210, messageId: 111, text: newBackground });
    await waitFor(async () => store.getMessagingConnection(created.connectionId).cursor, cursor => cursor === "211",
      "the two topic observations", 15_000);
    const otherTopic = required(store.listMessagingConversations({ connectionId: created.connectionId })
      .find(conversation => conversation.providerThreadId === "8"), "the neighboring Telegram topic");
    telegram.enqueueGroupMessage({ chatId, threadId, updateId: 211, messageId: 112, text: "/new" });
    await waitFor(async () => telegram?.outboundMessages ?? [], messages => messages.some(message =>
      message.chatId === chatId && message.threadId === threadId && message.replyToMessageId === 112
      && message.text === "A new conversation is ready. Previous task history was archived."), "the new Telegram topic task", 25_000);
    const newTopic = store.getMessagingConversation(topic.id);
    const newTopicId = required(newTopic.sessionId, "the replacement Telegram topic task");
    expect(newTopicId).not.toBe(groupQueue.sessionId);
    expect(store.getSession(groupQueue.sessionId).descriptor.archived).toBe(true);
    expect(store.getMessagingConversation(otherTopic.id)).toEqual(otherTopic);
    expect(store.getMessagingConversation(restartedConversation.id).sessionId).toBe(freshId);
    expect(fixture.providerRequests).toHaveLength(5);

    const newTopicPrompt = "Summarize the new topic update.";
    telegram.enqueueGroupMessage({ chatId, threadId, updateId: 212, messageId: 113, text: `@joko_system_bot ${newTopicPrompt}` });
    await waitFor(async () => telegram?.outboundMessages ?? [], messages => messages.some(message =>
      message.chatId === chatId && message.threadId === threadId && message.replyToMessageId === 113
      && message.text === SECOND_REPLY), "the reply from the replacement Telegram topic task", 25_000);
    const newTopicRequest = required(store.listMessagingInboundRequests().find(request => request.providerMessageId === "113"),
      "the replacement topic input");
    expect(store.getQueueItem(newTopicRequest.queueItemId!).sessionId).toBe(newTopicId);
    expect(fixture.providerRequests).toHaveLength(6);
    expect(telegram.methodCount("getFile")).toBe(4);
    const replacementTopicInput = JSON.stringify(fixture.providerRequests[5]?.body["messages"]);
    expect(replacementTopicInput).toContain(newBackground);
    expect(replacementTopicInput).toContain(newTopicPrompt);
    expect(replacementTopicInput).not.toContain(otherTopicText);
    expect(replacementTopicInput).not.toContain("Photo from the group");
    expect(replacementTopicInput).not.toContain(groupPrompt);
    expect(replacementTopicInput).not.toContain(photo.toString("base64"));

    const durableProjection = JSON.stringify({
      settings: fixture.application.store.listSettings(),
      connections: fixture.application.store.listMessagingConnections(),
      requests: fixture.application.store.listMessagingInboundRequests(),
      deliveries: fixture.application.store.listMessagingDeliveries(),
      diagnostics: fixture.application.store.listDiagnostics({ limit: 200 })
    }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    expect(durableProjection).not.toContain(TELEGRAM_SYSTEM_TOKEN);
  });
});

async function startSystem(
  telegram: TelegramSystemFixture,
  reply: (input: { readonly requestNumber: number }) => string | Promise<string>,
  rootDirectory?: string
): Promise<RealPiSystemFixture> {
  return RealPiSystemFixture.start({
    ...(rootDirectory === undefined ? {} : { rootDirectory }),
    keepRoot: rootDirectory === undefined,
    telegramApiBaseUrl: telegram.baseUrl,
    messagingRetryDelayMs: 250,
    providerSupportsImages: true,
    providerResponder: async ({ requestNumber }) => ({ kind: "text", text: await reply({ requestNumber }) })
  });
}

function required<T>(value: T | null | undefined, label: string): T {
  if (value === undefined || value === null) throw new Error(`Missing ${label}.`);
  return value;
}
