import { readFile } from "node:fs/promises";

import { create } from "@bufbuild/protobuf";
import {
  DiscordEmojiReactions,
  DiscordGroupActivation,
  DiscordMessagingConfigurationSchema,
  DiscordReplyQuoteMode,
  MessagingChannel,
  MessagingConnectionRuntimeStatus,
  PermissionMode
} from "@joko/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  DISCORD_SYSTEM_BOT_ID,
  DISCORD_SYSTEM_DM_ID,
  DISCORD_SYSTEM_GUILD_ID,
  DISCORD_SYSTEM_OWNER_ID,
  DISCORD_SYSTEM_ROOT_CHANNEL_ID,
  DISCORD_SYSTEM_THREAD_ID,
  DISCORD_SYSTEM_TOKEN,
  DiscordSystemFixture
} from "./discord-system-fixture.js";
import { waitFor } from "./fixture.js";
import {
  REAL_PI_MODEL_ID,
  REAL_PI_PROVIDER_ID,
  RealPiSystemFixture
} from "./real-pi-fixture.js";

const FIRST_MESSAGE_ID = "900000000000000001";
const SECOND_MESSAGE_ID = "900000000000000002";
const ATTACHMENT_ID = "888888888888888888";
const FIRST_REPLY = "DISCORD_E2_REPLY: the thread attachment reached the durable task.";
const SECOND_REPLY = "DISCORD_E2_RESTART_REPLY: the existing thread task resumed after restart.";

describe("Discord Messaging production product chain", () => {
  let fixture: RealPiSystemFixture | undefined;
  let discord: DiscordSystemFixture | undefined;

  afterEach(async () => {
    await fixture?.close({ removeRoot: true });
    fixture = undefined;
    await discord?.close();
    discord = undefined;
  });

  it("uses authenticated Connect, REST + Gateway, thread recovery, and a fresh context in the original owner task", { timeout: 120_000 }, async () => {
    discord = await DiscordSystemFixture.start();
    const attachmentBytes = new TextEncoder().encode("discord attachment product-chain evidence\n");
    discord.addAttachment({
      id: ATTACHMENT_ID,
      fileName: "discord-product-chain-note.txt",
      bytes: attachmentBytes,
      mimeType: "text/plain"
    });

    fixture = await startSystem(discord, ({ requestNumber }) => requestNumber === 1 ? FIRST_REPLY : SECOND_REPLY);
    const rootDirectory = fixture.rootDirectory;
    const paired = await fixture.pair("Discord Messaging E2 owner");
    const authKey = paired.authKey;

    const initialRoute = {
      targetId: "workspace-real-pi",
      providerId: REAL_PI_PROVIDER_ID,
      modelId: REAL_PI_MODEL_ID,
      effort: "off",
      fastMode: false,
      permissionMode: PermissionMode.ASK,
      planMode: false
    };
    await paired.clients.messaging.putMessagingRoute(initialRoute);
    const created = required((await paired.clients.messaging.createMessagingConnection({
      channel: MessagingChannel.DISCORD,
      ownerProviderUserId: DISCORD_SYSTEM_OWNER_ID,
      discordConfiguration: create(DiscordMessagingConfigurationSchema, {
        lifecycleAnnouncements: false,
        emojiReactions: DiscordEmojiReactions.OFF,
        replyQuoteDm: DiscordReplyQuoteMode.FIRST,
        replyQuoteGroup: DiscordReplyQuoteMode.FIRST,
        groupActivationRules: [{
          guildId: DISCORD_SYSTEM_GUILD_ID,
          channelId: DISCORD_SYSTEM_ROOT_CHANNEL_ID,
          activation: DiscordGroupActivation.ALWAYS
        }]
      })
    })).connection, "created Discord connection");
    const ticket = required((await paired.clients.messaging.beginMessagingCredentialUpload({
      connectionId: created.connectionId,
      expectedRevision: created.revision,
      expectedGeneration: created.generation
    })).ticket, "Discord credential upload ticket");
    const upload = await fetch(new URL(ticket.relativeEndpoint, fixture.baseUrl), {
      method: "PUT",
      headers: {
        authorization: `Bearer ${authKey}`,
        "content-type": "application/octet-stream"
      },
      body: Buffer.from(DISCORD_SYSTEM_TOKEN)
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
        && connection.providerAccountId === DISCORD_SYSTEM_BOT_ID
        && connection.credentialConfigured),
      "the production Discord worker to connect",
      15_000
    );

    discord.enqueueMessage({
      messageId: FIRST_MESSAGE_ID,
      channelId: DISCORD_SYSTEM_THREAD_ID,
      text: "Inspect the attached note in this approved thread.",
      attachmentId: ATTACHMENT_ID
    });
    await waitFor(
      async () => discord?.outboundMessages ?? [],
      (messages) => messages.some((message) => message.text === FIRST_REPLY),
      "the real Pi reply to leave through Discord REST",
      60_000
    );
    const firstReply = required(discord.outboundMessages.find(message => message.text === FIRST_REPLY), "confirmed edited reply");
    expect(discord.methods).toContain(`PATCH channels/${DISCORD_SYSTEM_THREAD_ID}/messages/${firstReply.messageId}`);
    expect(discord.methods.filter(method => method === `POST channels/${DISCORD_SYSTEM_THREAD_ID}/messages`)).toHaveLength(1);

    const firstRequest = required(fixture.application.store.listMessagingInboundRequests()[0], "first Discord request");
    expect(firstRequest).toMatchObject({
      status: "completed",
      providerRequestIds: [`discord:message:${FIRST_MESSAGE_ID}`],
      providerMessageId: FIRST_MESSAGE_ID,
      protectedContent: false
    });
    expect(firstRequest.artifactIds).toHaveLength(1);
    const staged = fixture.application.store.getArtifact(firstRequest.artifactIds[0]!);
    expect((await fixture.application.artifacts.readBlob(staged.blob)).data).toEqual(Buffer.from(attachmentBytes));
    const conversation = fixture.application.store.getMessagingConversation(firstRequest.conversationId!);
    expect(conversation).toMatchObject({
      status: "active",
      providerConversationId: DISCORD_SYSTEM_ROOT_CHANNEL_ID,
      providerThreadId: DISCORD_SYSTEM_THREAD_ID
    });
    const sessionId = required(conversation.sessionId, "Discord task Session");
    expect((await paired.clients.session.getSession({ sessionId })).session).toMatchObject({
      sessionId,
      targetId: "workspace-real-pi",
      backendId: "pi"
    });
    expect(fixture.providerRequests).toHaveLength(1);
    expect(discord.outboundMessages).toContainEqual(expect.objectContaining({
      channelId: DISCORD_SYSTEM_THREAD_ID,
      text: FIRST_REPLY,
      replyToMessageId: FIRST_MESSAGE_ID
    }));

    const resumesBeforeProbe = discord.resumeSequences.length;
    const diagnostic = await paired.clients.messaging.testMessagingConnection({ connectionId: created.connectionId });
    expect(diagnostic).toMatchObject({ ok: true, providerAccountId: DISCORD_SYSTEM_BOT_ID });
    expect(discord.resumeSequences).toHaveLength(resumesBeforeProbe);
    const readGatewayCursor = async () => {
      const cursor = discordCursor(fixture!.application.store.getMessagingConnection(created.connectionId).cursor);
      return { cursor, gatewaySequence: discord!.gatewaySequence(cursor.sessionId) };
    };
    const { cursor: cursorBeforeReconnect } = await waitFor(
      readGatewayCursor,
      ({ cursor, gatewaySequence }) => cursor.sequence === gatewaySequence,
      "the active Discord Gateway sequence to persist before disconnect",
      10_000
    );
    const resumesBeforeReconnect = discord.resumeSequences.length;
    discord.forceGatewayReconnect();
    await waitFor(
      async () => discord?.resumeSequences ?? [],
      (sequences) => sequences.length > resumesBeforeReconnect,
      "the live Discord Gateway to resume after disconnect",
      10_000
    );
    expect(discord.resumeSequences[resumesBeforeReconnect]).toBe(cursorBeforeReconnect.sequence);
    const { cursor: persistedCursor } = await waitFor(
      readGatewayCursor,
      ({ cursor, gatewaySequence }) => cursor.sessionId === cursorBeforeReconnect.sessionId
        && cursor.sequence > cursorBeforeReconnect.sequence && cursor.sequence === gatewaySequence,
      "the resumed Discord cursor to persist",
      10_000
    );

    const resumesBeforeRestart = discord.resumeSequences.length;
    const persistedProviderPort = fixture.providerPort;
    await fixture.close({ removeRoot: false });
    fixture = undefined;

    discord.enqueueMessage({
      messageId: SECOND_MESSAGE_ID,
      channelId: DISCORD_SYSTEM_THREAD_ID,
      text: "Continue in the same visible thread task after restart."
    });
    fixture = await startSystem(discord, () => SECOND_REPLY, { rootDirectory, persistedProviderPort });
    const restartedClients = fixture.clients(authKey);
    await waitFor(
      async () => discord?.resumeSequences ?? [],
      (sequences) => sequences.length > resumesBeforeRestart,
      "the persisted Discord Gateway session to resume after restart",
      15_000
    );
    expect(discord.resumeSequences[resumesBeforeRestart]).toBe(persistedCursor.sequence);
    await waitFor(
      async () => fixture!.application.store.getMessagingConnection(created.connectionId),
      (connection) => connection.runtimeStatus === "connected",
      "the persisted Discord connection to reconnect after restart",
      15_000
    );

    await waitFor(
      async () => ({
        messages: discord?.outboundMessages ?? [],
        requests: fixture!.application.store.listMessagingInboundRequests().map(({ id, status, runId, queueItemId, errorCode }) => ({
          id, status, runId, queueItemId, errorCode, runError: runId ? fixture!.application.store.getRun(runId).descriptor.error?.code : undefined
        })),
        deliveries: fixture!.application.store.listMessagingDeliveries().map(({ id, dedupeKey, kind, status, attempts, providerMessageId, errorCode }) => ({ id, dedupeKey, kind, status, attempts, providerMessageId, errorCode })),
        connection: { status: fixture!.application.store.getMessagingConnection(created.connectionId).runtimeStatus,
          errorCode: fixture!.application.store.getMessagingConnection(created.connectionId).errorCode },
        providerRequests: fixture!.providerRequests.length,
        diagnostics: JSON.stringify(fixture!.application.store.listDiagnostics({ limit: 8 }), (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)
      }),
      (state) => state.messages.some((message) => message.text === SECOND_REPLY && state.deliveries.some((delivery) =>
        delivery.kind === "text" && delivery.status === "sent" && delivery.providerMessageId === message.messageId)),
      "the restarted Discord worker to deliver the second reply",
      60_000
    );

    const requests = fixture.application.store.listMessagingInboundRequests();
    expect(requests).toHaveLength(2);
    expect(requests.flatMap((request) => request.providerRequestIds).sort()).toEqual([
      `discord:message:${FIRST_MESSAGE_ID}`,
      `discord:message:${SECOND_MESSAGE_ID}`
    ]);
    const secondRequest = required(requests.find((request) => request.providerMessageId === SECOND_MESSAGE_ID), "restarted Discord request");
    const admittedAttempt = fixture.application.store.getAttempt(required(secondRequest.attemptId, "admitted Attempt")).descriptor;
    const queue = fixture.application.store.getQueueItem(required(secondRequest.queueItemId, "original accepted Queue item"));
    const activeAttempt = fixture.application.store.getAttempt(required(queue.attemptId, "renewed Queue Attempt")).descriptor;
    expect(activeAttempt.runId).toBe(secondRequest.runId);
    expect(activeAttempt.generation).toBeGreaterThan(admittedAttempt.generation);
    const finalDelivery = required(fixture.application.store.listMessagingDeliveries()
      .find((delivery) => delivery.dedupeKey === `run:${queue.runId}:answer`), "restarted Discord final delivery");
    expect(finalDelivery.status).toBe("sent");
    const restartedConversation = required(
      fixture.application.store.listMessagingConversations({ connectionId: created.connectionId })[0],
      "restarted Discord conversation"
    );
    expect(restartedConversation.sessionId).toBe(sessionId);
    expect(restartedConversation.sessionGeneration).toBe(activeAttempt.generation);
    expect((await restartedClients.session.getSession({ sessionId })).session?.sessionId).toBe(sessionId);
    expect(fixture.providerRequests).toHaveLength(1);
    expect(discord.outboundMessages.filter((message) => message.replyToMessageId === SECOND_MESSAGE_ID)).toEqual([expect.objectContaining({
      channelId: DISCORD_SYSTEM_THREAD_ID,
      text: SECOND_REPLY,
      messageId: finalDelivery.providerMessageId,
      replyToMessageId: SECOND_MESSAGE_ID
    })]);

    const audioMessageId = "900000000000000003";
    const audioAttachmentId = "888888888888888889";
    const audio = await readFile(new URL("../../desktop/resources/native-task-status-sounds/ring-chime.mp3", import.meta.url));
    discord.addAttachment({ id: audioAttachmentId, fileName: "discord-chime.mp3", bytes: audio, mimeType: "audio/mpeg" });
    discord.enqueueMessage({
      messageId: audioMessageId, channelId: DISCORD_SYSTEM_DM_ID,
      text: "Inspect this direct audio attachment.", attachmentId: audioAttachmentId
    });
    await waitFor(
      async () => discord?.outboundMessages ?? [],
      (messages) => messages.some((message) => message.channelId === DISCORD_SYSTEM_DM_ID
        && message.replyToMessageId === audioMessageId && message.text === SECOND_REPLY),
      "the Discord owner DM audio turn to finish",
      30_000
    );
    const audioRequest = required(fixture.application.store.listMessagingInboundRequests()
      .find((request) => request.providerMessageId === audioMessageId), "Discord audio request");
    expect(audioRequest.status).toBe("completed");
    expect(audioRequest.artifactIds).toHaveLength(1);
    expect(fixture.application.store.getMessagingConversation(audioRequest.conversationId!)).toMatchObject({
      conversationKind: "direct", providerConversationId: DISCORD_SYSTEM_DM_ID
    });
    const storedAudio = fixture.application.store.getArtifact(audioRequest.artifactIds[0]!);
    expect(storedAudio.blob).toMatchObject({ fileName: "discord-chime.mp3", mimeType: "audio/mpeg", byteLength: audio.byteLength });
    expect((await fixture.application.artifacts.readBlob(storedAudio.blob)).data).toEqual(audio);
    expect(fixture.providerRequests).toHaveLength(2);
    const audioPath = await fixture.application.artifacts.resolveBlobPath(storedAudio.blob);
    expect(JSON.stringify(fixture.providerRequests[1]?.body)).toContain(JSON.stringify(audioPath).slice(1, -1));

    const store = fixture.application.store;
    const direct = store.getMessagingConversation(audioRequest.conversationId!);
    const directSessionId = required(direct.sessionId, "Discord owner task Session");
    await waitFor(async () => {
      try { fixture!.application.sessionHost.assertSessionLifecycleIdle(directSessionId); return true; }
      catch { return false; }
    }, ready => ready, "the original Discord owner task to settle", 10_000);
    const originalDirect = store.getSession(directSessionId).descriptor;
    const restartRoute = required((await restartedClients.messaging.putMessagingRoute({
      ...initialRoute, connectionId: created.connectionId, permissionMode: PermissionMode.AUTO
    })).route, "Discord connection default for the restart");
    expect(restartRoute.scopeKey).not.toBe(direct.routeScopeKey);
    const resetId = "900000000000000004";
    discord.enqueueMessage({ messageId: resetId, channelId: DISCORD_SYSTEM_DM_ID, text: "/new" });
    await waitFor(async () => discord?.outboundMessages ?? [], messages => messages.some(message =>
      message.channelId === DISCORD_SYSTEM_DM_ID && message.replyToMessageId === resetId && message.text === "A new conversation is ready."),
    "the original Discord owner task to start a fresh context", 25_000);
    const resetDirect = store.getSession(directSessionId).descriptor;
    expect(resetDirect).toMatchObject({ id: directSessionId, targetId: originalDirect.targetId,
      backendId: originalDirect.backendId, permissionMode: "auto", binding: { generation: originalDirect.binding.generation + 1 } });
    expect(resetDirect.binding.opaqueRef).not.toBe(originalDirect.binding.opaqueRef);
    expect(store.getMessagingConversation(direct.id)).toMatchObject({ status: "active", sessionId: directSessionId,
      sessionGeneration: resetDirect.binding.generation, routeScopeKey: restartRoute.scopeKey, permissionMode: "auto" });
    expect(store.getMessagingConversation(restartedConversation.id).sessionGeneration).toBe(restartedConversation.sessionGeneration);
    expect(store.listEvents({ sessionId: directSessionId }).map(event => event.payload.type)).not.toContain("message_complete");
    expect(store.listEvents({ sessionId: directSessionId, includeTombstoned: true }).map(event => event.payload.type)).toContain("message_complete");
    expect((await fixture.application.artifacts.readBlob(storedAudio.blob)).data).toEqual(audio);
    expect(fixture.providerRequests).toHaveLength(2);

    const freshId = "900000000000000005";
    const freshPrompt = "Read this newly started Discord conversation.";
    discord.enqueueMessage({ messageId: freshId, channelId: DISCORD_SYSTEM_DM_ID, text: freshPrompt });
    await waitFor(async () => discord?.outboundMessages ?? [], messages => messages.some(message =>
      message.channelId === DISCORD_SYSTEM_DM_ID && message.replyToMessageId === freshId && message.text === SECOND_REPLY),
    "the first Pi turn in the new Discord context", 25_000);
    const fresh = required(store.listMessagingInboundRequests().find(request => request.providerMessageId === freshId), "fresh Discord request");
    expect(store.getQueueItem(fresh.queueItemId!).sessionId).toBe(directSessionId);
    expect(store.listMessagingInboundRequests().some(request => request.providerMessageId === resetId)).toBe(false);
    expect(fixture.providerRequests).toHaveLength(3);
    const freshProviderBody = JSON.stringify(fixture.providerRequests[2]?.body);
    expect(freshProviderBody).toContain(freshPrompt);
    expect(freshProviderBody).not.toContain("Inspect this direct audio attachment.");

    const durableProjection = JSON.stringify({
      settings: fixture.application.store.listSettings(),
      connections: fixture.application.store.listMessagingConnections(),
      requests: fixture.application.store.listMessagingInboundRequests(),
      deliveries: fixture.application.store.listMessagingDeliveries(),
      diagnostics: fixture.application.store.listDiagnostics({ limit: 200 })
    }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    expect(durableProjection).not.toContain(DISCORD_SYSTEM_TOKEN);
  });
});

async function startSystem(
  discord: DiscordSystemFixture,
  reply: (input: { readonly requestNumber: number }) => string,
  restart?: { readonly rootDirectory: string; readonly persistedProviderPort: number }
): Promise<RealPiSystemFixture> {
  return RealPiSystemFixture.start({
    ...restart,
    keepRoot: restart === undefined,
    discordApiBaseUrl: discord.apiBaseUrl,
    messagingPollTimeoutSeconds: 1,
    messagingRetryDelayMs: 250,
    providerResponder: ({ requestNumber }) => ({ kind: "text", text: reply({ requestNumber }) })
  });
}

function discordCursor(value: string | null | undefined): { sessionId: string; sequence: number } {
  if (value === null || value === undefined) throw new Error("Missing Discord cursor.");
  const parsed = JSON.parse(value) as { readonly sequence?: unknown; readonly sessionId?: unknown };
  if (typeof parsed.sessionId !== "string" || typeof parsed.sequence !== "number" || !Number.isSafeInteger(parsed.sequence)) {
    throw new Error("Invalid Discord cursor.");
  }
  return { sessionId: parsed.sessionId, sequence: parsed.sequence };
}

function required<T>(value: T | null | undefined, label: string): T {
  if (value === undefined || value === null) throw new Error(`Missing ${label}.`);
  return value;
}
