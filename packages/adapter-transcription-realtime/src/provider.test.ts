import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { AsrEvent } from "@joko/voice-input";
import {
  RealtimeTranscriptionProvider,
  buildSessionUpdateMessage,
  probeRealtimeTranscriptionRoute,
  resamplePcm16,
  validateRealtimeTranscriptionRoute
} from "./provider.js";

const servers: WebSocketServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    for (const client of server.clients) client.terminate();
    server.close(() => resolve());
  })));
});

describe("RealtimeTranscriptionProvider", () => {
  it.each(["hello world", ""])("publishes the final transcript %j after streaming a partial", async (transcript) => {
    const server = await testServer();
    const inbound: Array<Record<string, unknown>> = [];
    let authorization = "";
    server.on("connection", (socket, request) => {
      authorization = request.headers.authorization ?? "";
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as Record<string, unknown>;
        inbound.push(message);
        if (message["type"] === "session.update") socket.send(JSON.stringify({ type: "session.updated" }));
        if (message["type"] === "input_audio_buffer.append") {
          socket.send(JSON.stringify({
            type: "conversation.item.input_audio_transcription.delta",
            item_id: "item-1",
            delta: "hello"
          }));
        }
        if (message["type"] === "input_audio_buffer.commit") {
          socket.send(JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: "item-1",
            transcript
          }));
        }
      });
    });
    const events: AsrEvent[] = [];
    const provider = new RealtimeTranscriptionProvider({
      protocol: "openaiRealtime",
      endpoint: endpoint(server),
      model: "realtime-model",
      apiKey: "secret-key",
      locale: "en-US",
      connectTimeoutMs: 2_000,
      flushTimeoutMs: 2_000
    });
    provider.onEvent((event) => events.push(event));

    await provider.start({ runId: "run-1", mimeType: "audio/pcm", locale: "en-US" });
    provider.appendAudio({ data: pcmArrayBuffer(1_600), durationMs: 100, voiced: true });
    await provider.flushAudio();
    await provider.stop();

    expect(authorization).toBe("Bearer secret-key");
    expect(inbound[0]).toEqual(buildSessionUpdateMessage("realtime-model", "en", 24_000, "openaiRealtime"));
    expect(inbound.map((message) => message["type"])).toContain("input_audio_buffer.append");
    expect(inbound.map((message) => message["type"])).toContain("input_audio_buffer.commit");
    expect(events).toContainEqual({ type: "partial", text: "hello" });
    expect(events).toContainEqual({ type: "stable", text: transcript });
  });

  it("uses the Qwen-compatible model query, full-hypothesis text, and server-VAD finish", async () => {
    const server = await testServer();
    let requestUrl = "";
    const inbound: Array<Record<string, unknown>> = [];
    server.on("connection", (socket, request) => {
      requestUrl = request.url ?? "";
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as Record<string, unknown>;
        inbound.push(message);
        if (message["type"] === "session.update") socket.send(JSON.stringify({ type: "session.updated" }));
        if (message["type"] === "input_audio_buffer.append") {
          socket.send(JSON.stringify({
            type: "conversation.item.input_audio_transcription.text",
            item_id: "item-1",
            text: "hello",
            stash: " there"
          }));
        }
        if (message["type"] === "session.finish") socket.send(JSON.stringify({ type: "session.finished" }));
      });
    });
    const events: AsrEvent[] = [];
    const provider = new RealtimeTranscriptionProvider({
      protocol: "qwenRealtime",
      endpoint: `${endpoint(server)}?model=stale`,
      model: "fresh-model",
      apiKey: "secret-key",
      connectTimeoutMs: 2_000,
      flushTimeoutMs: 2_000
    });
    provider.onEvent((event) => events.push(event));

    await provider.start({ runId: "run-1", mimeType: "audio/pcm" });
    provider.appendAudio({ data: pcmArrayBuffer(1_600), durationMs: 100, voiced: true });
    await provider.flushAudio();
    await provider.stop();

    expect(requestUrl).toContain("model=fresh-model");
    expect(inbound.map((message) => message["type"])).not.toContain("input_audio_buffer.commit");
    expect(inbound.map((message) => message["type"])).toContain("session.finish");
    expect(events).toContainEqual({ type: "partial", text: "hello there" });
  });

  it("retains both utterances when the replacement realtime connection reuses its native item ID", async () => {
    const server = await testServer();
    let activeSocket: WebSocket | undefined;
    let connections = 0;
    const audioByConnection: number[] = [];
    server.on("connection", socket => {
      activeSocket = socket;
      const generation = ++connections;
      socket.on("message", raw => {
        const { type } = JSON.parse(raw.toString()) as { type: string };
        if (type === "session.update") socket.send(JSON.stringify({ type: "session.updated" }));
        if (type === "input_audio_buffer.append") {
          audioByConnection.push(generation);
          if (generation === 2) socket.send(JSON.stringify({
            type: "conversation.item.input_audio_transcription.delta", item_id: "reused-item", delta: "Later"
          }));
        }
        if (type === "input_audio_buffer.commit") {
          socket.send(JSON.stringify({ type: "input_audio_buffer.committed", item_id: "reused-item" }));
          socket.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", item_id: "reused-item",
            transcript: generation === 1 ? "Earlier. " : "Later." }));
        }
      });
    });
    const events: AsrEvent[] = [];
    const provider = new RealtimeTranscriptionProvider({ protocol: "openaiRealtime", endpoint: endpoint(server), model: "model" });
    provider.onEvent(event => events.push(event));
    try {
      await provider.start({ runId: "realtime-replacement", mimeType: "audio/pcm" });
      const chunk = { data: pcmArrayBuffer(1_600), durationMs: 100, voiced: true };
      provider.appendAudio(chunk);
      await provider.flushAudio();
      expect(events).toContainEqual({ type: "stable", text: "Earlier." });
      activeSocket!.terminate();
      await vi.waitFor(() => expect(events.some(event => event.type === "disconnected")).toBe(true));
      await provider.recover();
      provider.appendAudio(chunk);
      await provider.flushAudio();
      expect(events).toContainEqual({ type: "partial", text: "Earlier. Later" });
      expect(events).toContainEqual({ type: "stable", text: "Earlier. Later." });
      expect(audioByConnection).toEqual([1, 2]);
    } finally { await provider.stop(); }
  });

  it("replays Qwen audio after the confirmed sample boundary without keeping an overlapping preview", async () => {
    const server = await testServer(), replayed: number[] = [];
    let activeSocket: WebSocket | undefined;
    let connections = 0;
    server.on("connection", socket => {
      activeSocket = socket;
      const generation = ++connections;
      let parts = 0;
      const send = (value: object) => socket.send(JSON.stringify(value));
      socket.on("message", raw => {
        const { type, audio } = JSON.parse(raw.toString()) as { type: string; audio?: string };
        if (type === "session.update") send({ type: "session.updated" });
        if (type === "input_audio_buffer.append" && generation === 1 && ++parts === 1) {
          send({ type: "input_audio_buffer.speech_started", item_id: "first", audio_start_ms: 0 });
          send({ type: "input_audio_buffer.speech_stopped", item_id: "first", audio_end_ms: 80 });
          send({ type: "conversation.item.input_audio_transcription.completed", item_id: "first", transcript: "Earlier. " });
        } else if (type === "input_audio_buffer.append" && generation === 1) {
          send({ type: "input_audio_buffer.speech_started", item_id: "second", audio_start_ms: 90 });
          send({ type: "conversation.item.input_audio_transcription.text", item_id: "second", text: "Later", stash: "…" });
        } else if (type === "input_audio_buffer.append" && generation === 2) {
          replayed.push(Buffer.from(audio!, "base64").byteLength / 2);
        }
        if (type === "session.finish" && generation === 2) {
          send({ type: "input_audio_buffer.speech_stopped", item_id: "first", audio_end_ms: 120 });
          send({ type: "conversation.item.input_audio_transcription.completed", item_id: "first", transcript: "Later." });
          send({ type: "session.finished" });
        }
      });
    });
    const provider = new RealtimeTranscriptionProvider({ protocol: "qwenRealtime", endpoint: endpoint(server), model: "model" });
    const events: AsrEvent[] = [];
    provider.onEvent(event => events.push(event));
    try {
      await provider.start({ runId: "replay-confirmed-audio", mimeType: "audio/pcm" });
      const chunk = { data: pcmArrayBuffer(1_600), durationMs: 100, voiced: true };
      provider.appendAudio(chunk); provider.appendAudio(chunk);
      await vi.waitFor(() => expect(events).toContainEqual({ type: "partial", text: "Earlier. Later…" }));
      activeSocket!.terminate();
      await vi.waitFor(() => expect(events).toContainEqual({ type: "disconnected", recoverable: true }));
      await provider.recover();
      await provider.flushAudio();
      expect(replayed).toEqual([320, 1600]);
      expect(events.filter(event => event.type === "stable")).toEqual([
        { type: "stable", text: "Earlier." }, { type: "stable", text: "Earlier. Later." }
      ]);
    } finally { await provider.stop(); }
  });

  it("classifies a rejected handshake without exposing response text", async () => {
    const server = new WebSocketServer({ port: 0, verifyClient: (_info, done) => done(false, 401, "secret body") });
    servers.push(server);
    await listening(server);
    await expect(probeRealtimeTranscriptionRoute({
      protocol: "openaiRealtime",
      endpoint: endpoint(server),
      model: "model",
      apiKey: "bad-key",
      connectTimeoutMs: 2_000
    })).resolves.toEqual({ ok: false, reason: "authenticationFailed" });
  });

  it("settles a cancelled probe promptly when the peer stalls the realtime handshake", async () => {
    const server = await testServer();
    const waiting = new Promise<WebSocket>(resolve => server.once("connection", socket => {
      socket.once("message", () => {
        socket.pause();
        resolve(socket);
      });
    }));
    const abort = new AbortController();
    const probe = probeRealtimeTranscriptionRoute({ protocol: "openaiRealtime", endpoint: endpoint(server),
      model: "model", connectTimeoutMs: 30_000 }, { signal: abort.signal });
    const peer = await waiting;
    try {
      abort.abort();
      expect(await Promise.race([probe, delay(2_000, "still waiting", { ref: false })])).toEqual({ ok: false, reason: "network" });
    } finally {
      peer.resume();
    }
  });

  it("rejects unsafe routes and deterministically resamples PCM16", () => {
    expect(() => validateRealtimeTranscriptionRoute({
      protocol: "openaiRealtime",
      endpoint: "ws://example.com/realtime",
      model: "model"
    })).toThrowError(TypeError);
    expect(() => validateRealtimeTranscriptionRoute({
      protocol: "qwenRealtime",
      endpoint: "wss://example.com/realtime?api_key=secret",
      model: "model"
    })).toThrowError(TypeError);
    expect(resamplePcm16(pcm(160), 16_000, 24_000).byteLength).toBe(480);
  });
});

async function testServer(): Promise<WebSocketServer> {
  const server = new WebSocketServer({ port: 0 });
  servers.push(server);
  await listening(server);
  return server;
}

function listening(server: WebSocketServer): Promise<void> {
  if (server.address() !== null) return Promise.resolve();
  return new Promise((resolve) => server.once("listening", resolve));
}

function endpoint(server: WebSocketServer): string {
  const address = server.address() as AddressInfo;
  return `ws://127.0.0.1:${address.port}/v1/realtime`;
}

function pcm(sampleCount: number): Buffer {
  const output = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) output.writeInt16LE(index % 32_767, index * 2);
  return output;
}

function pcmArrayBuffer(sampleCount: number): ArrayBuffer {
  const value = pcm(sampleCount);
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}
