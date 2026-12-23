import { once } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import { DingTalkTransport } from "./transport.js";

const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);
const APP_KEY = "ding-app-key";
const BASE = "http://127.0.0.1:7777";
const servers: WebSocketServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("DingTalkTransport", () => {
  it.each(["normal", "lost-stream", "refused", "lost-final"] as const)("finishes a DingTalk AI card with %s receipts", async mode => {
    const calls: Array<{ path: string; method: string | undefined; body: Record<string, unknown> }> = [];
    let final = false;
    const transport = new DingTalkTransport({
      appKey: APP_KEY, appSecret: "secret", connectionId: "conn", generation: 1, ownerUserId: "owner",
      groupActivation: {}, apiBaseUrl: BASE, oapiBaseUrl: BASE,
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1.0/oauth2/accessToken") return json({ accessToken: "token", expireIn: 7_200 });
        calls.push({ path, method: init?.method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (path.includes("/robot/")) return json({ processQueryKey: "fallback" });
        if (final && mode === "refused") return json({ success: false });
        if (final && (mode === "lost-final" || mode === "lost-stream" && path.endsWith("/streaming"))) throw new Error("offline");
        return json({ success: true });
      }
    });
    const address = transport.ownerAddress();
    const { providerMessageId: messageId } = await transport.applyReplyCard({
      phase: "start", messageId: "lease", text: "Thinking", address
    });
    expect(messageId).toBe("joko_ai_lease");
    expect(calls[0]).toMatchObject({ method: "POST", body: { openSpaceId: "dtv1.card//IM_ROBOT.owner",
      cardData: { cardParamMap: { flowStatus: "1", msgContent: "Thinking" } } } });
    expect(calls[0]?.body).not.toHaveProperty("callbackType");
    await transport.applyReplyCard({ phase: "edit", messageId, text: "Line 1\nLine 2\n```\na\nb\n```", address });
    expect(calls[1]).toMatchObject({ method: "PUT", body: { cardData: { cardParamMap: { flowStatus: "2" } } } });
    expect(calls[2]).toMatchObject({ method: "PUT", path: "/v1.0/card/streaming", body: {
      key: "msgContent", content: "Line 1\n\nLine 2\n```\na\nb\n```", isFull: true, isFinalize: false
    } });
    final = true;
    const result = transport.sendTextPart({ address, streamMessageId: messageId, text: "Done" });
    if (mode === "lost-final") await expect(result).rejects.toMatchObject({ options: { effect: "unknown" } });
    else await expect(result).resolves.toMatchObject({ providerMessageId: mode === "refused" ? "fallback" : messageId });
    expect(calls[3]?.body).toMatchObject({ isFinalize: true, content: "Done" });
    expect(calls[4]?.body).toMatchObject({ cardData: { cardParamMap: { flowStatus: "3", msgContent: "Done" } } });
    expect(calls.slice(0, 5).every(row => row.body["outTrackId"] === messageId)).toBe(true);
    expect(calls.filter(row => row.path.includes("/robot/"))).toHaveLength(mode === "refused" ? 1 : 0);
    await transport.close();
  });

  it("binds question callbacks to a prior receipt across Stream reconnects and retires only that card", async () => {
    const server = await streamServer();
    const writes: unknown[] = [];
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1.0/oauth2/accessToken") return json({ accessToken: "token", expireIn: 7_200 });
      if (url.pathname === "/v1.0/gateway/connections/open") return json({ endpoint: serverUrl(server), ticket: "ticket" });
      writes.push({ path: url.pathname, method: init?.method, body: JSON.parse(String(init?.body)) as unknown });
      return json({ success: true, result: { deliverResults: [{ success: true }] } });
    };
    const address = { channel: "dingtalk", conversationKind: "group", connectionId: "conn",
      providerConversationId: "group", providerThreadId: null } as const;
    const options = {
      appKey: APP_KEY, appSecret: "secret", connectionId: "conn", generation: 1, ownerUserId: "owner",
      groupActivation: { group: "mention" } as const, now: () => NOW, apiBaseUrl: BASE, oapiBaseUrl: BASE, fetch,
      lookupQuestion: (id: string, messageId: string, user: string) =>
        id === "open1" && messageId === "joko_q_open1" && user === "owner" ? { address, actions: ["opaque"] } : undefined
    };
    const first = new DingTalkTransport(options);
    const sent = await first.sendInteractionCard({ address, deliveryId: "open1", text: "Which?",
      buttons: [{ label: "One", actionValue: "opaque" }] });
    await first.close();
    expect(sent.providerMessageId).toBe("joko_q_open1");
    expect(writes[0]).toMatchObject({ method: "POST", path: "/v1.0/card/instances/createAndDeliver", body: {
      callbackType: "STREAM", openSpaceId: "dtv1.card//IM_GROUP.group", imGroupOpenSpaceModel: { supportForward: false },
      imGroupOpenDeliverModel: { robotCode: APP_KEY }, outTrackId: "joko_q_open1",
      cardData: { cardParamMap: { question_id: "q_open1", card_status: "pending", form: expect.stringContaining("One") } }
    } });
    expect(JSON.stringify(writes)).not.toContain("opaque");

    const next = new DingTalkTransport(options);
    const data = (choice: number[], userId = "owner", action = "q_open1", user_cancel = false) => ({
      userId, outTrackId: sent.providerMessageId, content: JSON.stringify({ cardPrivateData: {
        actionIds: [action], params: JSON.stringify({ user_cancel, form: { choice: { value: choice } } })
      } })
    });
    const ack = vi.fn();
    server.on("connection", socket => {
      socket.on("message", bytes => ack(JSON.parse(String(bytes))));
      socket.send(JSON.stringify({ type: "CALLBACK", headers: { messageId: "click", topic: "/v1.0/card/instances/callback" },
        data: JSON.stringify(data([0])) }));
    });
    try {
      await next.probe();
      const batch = await next.poll({ cursor: null, timeoutSeconds: 1 });
      await vi.waitFor(() => expect(ack).toHaveBeenCalledWith(expect.objectContaining({ code: 200 })));
      const rejected = [data([0], "other"), data([0, 1]), data([1]), data([0], "owner", "q_other"),
        data([0], "owner", "q_open1", true), { ...data([0]), outTrackId: "joko_q_other" }];
      const result = next.normalize([...batch.updates, ...batch.updates,
        ...rejected.map((payload, i) => ({ kind: "card" as const, callbackMessageId: String(i), payload }))]);
      expect(result.events).toEqual([expect.objectContaining({ kind: "interaction", address, actionValue: "opaque",
        messageId: "joko_q_open1", providerRequestIds: ["dingtalk:callback:click"] })]);
      expect(result.ownerClaimProviderUserId).toBeNull();
      expect(result.ignored).toHaveLength(7);
      await next.clearInteractionCard({ address, messageId: sent.providerMessageId, resolved: true });
      expect(writes[1]).toMatchObject({ method: "PUT", path: "/v1.0/card/instances", body: {
        outTrackId: sent.providerMessageId, cardData: { cardParamMap: { card_status: "submitted" } }
      } });
    } finally { await next.close(); }
  });

  it.each([() => json({}, 503), () => json({}), () => new Response("{"), () => json({ result: {
    deliverResults: [{ success: true }, { success: false }]
  } }), () => { throw new Error("disconnected"); }])("does not resend an uncertain question as text %#", async response => {
    const writes: string[] = [];
    const transport = new DingTalkTransport({
      appKey: APP_KEY, appSecret: "secret", connectionId: "conn", generation: 1, ownerUserId: "owner",
      groupActivation: {}, apiBaseUrl: BASE, oapiBaseUrl: BASE,
      fetch: async input => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1.0/oauth2/accessToken") return json({ accessToken: "token", expireIn: 7_200 });
        writes.push(path);
        return response();
      }
    });
    await expect(transport.sendInteractionCard({ address: transport.ownerAddress(), text: "Which?",
      buttons: [{ label: "One", actionValue: "opaque" }] })).rejects.toMatchObject({ options: { effect: "unknown" } });
    expect(writes).toEqual(["/v1.0/card/instances/createAndDeliver"]);
    await transport.close();
  });

  it("keeps the complete approval before the form, and rechecks the owner after token acquisition", async () => {
    const writes: Array<Record<string, unknown>> = [];
    let revoked = false;
    const transport = new DingTalkTransport({
      appKey: APP_KEY, appSecret: "secret", connectionId: "conn", generation: 1, ownerUserId: "owner",
      groupActivation: {}, apiBaseUrl: BASE, oapiBaseUrl: BASE,
      fetch: async (input, init) => {
        if (new URL(String(input)).pathname === "/v1.0/oauth2/accessToken") {
          revoked = true;
          return json({ accessToken: "token", expireIn: 7_200 });
        }
        writes.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return json({ success: true, processQueryKey: "text" });
      }
    });
    const address = transport.ownerAddress();
    const buttons = [{ label: "Allow", actionValue: "opaque" }];
    await expect(transport.sendInteractionCard({ address, text: "Allow?", buttons, assertCurrent: () => {
      if (revoked) throw new Error("owner retired");
    } })).rejects.toThrow("owner retired");
    expect(writes).toEqual([]);
    const text = "Important\n" + "detail ".repeat(310) + "high risk";
    await transport.sendInteractionCard({ address, deliveryId: "long", text, buttons });
    expect(JSON.parse(String(writes[0]?.["msgParam"]))).toEqual({ content: text });
    expect(writes[1]).toMatchObject({ openSpaceId: "dtv1.card//IM_ROBOT.owner", outTrackId: "joko_q_long",
      imRobotOpenSpaceModel: { supportForward: false } });
    await transport.clearInteractionCard({ address, messageId: "joko_q_long" });
    expect(writes[2]).toMatchObject({ cardData: { cardParamMap: { card_status: "expired" } } });
    await transport.sendInteractionCard({ address, deliveryId: "free", text: "Name?", buttons: [] });
    expect(writes[3]).toMatchObject({ outTrackId: "joko_ai_free", cardData: {
      cardParamMap: { flowStatus: "3", msgContent: "Name?" }
    } });
    await transport.close();
  });

  it("claims an owner and uses transient callback capabilities for direct text, files, and downloads", async () => {
    const stream = await streamServer();
    stream.on("connection", (socket) => {
      socket.send(JSON.stringify({
        type: "CALLBACK",
        headers: { messageId: "callback-1", topic: "/v1.0/im/bot/messages/get" },
        data: JSON.stringify({
          conversationId: "direct-owner-1",
          conversationType: "1",
          msgId: "message-1",
          msgtype: "file",
          robotCode: APP_KEY,
          senderStaffId: "owner-1",
          senderNick: "Owner",
          createAt: NOW,
          sessionWebhook: `${BASE}/session`,
          sessionWebhookExpiredTime: NOW + 60_000,
          content: {
            downloadCode: "download-code",
            fileName: "evidence.txt",
            fileType: "text/plain",
            fileSize: 3
          }
        })
      }));
    });
    const requests: Array<{ readonly path: string; readonly body: unknown }> = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : init?.body;
      requests.push({ path: url.pathname, body });
      if (url.pathname === "/v1.0/oauth2/accessToken") return json({ accessToken: "modern-token", expireIn: 7_200 });
      if (url.pathname === "/v1.0/gateway/connections/open") {
        return json({ endpoint: serverUrl(stream), ticket: "stream-ticket" });
      }
      if (url.pathname === "/session") return json({ processQueryKey: "session-reply" });
      if (url.pathname === "/v1.0/robot/messageFiles/download") return json({ downloadUrl: `${BASE}/download` });
      if (url.pathname === "/download") {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "text/plain", "content-length": "3" }
        });
      }
      if (url.pathname === "/gettoken") return json({ errcode: 0, access_token: "legacy-token", expires_in: 7_200 });
      if (url.pathname === "/media/upload") return json({ errcode: 0, media_id: "@media-1" });
      if (url.pathname === "/v1.0/robot/oToMessages/batchSend") return json({ processQueryKey: "file-reply" });
      return json({ code: "NotFound" }, 404);
    }) as unknown as typeof globalThis.fetch;
    const transport = new DingTalkTransport({
      appKey: APP_KEY,
      appSecret: "ding-app-secret",
      connectionId: "ding-connection",
      generation: 1,
      ownerUserId: null,
      groupActivation: {},
      initialCursor: null,
      now: () => NOW,
      apiBaseUrl: BASE,
      oapiBaseUrl: BASE,
      fetch
    });

    await transport.probe();
    const polled = await transport.poll({ cursor: null, timeoutSeconds: 1 });
    const normalized = transport.normalize(polled.updates);
    expect(normalized.ownerClaimProviderUserId).toBe("owner-1");
    const event = normalized.events[0];
    expect(event).toMatchObject({
      kind: "message",
      attachments: [expect.objectContaining({ kind: "file", fileName: "evidence.txt" })]
    });
    if (event?.kind !== "message") throw new Error("Expected a message event.");
    const address = transport.ownerAddress();
    expect(address.providerConversationId).toBe("owner-1");
    await expect(transport.downloadAttachment(event.attachments[0]!)).resolves.toEqual({
      bytes: new Uint8Array([1, 2, 3]),
      fileName: "evidence.txt",
      mimeType: "text/plain"
    });
    await expect(transport.sendTextPart({ address, text: "reply" })).resolves.toMatchObject({
      providerMessageId: "session-reply"
    });
    await expect(transport.sendInteractionCard({
      address,
      text: "Allow this operation?",
      buttons: [{ label: "Allow", actionValue: "claim:allow" }, { label: "Deny", actionValue: "claim:deny" }]
    })).resolves.toMatchObject({ providerMessageId: "session-reply" });
    expect(requests.filter(request => request.path.endsWith("/createAndDeliver"))).toHaveLength(1);
    await expect(transport.sendAttachments({
      address,
      attachments: [{
        kind: "file",
        bytes: new Uint8Array([4, 5]),
        fileName: "result.txt",
        mimeType: "text/plain"
      }]
    })).resolves.toMatchObject({ providerMessageId: "file-reply" });
    expect(requests).toContainEqual(expect.objectContaining({
      path: "/session",
      body: { msgtype: "text", text: { content: "reply" } }
    }));
    expect(requests).toContainEqual(expect.objectContaining({
      path: "/session",
      body: {
        msgtype: "text",
        text: { content: "Allow this operation?\n\nReply with a number or label:\n1. Allow\n2. Deny" }
      }
    }));
    expect(JSON.stringify(normalized)).not.toContain("download-code");
    expect(JSON.stringify(normalized)).not.toContain("/session");
    await transport.close();
  });
});

async function streamServer(): Promise<WebSocketServer> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(server);
  await once(server, "listening");
  return server;
}

function serverUrl(server: WebSocketServer): string {
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("Missing server address.");
  return `ws://127.0.0.1:${address.port}/stream`;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}
