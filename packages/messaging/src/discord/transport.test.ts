import { once } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer, type RawData } from "ws";

import { messagingServiceShutdown } from "../types.js";
import { DiscordTransport } from "./transport.js";

const TOKEN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcd";
const BOT_ID = "222222222222222222";
const OWNER_ID = "111111111111111111";
const DM_ID = "444444444444444444";
const MESSAGE_ID = "900000000000000001";
const servers: WebSocketServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("DiscordTransport effects", () => {
  it("limits the chat directory to enabled channel roots in the original Discord guild", async () => {
    const guild = "555555555555555555", wrong = "777777777777777777";
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v10/guilds/" + guild) return json({ id: guild, name: "Guild" });
      if (path === "/api/v10/guilds/" + guild + "/channels") return json([
        { id: MESSAGE_ID, type: 11, guild_id: guild }, { id: DM_ID, type: 0, guild_id: wrong },
        { id: OWNER_ID, type: 0, guild_id: guild }, { id: BOT_ID, type: 0, guild_id: guild, name: "Work" }
      ]);
      throw new Error("Unrelated guild");
    });
    const transport = new DiscordTransport({ token: TOKEN, connectionId: "discord-directory", generation: 1, ownerUserId: OWNER_ID,
      groupActivation: { [guild + "/" + BOT_ID]: "mention", [guild + "/" + MESSAGE_ID]: "always",
        [guild + "/" + DM_ID]: "always", [wrong + "/" + OWNER_ID]: "disabled" },
      apiBaseUrl: "http://127.0.0.1:7777/api/v10/", fetch });
    expect(await transport.listChatDirectory()).toEqual([{ id: BOT_ID, name: "Guild #Work" }]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("closes an in-flight resume with the intended session lifetime (service shutdown=%s)", async shutdown => {
    const gateway = await gatewayServer();
    const controller = new AbortController();
    const closed = new Promise<number>(resolve => gateway.once("connection", socket => {
      socket.once("close", resolve);
      socket.on("message", raw => {
        const packet = parse(raw);
        if (packet.op === 1) socket.send(JSON.stringify({ op: 11, d: null }));
        if (packet.op === 6) controller.abort(shutdown ? messagingServiceShutdown : undefined);
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 250 } }));
    }));
    const transport = new DiscordTransport({ connectionId: "resuming", generation: 1, token: TOKEN, ownerUserId: OWNER_ID,
      groupActivation: {}, apiBaseUrl: "http://127.0.0.1:7777/api/v10/",
      initialCursor: JSON.stringify({ format: 1, sessionId: "saved-session", resumeGatewayUrl: serverUrl(gateway), sequence: 42 }),
      fetch: async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/users/@me")) return json(bot());
        if (path.endsWith("/users/@me/channels")) return json({ id: DM_ID, type: 1 });
        if (path.endsWith("/gateway/bot")) return json({ url: serverUrl(gateway) });
        return json({}, 404);
      }
    });
    try {
      await expect(transport.probe(controller.signal)).rejects.toMatchObject({ code: "cancelled" });
      expect(await closed).toBe(shutdown ? 4000 : 1000);
    } finally { await transport.close(); }
  });

  it("uses direct Discord surfaces for replies, files, cards, typing, and reaction replacement", async () => {
    const gateway = await gatewayServer();
    gateway.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const packet = parse(raw);
        if (packet.op === 1) socket.send(JSON.stringify({ op: 11, d: null }));
        if (packet.op === 2) {
          socket.send(JSON.stringify({
            op: 0,
            s: 1,
            t: "READY",
            d: {
              session_id: "transport-effects-session",
              resume_gateway_url: serverUrl(gateway),
              user: bot()
            }
          }));
        }
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 250 } }));
    });

    const requests: Array<{
      readonly method: string;
      readonly path: string;
      readonly body?: unknown;
    }> = [];
    let nextMessageId = 900000000000000100n;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bot ${TOKEN}`);
      let body: unknown;
      if (typeof init?.body === "string") body = JSON.parse(init.body) as unknown;
      if (init?.body instanceof FormData) {
        body = {
          payload: JSON.parse(String(init.body.get("payload_json"))) as unknown,
          fileName: (init.body.get("files[0]") as File).name
        };
      }
      requests.push({ method, path: url.pathname, ...(body === undefined ? {} : { body }) });
      if (method === "GET" && url.pathname.endsWith("/users/@me")) return json(bot());
      if (method === "POST" && url.pathname.endsWith("/users/@me/channels")) return json({ id: DM_ID, type: 1 });
      if (method === "GET" && url.pathname.endsWith("/gateway/bot")) return json({ url: serverUrl(gateway) });
      if (method === "POST" && url.pathname.endsWith(`/channels/${DM_ID}/typing`)) return empty();
      if ((method === "PUT" || method === "DELETE") && url.pathname.includes("/reactions/")) return empty();
      const edit = new RegExp(`/channels/${DM_ID}/messages/([1-9][0-9]{16,19})$`, "u").exec(url.pathname);
      if (method === "PATCH" && edit !== null) return json(message(edit[1]!));
      if (method === "DELETE" && edit !== null) return empty();
      if (method === "POST" && url.pathname.endsWith(`/channels/${DM_ID}/messages`)) {
        nextMessageId += 1n;
        return json(message(String(nextMessageId)));
      }
      return json({ message: "missing fixture route" }, 404);
    }) as unknown as typeof globalThis.fetch;
    const transport = new DiscordTransport({
      token: TOKEN,
      connectionId: "discord-effects",
      generation: 1,
      ownerUserId: OWNER_ID,
      groupActivation: {},
      apiBaseUrl: "http://127.0.0.1:7777/api/v10/",
      fetch,
      gatewayRandom: () => 0
    });

    await transport.probe();
    const address = transport.ownerAddress();
    expect(address).toMatchObject({
      channel: "discord",
      providerConversationId: DM_ID,
      providerThreadId: null,
      conversationKind: "direct"
    });
    await transport.sendTextPart({ address, text: "reply", replyToMessageId: MESSAGE_ID });
    await transport.editTextPart({ address, messageId: MESSAGE_ID, text: "Updated @everyone" });
    await transport.removeTextPart({ address, messageId: MESSAGE_ID });
    await transport.sendAttachments({
      address,
      attachments: [{
        kind: "file",
        bytes: new TextEncoder().encode("attachment"),
        fileName: "evidence.txt",
        mimeType: "text/plain"
      }]
    });
    await transport.sendAttachments({ address, omittedImages: 2,
      attachments: [{ kind: "image", bytes: new Uint8Array([1]), fileName: "remaining.png", mimeType: "image/png" }] });
    const card = await transport.sendInteractionCard({
      address,
      text: "Choose one",
      buttons: Array.from({ length: 6 }, (_, index) => ({ label: `Choice ${index + 1}`, actionValue: `choice_${index + 1}` }))
    });
    await transport.clearInteractionCard({ address, messageId: card.providerMessageId });
    await expect(transport.clearInteractionCard({ address, messageId: card.providerMessageId, text: "Choose one\n\nDenied." }))
      .resolves.toEqual({ providerMessageId: card.providerMessageId, address });
    await transport.sendTyping(address);
    await transport.setReaction({ address, messageId: MESSAGE_ID, emoji: "✅" });
    await transport.setReaction({ address, messageId: MESSAGE_ID, emoji: null });
    await transport.close();

    expect(requests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        method: "POST",
        path: `/api/v10/channels/${DM_ID}/messages`,
        body: expect.objectContaining({
          content: "reply",
          message_reference: { message_id: MESSAGE_ID, fail_if_not_exists: false }
        })
      }),
      expect.objectContaining({
        method: "POST",
        path: `/api/v10/channels/${DM_ID}/messages`,
        body: expect.objectContaining({ fileName: "evidence.txt" })
      }),
      expect.objectContaining({ body: expect.objectContaining({ fileName: "remaining.png", payload: expect.objectContaining({
        content: "2 images were unavailable and omitted.", allowed_mentions: { parse: [] }
      }) }) }),
      expect.objectContaining({
        method: "POST",
        path: `/api/v10/channels/${DM_ID}/messages`,
        body: expect.objectContaining({
          embeds: [{ description: "Choose one" }],
          components: [
            expect.objectContaining({ components: expect.arrayContaining([expect.objectContaining({ custom_id: "choice_1" })]) }),
            expect.objectContaining({ components: [expect.objectContaining({ custom_id: "choice_6" })] })
          ]
        })
      }),
      expect.objectContaining({ method: "PATCH", path: expect.stringContaining(`/channels/${DM_ID}/messages/`) }),
      { method: "PATCH", path: `/api/v10/channels/${DM_ID}/messages/${card.providerMessageId}`, body: { components: [] } },
      { method: "PATCH", path: `/api/v10/channels/${DM_ID}/messages/${card.providerMessageId}`,
        body: { components: [], embeds: [{ description: "Choose one\n\nDenied." }], allowed_mentions: { parse: [] } } },
      { method: "PATCH", path: `/api/v10/channels/${DM_ID}/messages/${MESSAGE_ID}`, body: { content: "Updated @everyone", allowed_mentions: { parse: [] } } },
      { method: "DELETE", path: `/api/v10/channels/${DM_ID}/messages/${MESSAGE_ID}` },
      expect.objectContaining({ method: "POST", path: `/api/v10/channels/${DM_ID}/typing` }),
      expect.objectContaining({ method: "PUT", path: expect.stringContaining(`/channels/${DM_ID}/messages/${MESSAGE_ID}/reactions/`) }),
      expect.objectContaining({ method: "DELETE", path: expect.stringContaining(`/channels/${DM_ID}/messages/${MESSAGE_ID}/reactions/`) })
    ]));
  });
});

async function gatewayServer(): Promise<WebSocketServer> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(server);
  await once(server, "listening");
  return server;
}

function serverUrl(server: WebSocketServer): string {
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("Missing server address.");
  return `ws://127.0.0.1:${address.port}`;
}

function parse(raw: RawData): { readonly op?: unknown } {
  return JSON.parse(raw.toString()) as { readonly op?: unknown };
}

function bot(): Readonly<Record<string, unknown>> {
  return { id: BOT_ID, username: "joko", global_name: "Joko", bot: true };
}

function message(id: string): Readonly<Record<string, unknown>> {
  return {
    id,
    channel_id: DM_ID,
    author: bot(),
    content: "",
    timestamp: new Date().toISOString(),
    attachments: [],
    mentions: []
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function empty(): Response {
  return new Response(undefined, { status: 204 });
}
