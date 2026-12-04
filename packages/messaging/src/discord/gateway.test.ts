import { once } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer, type RawData } from "ws";

import { DiscordGatewayClient, decodeDiscordGatewayCursor } from "./gateway.js";
import type { DiscordInteraction } from "./model.js";

const TOKEN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcd";
const BOT_ID = "222222222222222222";
const OWNER_ID = "111111111111111111";
const CHANNEL_ID = "444444444444444444";
const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);
const servers: WebSocketServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("DiscordGatewayClient", () => {
  it("resumes through the regional Gateway named in READY", async () => {
    const server = await gatewayServer(), regional = "wss://gateway-us-east1-b.discord.gg/";
    const attempts: unknown[] = [];
    server.on("connection", socket => {
      socket.on("message", raw => {
        const packet = parse(raw);
        if (isPacket(packet, 1)) socket.send(JSON.stringify({ op: 11, d: null }));
        if (isPacket(packet, 2)) socket.send(JSON.stringify({ op: 0, t: "READY", s: 14, d: {
          session_id: "regional-session", resume_gateway_url: regional, user: { id: BOT_ID, username: "joko", bot: true }
        } }));
        if (isPacket(packet, 6)) {
          attempts.push(packet.d);
          socket.send(JSON.stringify({ op: 0, t: "RESUMED", s: 15, d: {} }));
        }
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30 } }));
    });
    const connect = vi.fn((_url: string) => new WebSocket(serverUrl(server)));
    const options = { api: { acknowledgeInteraction: async () => undefined }, gatewayUrl: "wss://gateway.discord.gg/",
      token: TOKEN, botUserId: BOT_ID, createSocket: connect, random: () => 0 };
    const initial = new DiscordGatewayClient(options);
    try {
      const { nextCursor } = await initial.poll({ timeoutSeconds: 0 });
      const saved = decodeDiscordGatewayCursor(nextCursor);
      expect(saved).toMatchObject({ sequence: 14, resumeGatewayUrl: regional });
      await initial.close({ preserveSession: true });
      const resumed = new DiscordGatewayClient({ ...options, initialCursor: nextCursor });
      try {
        const result = await resumed.poll({ timeoutSeconds: 0 });
        expect(decodeDiscordGatewayCursor(result.nextCursor)?.sequence).toBe(15);
        expect(attempts).toEqual([expect.objectContaining({ session_id: "regional-session", seq: 14 })]);
        expect(new URL(connect.mock.calls[1]![0]).hostname).toBe("gateway-us-east1-b.discord.gg");
      } finally { await resumed.close(); }
      for (const resumeGatewayUrl of ["wss://www.discord.gg/", "wss://gateway-us-east1-b.discord.gg:444/"]) {
        expect(() => decodeDiscordGatewayCursor(JSON.stringify({ ...saved, resumeGatewayUrl }))).toThrow(/approved origin/iu);
      }
    } finally { await initial.close(); }
  });

  it.each([false, true])("defers an interaction before the next poll and retains its acknowledgement (failure=%s)", async (failAck) => {
    const server = await gatewayServer();
    const messages: unknown[] = [];
    let peer: WebSocket | undefined;
    server.on("connection", (socket) => {
      peer = socket;
      socket.on("message", (raw) => {
        const value = parse(raw);
        messages.push(value);
        if (isPacket(value, 1)) socket.send(JSON.stringify({ op: 11, d: null }));
        if (isPacket(value, 2)) {
          socket.send(JSON.stringify({
            op: 0,
            s: 1,
            t: "READY",
            d: {
              session_id: "session-one",
              resume_gateway_url: serverUrl(server),
              user: { id: BOT_ID, username: "joko", bot: true }
            }
          }));
        }
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30 } }));
    });
    const acknowledgeInteraction = vi.fn(async (_interaction: DiscordInteraction) => {
      if (failAck) throw new Error("REST acknowledgement interrupted");
    });
    const client = new DiscordGatewayClient({
      api: { acknowledgeInteraction },
      gatewayUrl: serverUrl(server),
      token: TOKEN,
      botUserId: BOT_ID,
      allowLoopback: true,
      random: () => 0
    });

    await client.connect();
    peer!.send(JSON.stringify({
      op: 0,
      s: 2,
      t: "INTERACTION_CREATE",
      d: {
        id: snowflake(NOW, 2),
        application_id: BOT_ID,
        type: 3,
        token: "interaction_token_abcdefghijklmnopqrstuvwxyz",
        data: { component_type: 2, custom_id: "act_allow" },
        channel_id: CHANNEL_ID,
        user: { id: OWNER_ID, username: "owner" },
        message: {
          id: snowflake(NOW - 1, 1),
          channel_id: CHANNEL_ID,
          author: { id: BOT_ID, username: "joko", bot: true },
          content: "Choose",
          timestamp: new Date(NOW).toISOString()
        }
      }
    }));
    // The worker may still be admitting a previous batch when this HTTP call settles.
    await vi.waitFor(() => expect(acknowledgeInteraction).toHaveBeenCalledOnce());
    const polled = await client.poll({ timeoutSeconds: 1 });

    expect(acknowledgeInteraction).toHaveBeenCalledTimes(1);
    expect(polled.dispatches).toHaveLength(1);
    expect(polled.dispatches[0]?.interaction).not.toHaveProperty("token");
    expect(decodeDiscordGatewayCursor(polled.nextCursor, true)).toMatchObject({
      sequence: 2,
      sessionId: "session-one"
    });
    const ackFailure = client.interactionAckFailure(snowflake(NOW, 2));
    if (failAck) expect(ackFailure).toMatchObject({ code: "network", options: { effect: "unknown" } });
    else expect(ackFailure).toBeUndefined();
    await vi.waitFor(() => expect(messages.some((value) => isPacket(value, 1))).toBe(true));
    expect(messages.some((value) => isPacket(value, 2))).toBe(true);
    await client.close();
  });

  it.each([4007, 4009, "invalid-session"] as const)("re-identifies on the discovery URL after a saved resume is rejected with %s", async reason => {
    const resume = await gatewayServer(), discovery = await gatewayServer();
    const attempts: number[] = [];
    resume.on("connection", socket => {
      socket.on("message", raw => {
        const packet = parse(raw);
        if (isPacket(packet, 6)) {
          attempts.push(6);
          if (reason === "invalid-session") socket.send(JSON.stringify({ op: 9, d: false }));
          else socket.close(reason);
        } else if (isPacket(packet, 2)) socket.close(4004, "wrong socket for new session");
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
    });
    discovery.on("connection", socket => {
      socket.on("message", raw => {
        if (!isPacket(parse(raw), 2)) return;
        attempts.push(2);
        sendReady(socket, discovery, "fresh-session", 1);
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
    });
    const client = new DiscordGatewayClient({
      api: { acknowledgeInteraction: async () => undefined }, token: TOKEN, botUserId: BOT_ID, allowLoopback: true,
      gatewayUrl: serverUrl(discovery), random: () => 0.9, invalidSessionDelayMs: 0,
      initialCursor: JSON.stringify({ format: 1, sequence: 57, sessionId: "expired-session", resumeGatewayUrl: serverUrl(resume) })
    });
    try {
      await client.connect();
      expect(attempts).toEqual([6, 2]);
      expect(decodeDiscordGatewayCursor((await client.poll({ timeoutSeconds: 0 })).nextCursor, true))
        .toMatchObject({ sessionId: "fresh-session", sequence: 1 });
    } finally { await client.close(); }
  });

  it("returns buffered messages with their own session cursors after the next READY resets the sequence", async () => {
    const server = await gatewayServer();
    let connections = 0;
    server.on("connection", socket => {
      const first = ++connections === 1;
      socket.on("message", raw => {
        if (!isPacket(parse(raw), 2)) return;
        sendReady(socket, server, first ? "old-session" : "new-session", first ? 40 : 1);
        socket.send(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: first ? 41 : 2, d: {
          id: snowflake(NOW, first ? 1 : 2), channel_id: CHANNEL_ID, content: first ? "before" : "after",
          timestamp: new Date(NOW).toISOString(), author: { id: OWNER_ID, username: "owner" }
        } }));
        if (first) socket.close(4009, "session timed out");
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
    });
    let notifyClosed!: () => void;
    const closed = new Promise<void>(resolve => { notifyClosed = resolve; });
    const client = new DiscordGatewayClient({
      api: { acknowledgeInteraction: async () => undefined }, token: TOKEN, botUserId: BOT_ID, allowLoopback: true,
      gatewayUrl: serverUrl(server), random: () => 0.9, createSocket: url => {
        const socket = new WebSocket(url);
        socket.once("close", notifyClosed);
        return socket;
      }
    });
    try {
      await client.connect();
      await closed;
      const first = await client.poll({ timeoutSeconds: 1 });
      expect(first.dispatches.map(entry => entry.message?.content)).toEqual(["before"]);
      expect(decodeDiscordGatewayCursor(first.nextCursor, true)).toMatchObject({ sessionId: "old-session", sequence: 41 });
      await expect(client.poll({ timeoutSeconds: 1 })).rejects.toMatchObject({ code: "network", options: { retryable: true } });
      expect(connections).toBe(1);
      await client.connect();
      const second = await client.poll({ timeoutSeconds: 1 });
      expect(second.dispatches.map(entry => entry.message?.content)).toEqual(["after"]);
      expect(decodeDiscordGatewayCursor(second.nextCursor, true)).toMatchObject({ sessionId: "new-session", sequence: 2 });
      expect((await client.poll({ timeoutSeconds: 0 })).dispatches).toEqual([]);
    } finally { await client.close(); }
  });

  it("commits the accepted prefix of a large replay before resuming the rest", async () => {
    const server = await gatewayServer();
    const resumes: number[] = [];
    server.on("connection", socket => {
      socket.on("message", raw => {
        const packet = parse(raw) as { op: number; d: { seq: number } };
        if (packet.op !== 6) return;
        const start = packet.d.seq;
        resumes.push(start);
        for (let sequence = start + 1; sequence <= 259; sequence += 1) {
          socket.send(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: sequence, d: {
            id: snowflake(NOW + sequence, 0), channel_id: CHANNEL_ID, content: String(sequence),
            timestamp: new Date(NOW).toISOString(), author: { id: OWNER_ID, username: "owner" }
          } }));
        }
        socket.send(JSON.stringify({ op: 0, t: "RESUMED", s: 260, d: {} }));
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
    });
    const options = {
      api: { acknowledgeInteraction: async () => undefined }, token: TOKEN, botUserId: BOT_ID,
      allowLoopback: true, gatewayUrl: serverUrl(server), random: () => 0.9
    };
    const client = new DiscordGatewayClient({ ...options, initialCursor: JSON.stringify({
      format: 1, sequence: 1, sessionId: "replay", resumeGatewayUrl: serverUrl(server)
    }) });
    let cursor: string;
    try {
      await client.connect();
      const accepted = await client.poll({ timeoutSeconds: 0 });
      expect(accepted.dispatches).toHaveLength(256);
      expect(accepted.dispatches.at(-1)?.sequence).toBe(257);
      expect(decodeDiscordGatewayCursor(accepted.nextCursor, true)?.sequence).toBe(257);
      await expect(client.poll({ timeoutSeconds: 0 })).rejects.toMatchObject({ code: "network", options: { retryable: true } });
      cursor = accepted.nextCursor;
    } finally { await client.close({ preserveSession: true }); }

    const retry = new DiscordGatewayClient({ ...options, initialCursor: cursor });
    try {
      await retry.connect();
      const remaining = await retry.poll({ timeoutSeconds: 0 });
      expect(remaining.dispatches.map(entry => entry.sequence)).toEqual([258, 259]);
      expect(decodeDiscordGatewayCursor(remaining.nextCursor, true)?.sequence).toBe(260);
      expect(resumes).toEqual([1, 257]);
    } finally { await retry.close(); }
  });

  it("resumes from a durable cursor and maps authentication close codes", async () => {
    const server = await gatewayServer();
    const cursor = JSON.stringify({
      format: 1,
      sequence: 41,
      sessionId: "session-existing",
      resumeGatewayUrl: serverUrl(server)
    });
    let resume: unknown;
    server.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const value = parse(raw);
        if (isPacket(value, 1)) socket.send(JSON.stringify({ op: 11, d: null }));
        if (isPacket(value, 6)) {
          resume = value;
          socket.send(JSON.stringify({ op: 0, s: 42, t: "RESUMED", d: {} }));
        }
      });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30 } }));
    });
    const client = new DiscordGatewayClient({
      api: { acknowledgeInteraction: async () => undefined },
      gatewayUrl: serverUrl(server),
      token: TOKEN,
      botUserId: BOT_ID,
      initialCursor: cursor,
      allowLoopback: true,
      random: () => 0
    });
    await client.connect();
    expect(resume).toMatchObject({ op: 6, d: { session_id: "session-existing", seq: 41, token: TOKEN } });
    expect(decodeDiscordGatewayCursor((await client.poll({ timeoutSeconds: 0 })).nextCursor, true)?.sequence).toBe(42);
    await client.close();

    const rejectedServer = await gatewayServer();
    rejectedServer.on("connection", (socket) => {
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30 } }));
      socket.once("message", () => socket.close(4004, "bad token"));
    });
    const rejected = new DiscordGatewayClient({
      api: { acknowledgeInteraction: async () => undefined },
      gatewayUrl: serverUrl(rejectedServer),
      token: TOKEN,
      botUserId: BOT_ID,
      allowLoopback: true,
      random: () => 0
    });
    await expect(rejected.connect()).rejects.toMatchObject({
      code: "invalid_credential",
      options: { retryable: false }
    });
    await rejected.close();
  });
});

async function gatewayServer(): Promise<WebSocketServer> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(server);
  await once(server, "listening");
  return server;
}

function sendReady(socket: WebSocket, server: WebSocketServer, sessionId: string, sequence: number): void {
  socket.send(JSON.stringify({ op: 0, t: "READY", s: sequence, d: {
    session_id: sessionId, resume_gateway_url: serverUrl(server), user: { id: BOT_ID, username: "joko", bot: true }
  } }));
}

function serverUrl(server: WebSocketServer): string {
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("Missing server address.");
  return `ws://127.0.0.1:${address.port}`;
}

function parse(raw: RawData): unknown {
  return JSON.parse(raw.toString()) as unknown;
}

function isPacket(value: unknown, op: number): value is { readonly op: number; readonly d?: unknown } {
  return typeof value === "object" && value !== null && "op" in value && (value as { readonly op?: unknown }).op === op;
}

function snowflake(timestamp: number, increment: number): string {
  return (((BigInt(timestamp) - 1_420_070_400_000n) << 22n) + BigInt(increment)).toString();
}
