import { describe, expect, it, vi } from "vitest";

import { DingTalkApi, detectDingTalkImageMime } from "./api.js";
import { collectDingTalkRemoteMarkdownImages, replaceUploadedDingTalkRemoteImages } from "./outbound.js";
import { DINGTALK_TEXT_LIMIT, chunkDingTalkMarkdown, hasDingTalkMarkdown, splitDingTalkCompletedText, splitDingTalkText } from "./text.js";
import { DingTalkTransport } from "./transport.js";

const APP_KEY = "ding-app-key";
const APP_SECRET = "ding-app-secret-value";
const BASE = "http://127.0.0.1:7777";

describe("DingTalkApi", () => {
  it("reports an in-flight cancellation without dispatching a fallback send", async () => {
    const caller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, options) => {
      caller.abort();
      options?.signal?.throwIfAborted();
      throw new Error("The send signal was expected to be aborted.");
    });
    const api = createApi(fetch);
    const target = { kind: "direct" as const, id: "owner-1", sessionWebhook: `${BASE}/session`, sessionWebhookExpiresAt: Date.now() + 60_000 };
    await expect(api.sendText(target, "message", caller.signal)).rejects.toMatchObject({ code: "cancelled", options: { effect: "unknown" } });
    await expect(api.sendText(target, "message", caller.signal)).rejects.toMatchObject({ code: "cancelled", options: { effect: "none" } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("opens the official Stream subscription using direct OAuth credentials", async () => {
    const requests: Array<{ readonly path: string; readonly body: unknown }> = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = JSON.parse(String(init?.body)) as unknown;
      requests.push({ path: url.pathname, body });
      if (url.pathname === "/v1.0/oauth2/accessToken") {
        return json({ accessToken: "modern-token", expireIn: 7_200 });
      }
      if (url.pathname === "/v1.0/gateway/connections/open") {
        return json({ endpoint: "ws://127.0.0.1:7788/stream", ticket: "gateway-ticket" });
      }
      return json({ code: "NotFound" }, 404);
    }) as unknown as typeof globalThis.fetch;
    const api = createApi(fetch);

    await api.validateCredentials();
    await expect(api.openGateway()).resolves.toEqual({
      endpoint: "ws://127.0.0.1:7788/stream",
      ticket: "gateway-ticket"
    });
    expect(requests).toEqual([
      { path: "/v1.0/oauth2/accessToken", body: { appKey: APP_KEY, appSecret: APP_SECRET } },
      {
        path: "/v1.0/gateway/connections/open",
        body: {
          clientId: APP_KEY,
          clientSecret: APP_SECRET,
          ua: "Joko",
          subscriptions: [
            { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
            { type: "CALLBACK", topic: "/v1.0/card/instances/callback" }
          ]
        }
      }
    ]);
  });

  it("uses a live session webhook and falls back to proactive delivery only on a known no-effect failure", async () => {
    const requests: Array<{ readonly path: string; readonly body: unknown; readonly authorization: string | null }> = [];
    let webhookAttempts = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : null;
      requests.push({
        path: url.pathname,
        body,
        authorization: new Headers(init?.headers).get("x-acs-dingtalk-access-token")
      });
      if (url.pathname === "/session") {
        webhookAttempts += 1;
        return webhookAttempts === 1
          ? json({ processQueryKey: "session-message" })
          : json({ code: "Expired" }, 404);
      }
      if (url.pathname === "/v1.0/oauth2/accessToken") return json({ accessToken: "modern-token", expireIn: 7_200 });
      if (url.pathname === "/v1.0/robot/oToMessages/batchSend") return json({ processQueryKey: "proactive-message" });
      return json({ code: "NotFound" }, 404);
    }) as unknown as typeof globalThis.fetch;
    const api = createApi(fetch);
    const target = {
      kind: "direct" as const,
      id: "owner-1",
      sessionWebhook: `${BASE}/session`,
      sessionWebhookExpiresAt: Date.now() + 60_000
    };

    await expect(api.sendText(target, "first")).resolves.toBe("session-message");
    await expect(api.sendText(target, "second")).resolves.toBe("proactive-message");
    expect(requests).toContainEqual({
      path: "/v1.0/robot/oToMessages/batchSend",
      authorization: "modern-token",
      body: {
        robotCode: APP_KEY,
        userIds: ["owner-1"],
        msgKey: "sampleText",
        msgParam: JSON.stringify({ content: "second" })
      }
    });
  });

  it("uploads image and file effects and keeps media downloads on trusted bounded origins", async () => {
    const sent: unknown[] = [];
    let untrusted = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/gettoken") return json({ errcode: 0, access_token: "legacy-token", expires_in: 7_200 });
      if (url.pathname === "/media/upload") {
        expect(url.searchParams.get("access_token")).toBe("legacy-token");
        expect(init?.body).toBeInstanceOf(FormData);
        return json({ errcode: 0, media_id: "@media-1" });
      }
      if (url.pathname === "/v1.0/oauth2/accessToken") return json({ accessToken: "modern-token", expireIn: 7_200 });
      if (url.pathname === "/v1.0/robot/groupMessages/send") {
        sent.push(JSON.parse(String(init?.body)) as unknown);
        return json({ processQueryKey: `sent-${sent.length}` });
      }
      if (url.pathname === "/v1.0/robot/messageFiles/download") {
        return json({ downloadUrl: untrusted ? "https://example.com/private" : `${BASE}/media/content` });
      }
      if (url.pathname === "/media/content") {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/png", "content-length": "3" }
        });
      }
      return json({ code: "NotFound" }, 404);
    }) as unknown as typeof globalThis.fetch;
    const api = createApi(fetch);
    const target = { kind: "group" as const, id: "group-1", sessionWebhook: null, sessionWebhookExpiresAt: null };

    await expect(api.sendAttachment(target, {
      kind: "image",
      bytes: new Uint8Array([1]),
      fileName: "image.png",
      mimeType: "image/png"
    })).resolves.toBe("sent-1");
    await expect(api.sendAttachment(target, {
      kind: "file",
      bytes: new Uint8Array([2]),
      fileName: "report.pdf",
      mimeType: "application/pdf"
    })).resolves.toBe("sent-2");
    expect(sent).toEqual([
      expect.objectContaining({
        openConversationId: "group-1",
        msgKey: "sampleImageMsg",
        msgParam: JSON.stringify({ photoURL: "@media-1" })
      }),
      expect.objectContaining({
        openConversationId: "group-1",
        msgKey: "sampleFile",
        msgParam: JSON.stringify({ mediaId: "@media-1", fileName: "report.pdf", fileType: "pdf", fileSize: 1 })
      })
    ]);
    await expect(api.downloadAttachment("download-code", 3)).resolves.toEqual({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/png"
    });
    untrusted = true;
    await expect(api.downloadAttachment("download-code", 3)).rejects.toMatchObject({
      code: "provider_rejected",
      options: { retryable: false, effect: "none" }
    });
  });

  it("does not expose rejected credentials in errors", async () => {
    const api = createApi((async () => json({ message: APP_SECRET }, 401)) as typeof globalThis.fetch);
    const failure = await api.validateCredentials().catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "invalid_credential", options: { retryable: false, effect: "none" } });
    expect(String(failure)).not.toContain(APP_SECRET);
  });

  it("sends a completed fenced answer as bounded sampleMarkdown parts without splitting Unicode or CRLF", async () => {
    const sent: Array<{ msgKey: string; msgParam: string }> = [];
    const api = createApi(vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1.0/oauth2/accessToken") return json({ accessToken: "token", expireIn: 7_200 });
      expect(path).toBe("/v1.0/robot/oToMessages/batchSend");
      sent.push(JSON.parse(String(init?.body)) as { msgKey: string; msgParam: string });
      return json({ processQueryKey: "sent" });
    }));
    const heading = "# Result\n", open = "```js\n", close = "\n```";
    const capacity = DINGTALK_TEXT_LIMIT - open.length - close.length;
    const first = "x".repeat(capacity - heading.length - 1);
    const second = "🚀" + "y".repeat(capacity - 3);
    const last = "\r\n  tail  ";
    const answer = heading + open + first + second + last + close;
    const target = { kind: "direct" as const, id: "owner-1", sessionWebhook: null, sessionWebhookExpiresAt: null };
    for (const part of splitDingTalkCompletedText(answer)) await api.sendText(target, part);

    expect(sent.map((body) => body.msgKey)).toEqual(["sampleMarkdown", "sampleMarkdown", "sampleMarkdown"]);
    const chunks = sent.map((body) => (JSON.parse(body.msgParam) as { text: string }).text);
    expect(chunks[0]).toBe(heading + open + first + close);
    expect(chunks[1]).toBe(open + second + "\r\n```");
    expect(chunks[2]).toBe("```js\r\n  tail  " + close);
    expect(chunks.every((chunk) => chunk.length <= DINGTALK_TEXT_LIMIT)).toBe(true);
    // Neither UTF-16 surrogate pairs nor CRLF sequences may be cut in half.
    expect(chunks.some((chunk) => /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]|\r$/u.test(chunk))).toBe(false);
    expect(splitDingTalkText(answer)).not.toEqual(chunks);
  });

  it("closes and reopens multiple sequential fences, pure fenced blocks, and long Markdown tables across chunks", () => {
    const line = "const value = '0123456789abcdef0123456789abcdef';";
    const blockA = Array.from({ length: 85 }, (_, i) => `${line} // a${i}`).join("\n");
    const blockB = Array.from({ length: 85 }, (_, i) => `${line} // b${i}`).join("\n");
    const multiFence = `# Multi-fence Report\n\n\`\`\`ts\n${blockA}\n\`\`\`\n\nMiddle summary.\n\n~~~python\n${blockB}\n~~~`;
    const parts = splitDingTalkCompletedText(multiFence);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    expect(parts.every((part) => part.length <= DINGTALK_TEXT_LIMIT)).toBe(true);
    expect(parts.every((part) => hasDingTalkMarkdown(part))).toBe(true);
    // Every chunk must have balanced backtick and tilde fences.
    for (const part of parts) {
      const backticks = part.match(/^```/gmu)?.length ?? 0;
      const tildes = part.match(/^~~~/gmu)?.length ?? 0;
      expect(backticks % 2).toBe(0);
      expect(tildes % 2).toBe(0);
    }
    expect(parts.some((part) => part.includes("```ts\n"))).toBe(true);
    expect(parts.some((part) => part.includes("~~~python\n"))).toBe(true);

    // Pure fenced block without an outer heading also splits as balanced fenced Markdown.
    const pureFence = "```js\n" + "x".repeat(7_200) + "\n```";
    const pureParts = chunkDingTalkMarkdown(pureFence);
    expect(pureParts).not.toBeNull();
    expect(pureParts!.length).toBe(3);
    expect(pureParts!.every((part) => part.startsWith("```js\n") && part.endsWith("\n```") && part.length <= DINGTALK_TEXT_LIMIT)).toBe(true);

    // Multi-chunk Markdown table repeats header + separator on continuation chunks.
    const tableHeader = "| Service | Status | Notes |\n| --- | --- | --- |";
    const rows = Array.from({ length: 120 }, (_, i) => `| svc-${i} | healthy | ${"detail ".repeat(6)}|`).join("\n");
    const tableMd = `# Inventory\n\n${tableHeader}\n${rows}`;
    const tableParts = chunkDingTalkMarkdown(tableMd);
    expect(tableParts).not.toBeNull();
    expect(tableParts!.length).toBeGreaterThanOrEqual(2);
    expect(tableParts!.every((part) => part.length <= DINGTALK_TEXT_LIMIT && part.includes(tableHeader))).toBe(true);
  });

  it("keeps ordinary, unclosed, mismatched, extreme and raw image-bearing answers on the plain text splitter", () => {
    const body = "x".repeat(7_200);
    for (const answer of [
      body, "# Result\n```js\nshort\n```",
      "# Result\n```js\n" + body, "# Result\n```js\n" + body + "\n~~~",
      "# Result\n```" + body + "\ncode\n```",
      "# Result\n```js\n" + body + "\n![image](https://example.test/x)\n```",
      "# Result\n<img src=\"https://example.test/x\">\n```js\n" + body + "\n```"
    ]) {
      expect(splitDingTalkCompletedText(answer)).toEqual(splitDingTalkText(answer));
    }
  });

  it("uploads inline HTTPS images and explicit attachments, replaces uploaded alt text, and handles partial failures", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(detectDingTalkImageMime(png)).toBe("image/png");
    expect(detectDingTalkImageMime(jpeg)).toBe("image/jpeg");
    expect(detectDingTalkImageMime(new TextEncoder().encode("<html>not an image</html>"))).toBeNull();

    // Only safe public https:// URLs without credentials are collected, deduplicated and capped at 4.
    const collected = collectDingTalkRemoteMarkdownImages([
      "![one](https://cdn.example.test/1.png)",
      "![dup](https://cdn.example.test/1.png)",
      "![insecure](http://cdn.example.test/2.png)",
      "![secret](https://user:pass@cdn.example.test/3.png)",
      "![](https://cdn.example.test/4.jpg)"
    ].join("\n"));
    expect(collected).toEqual([
      { alt: "one", url: "https://cdn.example.test/1.png" },
      { alt: "", url: "https://cdn.example.test/4.jpg" }
    ]);
    expect(replaceUploadedDingTalkRemoteImages(
      "![one](https://cdn.example.test/1.png) ![](https://cdn.example.test/4.jpg) ![kept](https://cdn.example.test/5.png)",
      new Set(["https://cdn.example.test/1.png", "https://cdn.example.test/4.jpg"])
    )).toBe("one Image ![kept](https://cdn.example.test/5.png)");

    const sent: Array<{ readonly msgKey: string; readonly msgParam: Record<string, unknown> }> = [];
    let uploadCounter = 0;
    let failSecondImageSend = false;
    const cards: unknown[] = [];
    const apiFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/gettoken") return json({ errcode: 0, access_token: "legacy-token", expires_in: 7_200 });
      if (url.pathname === "/media/upload") {
        uploadCounter += 1;
        return json({ errcode: 0, media_id: `@img-${uploadCounter}` });
      }
      if (url.pathname === "/v1.0/oauth2/accessToken") return json({ accessToken: "modern-token", expireIn: 7_200 });
      if (url.pathname.startsWith("/v1.0/card/")) {
        cards.push(JSON.parse(String(init?.body)) as unknown);
        return json({ success: true });
      }
      if (url.pathname === "/v1.0/robot/oToMessages/batchSend") {
        const parsed = JSON.parse(String(init?.body)) as { msgKey: string; msgParam: string };
        const param = JSON.parse(parsed.msgParam) as Record<string, unknown>;
        if (failSecondImageSend && parsed.msgKey === "sampleImageMsg" && param["photoURL"] === "@img-3") {
          return json({ code: "SendFailed" }, 500);
        }
        sent.push({ msgKey: parsed.msgKey, msgParam: param });
        return json({ processQueryKey: `msg-${sent.length}` });
      }
      return json({ code: "NotFound" }, 404);
    });

    const remoteFetcher = vi.fn(async (url: string) => {
      if (url === "https://cdn.example.test/chart.png") return { bytes: png, mimeType: "image/png" };
      if (url === "https://cdn.example.test/photo.jpg") return { bytes: jpeg, mimeType: "image/jpeg" };
      if (url === "https://cdn.example.test/not-image.png") return { bytes: new TextEncoder().encode("<html>bad</html>"), mimeType: "image/png" };
      throw new Error("remote fetch failed");
    });

    const api = new DingTalkApi({
      appKey: APP_KEY,
      appSecret: APP_SECRET,
      apiBaseUrl: BASE,
      oapiBaseUrl: BASE,
      fetch: apiFetch,
      fetchRemoteImage: remoteFetcher
    });
    const target = { kind: "direct" as const, id: "owner-1", sessionWebhook: null, sessionWebhookExpiresAt: null };

    // Case 1: Explicit attachment + 2 inline HTTPS images; 2nd remote image send fails -> fallback URL text sent.
    failSecondImageSend = true;
    const receipt = await api.deliverCompletedReply(target, {
      text: "# Chart Summary\n\n![Sales Chart](https://cdn.example.test/chart.png)\n![](https://cdn.example.test/photo.jpg)",
      attachments: [{ kind: "image", bytes: png, fileName: "local.png", mimeType: "image/png" }]
    });
    expect(receipt).toMatchObject({
      providerMessageId: "msg-1",
      markdownDelivered: true,
      uploadedRemoteUrls: ["https://cdn.example.test/chart.png", "https://cdn.example.test/photo.jpg"],
      failedRemoteUploadUrls: [],
      failedRemoteSendUrls: ["https://cdn.example.test/photo.jpg"],
      failedAttachmentCount: 0,
      fallbackMessageId: "msg-4"
    });
    expect(sent).toEqual([
      {
        msgKey: "sampleMarkdown",
        msgParam: {
          title: "Chart Summary",
          text: "# Chart Summary\n\nSales Chart\nImage"
        }
      },
      { msgKey: "sampleImageMsg", msgParam: { photoURL: "@img-1" } },
      { msgKey: "sampleImageMsg", msgParam: { photoURL: "@img-2" } },
      { msgKey: "sampleText", msgParam: { content: "https://cdn.example.test/photo.jpg" } }
    ]);

    // Case 2: Remote image returns non-image bytes (magic-byte rejection) -> URL stays literal & body falls back to sampleText.
    sent.length = 0;
    failSecondImageSend = false;
    const rejectedReceipt = await api.deliverCompletedReply(target, {
      text: "# Broken\n\n![spoof](https://cdn.example.test/not-image.png)"
    });
    expect(rejectedReceipt).toMatchObject({
      markdownDelivered: false,
      uploadedRemoteUrls: [],
      failedRemoteUploadUrls: ["https://cdn.example.test/not-image.png"],
      imageMessageIds: [],
      fallbackMessageId: null
    });
    expect(sent).toEqual([
      {
        msgKey: "sampleText",
        msgParam: { content: "# Broken\n\n![spoof](https://cdn.example.test/not-image.png)" }
      }
    ]);

    // Case 3: Built-in guarded fetcher rejects private/loopback remote image URLs without invoking fetch.
    const guardedFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1.0/oauth2/accessToken") return json({ accessToken: "modern-token", expireIn: 7_200 });
      if (url.pathname === "/v1.0/robot/oToMessages/batchSend") {
        sent.push(JSON.parse(String(init?.body)) as { msgKey: string; msgParam: Record<string, unknown> });
        return json({ processQueryKey: "guarded-1" });
      }
      throw new Error(`Unexpected remote fetch to ${url.toString()}`);
    });
    const guardedApi = createApi(guardedFetch);
    const ssrfReceipt = await guardedApi.deliverCompletedReply(target, {
      text: "# Check\n\n![meta](https://169.254.169.254/latest.png)\n![loop](https://127.0.0.1/local.png)"
    });
    expect(ssrfReceipt.failedRemoteUploadUrls).toEqual([
      "https://169.254.169.254/latest.png",
      "https://127.0.0.1/local.png"
    ]);
    expect(ssrfReceipt.markdownDelivered).toBe(false);

    // Case 4: Partial chunk delivery marks subsequent 4xx failure as effect: "unknown" to prevent silent duplicate replay.
    let batchCount = 0;
    const partialApi = createApi(vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1.0/oauth2/accessToken") return json({ accessToken: "modern-token", expireIn: 7_200 });
      batchCount += 1;
      return batchCount === 1 ? json({ processQueryKey: "chunk-1" }) : json({ code: "BadRequest" }, 400);
    }));
    const longMd = "# Partial\n\n```js\n" + "a".repeat(4_000) + "\n```";
    await expect(partialApi.deliverCompletedReply(target, { text: longMd })).rejects.toMatchObject({
      code: "provider_rejected",
      options: { effect: "unknown" }
    });
    expect(batchCount).toBe(2);

    // Case 5: DingTalkTransport.sendRichReply delegates through deliverCompletedReply cleanly.
    const transport = new DingTalkTransport({
      connectionId: "conn-1",
      generation: 1,
      ownerUserId: "owner-1",
      groupActivation: {},
      appKey: APP_KEY,
      appSecret: APP_SECRET,
      apiBaseUrl: BASE,
      oapiBaseUrl: BASE,
      fetch: apiFetch,
      fetchRemoteImage: remoteFetcher
    });
    sent.length = 0;
    const rich = await transport.sendRichReply({
      address: {
        channel: "dingtalk",
        connectionId: "conn-1",
        providerConversationId: "owner-1",
        providerThreadId: null,
        conversationKind: "direct"
      },
      text: "# Transport\n\n![Chart](https://cdn.example.test/chart.png)",
      attachments: []
    });
    expect(rich.completedReceipt.markdownDelivered).toBe(true);
    expect(rich.completedReceipt.uploadedRemoteUrls).toEqual(["https://cdn.example.test/chart.png"]);
    expect(rich.completedReceipt.imageMessageIds).toHaveLength(1);
    expect(cards).toEqual([]);

    sent.length = 0;
    const updated = await transport.sendRichReply({ address: transport.ownerAddress(), streamMessageId: "joko_ai_original",
      text: "# Transport\n\n![Chart](https://cdn.example.test/chart.png)", attachments: [] });
    expect(updated.providerMessageId).toBe("joko_ai_original");
    expect(cards).toMatchObject([
      { outTrackId: "joko_ai_original", isFinalize: true, content: "# Transport\n\nChart" },
      { outTrackId: "joko_ai_original", cardData: { cardParamMap: { flowStatus: "3" } } }
    ]);
    expect(sent.map(row => row.msgKey)).toEqual(["sampleImageMsg"]);
    await transport.close();
  });

  it.each(["", "# Heading\n"])("bounds the first DingTalk card after line normalization and delivers the remaining lines once (%s)", async heading => {
    const cards: string[] = [], tails: string[] = [];
    const api = createApi(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1.0/oauth2/accessToken") return json({ accessToken: "token", expireIn: 7_200 });
      if (path.startsWith("/v1.0/card/")) {
        const { content } = JSON.parse(String(init?.body)) as { content?: string };
        if (content) cards.push(content);
        return json({ success: true });
      }
      const { msgParam } = JSON.parse(String(init?.body)) as { msgParam: string };
      const { content, text } = JSON.parse(msgParam) as { content?: string; text: string };
      tails.push(content ?? text);
      return json({ processQueryKey: "tail-" + tails.length });
    });
    const target = { kind: "direct" as const, id: "owner", sessionWebhook: null, sessionWebhookExpiresAt: null };
    const text = heading + "a\nb\n".repeat(866) + "终";
    expect(text.length).toBeLessThan(DINGTALK_TEXT_LIMIT);
    await expect(api.deliverCompletedReply(target, { text, streamMessageId: "joko_ai_original" }))
      .resolves.toMatchObject({ textMessageIds: ["joko_ai_original", "tail-1"] });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.length).toBeLessThanOrEqual(5_000);
    expect(cards[0]).toContain("a\n\nb");
    expect([cards[0]!.replaceAll("\n\n", "\n"), ...tails].join("\n")).toBe(text);
    api.close();
  });

  it("reports managed DingTalk image omissions once after the original reply and never replays it on notice failure", async () => {
    let uploaded = 0, rejectNotice = false;
    const writes: string[] = [];
    const transport = new DingTalkTransport({
      connectionId: "conn", generation: 1, ownerUserId: "owner", groupActivation: {},
      appKey: APP_KEY, appSecret: APP_SECRET, apiBaseUrl: BASE, oapiBaseUrl: BASE,
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/gettoken") return json({ errcode: 0, access_token: "legacy-token", expires_in: 7_200 });
        if (path === "/media/upload") return json({ errcode: 0, media_id: "@img-" + ++uploaded });
        if (path === "/v1.0/oauth2/accessToken") return json({ accessToken: "token", expireIn: 7_200 });
        if (path !== "/v1.0/robot/oToMessages/batchSend") throw new Error("Unexpected route");
        const { msgParam } = JSON.parse(String(init?.body)) as { msgParam: string };
        const { content, photoURL } = JSON.parse(msgParam) as { content?: string; photoURL: string };
        writes.push(content ?? photoURL);
        return photoURL === "@img-2" || rejectNotice && content ? json({ code: "Rejected" }, 400)
          : json({ processQueryKey: "msg-" + writes.length });
      }
    });
    const image = { kind: "image" as const, fileName: "private-name.png", mimeType: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]) };
    const address = transport.ownerAddress();
    const receipt = await transport.sendRichReply({ address, text: "Result", omittedImages: 2,
      attachments: [image, { ...image, bytes: new Uint8Array() }, image, image, image, image] });
    expect(uploaded).toBe(4);
    expect(writes).toEqual(["Result", "@img-1", "@img-2", "@img-3", "@img-4", "5 images were unavailable and omitted."]);
    expect(receipt.completedReceipt).toMatchObject({ providerMessageId: "msg-1", imageMessageIds: ["msg-2", "msg-4", "msg-5"],
      failedAttachmentCount: 5 });
    rejectNotice = true;
    await expect(transport.sendAttachments({ address, attachments: [image], omittedImages: 1 }))
      .resolves.toMatchObject({ providerMessageId: "msg-7" });
    expect(writes.slice(6)).toEqual(["@img-5", "1 image was unavailable and omitted."]);
    rejectNotice = false;
    await expect(transport.sendAttachments({ address, attachments: [], omittedImages: 2 }))
      .rejects.toMatchObject({ code: "provider_rejected", options: { retryable: false } });
    expect(writes.slice(8)).toEqual(["2 images were unavailable and omitted."]);
    await transport.close();
  });

  it.each(["/gettoken", "/v1.0/oauth2/accessToken"])("retires DingTalk image delivery during %s without sending a notice", async revokeAt => {
    let active = true;
    const calls: string[] = [];
    const api = createApi(async input => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === revokeAt) active = false;
      if (path === "/gettoken") return json({ errcode: 0, access_token: "legacy-token", expires_in: 7_200 });
      if (path === "/media/upload") return json({ errcode: 0, media_id: "@img" });
      if (path === "/v1.0/oauth2/accessToken") return json({ accessToken: "token", expireIn: 7_200 });
      throw new Error("Unexpected route");
    });
    const target = { kind: "direct" as const, id: "owner", sessionWebhook: null, sessionWebhookExpiresAt: null };
    await expect(api.deliverCompletedReply(target, { text: "", omittedImages: 1, assertCurrent: () => {
      if (!active) throw new Error("The original connection was removed.");
    }, attachments: [{ kind: "image", fileName: "result.png", mimeType: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]) }] }))
      .rejects.toThrow("The original connection was removed.");
    expect(calls.at(-1)).toBe(revokeAt);
    api.close();
  });

  it("uses native markdown msgtype and sampleMarkdown for formatted Markdown replies while keeping raw image syntax literal", async () => {
    const requests: Array<{ readonly path: string; readonly body: unknown }> = [];
    let webhookAttempts = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : null;
      requests.push({ path: url.pathname, body });
      if (url.pathname === "/session") {
        webhookAttempts += 1;
        return webhookAttempts === 1
          ? json({ processQueryKey: "session-md" })
          : json({ code: "Expired" }, 404);
      }
      if (url.pathname === "/v1.0/oauth2/accessToken") return json({ accessToken: "modern-token", expireIn: 7_200 });
      if (url.pathname === "/v1.0/robot/oToMessages/batchSend") return json({ processQueryKey: "proactive-md" });
      return json({ code: "NotFound" }, 404);
    }) as unknown as typeof globalThis.fetch;
    const api = createApi(fetch);
    const target = {
      kind: "direct" as const,
      id: "owner-1",
      sessionWebhook: `${BASE}/session`,
      sessionWebhookExpiresAt: Date.now() + 60_000
    };

    const md = "# Build Report\n\n- **Status**: passing";
    await expect(api.sendText(target, md)).resolves.toBe("session-md");
    expect(requests[0]).toEqual({
      path: "/session",
      body: { msgtype: "markdown", markdown: { title: "Build Report", text: md } }
    });

    await expect(api.sendText(target, md)).resolves.toBe("proactive-md");
    expect(requests).toContainEqual({
      path: "/v1.0/robot/oToMessages/batchSend",
      body: {
        robotCode: APP_KEY,
        userIds: ["owner-1"],
        msgKey: "sampleMarkdown",
        msgParam: JSON.stringify({ title: "Build Report", text: md })
      }
    });

    const rawImageMd = "**Diagram**\n\n![chart](https://example.com/chart.png)";
    await expect(api.sendText({ ...target, sessionWebhook: null, sessionWebhookExpiresAt: null }, rawImageMd)).resolves.toBe("proactive-md");
    expect(requests.at(-1)).toEqual({
      path: "/v1.0/robot/oToMessages/batchSend",
      body: {
        robotCode: APP_KEY,
        userIds: ["owner-1"],
        msgKey: "sampleText",
        msgParam: JSON.stringify({ content: rawImageMd })
      }
    });
  });
});

function createApi(fetch: typeof globalThis.fetch): DingTalkApi {
  return new DingTalkApi({
    appKey: APP_KEY,
    appSecret: APP_SECRET,
    apiBaseUrl: BASE,
    oapiBaseUrl: BASE,
    fetch
  });
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}
