import { once } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import { discoverVoiceCatalog } from "./glm-discovery.js";
import { GLM_API_BASE, GLM_REALTIME_MODEL } from "./realtime-protocol.js";
import { realtimeDial, RealtimeVoiceSession, type RealtimeDial } from "./realtime-session.js";
import { RealtimeVoicePreview } from "./realtime-preview.js";

const binding = { protocol: "glm-realtime" as const, url: "wss://open.bigmodel.cn/api/paas/v4/realtime", headers: { authorization: "Bearer voice-key" } };
async function localEndpoint(denied = false) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, verifyClient: (_info, done) => done(!denied, 403) });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  const dial: RealtimeDial = (connection, signal, current, status) => {
    expect(connection).toEqual(binding);
    return realtimeDial()({ ...connection, url: "ws://127.0.0.1:" + address.port + "/realtime" }, signal, current, status);
  };
  return { server, dial, async close() {
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

it.each([false, true])("checks an ordinary mainland preset independently of the HTTP model list, handshake denied=%s", async denied => {
  const wire = await localEndpoint(denied);
  const clientFrames: object[] = [];
  wire.server.on("connection", (peer, request) => {
    expect(request.headers.authorization).toBe("Bearer voice-key");
    peer.on("message", bytes => {
      clientFrames.push(JSON.parse(bytes.toString()));
      peer.send(JSON.stringify({ type: "session.updated", session: { model: GLM_REALTIME_MODEL } }));
    });
  });
  try {
    const catalog = await discoverVoiceCatalog({ baseUrl: "https://open.bigmodel.cn/api/anthropic", apiKey: "voice-key",
      api: "anthropic-messages", headers: { "anthropic-version": "ignore-for-voice" }, includeNonChat: true },
    async () => new Response(null, { status: 401 }), "zhipu-glm-cn", wire.dial, () => {});
    expect(catalog.complete).toBe(false);
    expect(catalog.glmAccess).toBe(denied ? "unavailable" : "available");
    if (denied) {
      expect(catalog.directoryFailure?.error).toMatchObject({ code: "unauthorized" });
      expect(catalog.models).toEqual([]);
    } else {
      expect(catalog.models).toMatchObject([{ id: GLM_REALTIME_MODEL, metadata: { mode: "realtime", inputModalities: ["audio", "text"] } }]);
      expect(clientFrames).toEqual([expect.objectContaining({ type: "session.update", client_timestamp: expect.any(Number),
        session: expect.objectContaining({ turn_detection: { type: "client_vad" } }) })]);
    }
  } finally { await wire.close(); }
});

it("does not grant a custom host or dedicated Coding Plan the official voice protocol", async () => {
  const dial = vi.fn<RealtimeDial>();
  for (const [baseUrl, preset] of [["https://proxy.example/v1", undefined], [GLM_API_BASE, "zhipu-glm-coding"],
    ["https://open.bigmodel.cn/api/coding/paas/v4", undefined]] as const) {
    const result = await discoverVoiceCatalog({ baseUrl, apiKey: "voice-key", includeNonChat: true },
      async () => Response.json({ data: [{ id: GLM_REALTIME_MODEL }] }), preset, dial, () => {});
    expect(result.glmAccess).toBeUndefined();
  }
  expect(dial).not.toHaveBeenCalled();
});

it.each(["sample", "empty", "retired key"])("previews the original GLM voice with no microphone, tools or companion context: %s", async outcome => {
  const wire = await localEndpoint(), frames: string[] = [];
  let owned = true;
  const preview = new RealtimeVoicePreview(binding, wire.dial, () => { if (!owned) throw new Error("retired key"); });
  wire.server.on("connection", peer => {
    peer.on("message", bytes => {
      const event = JSON.parse(bytes.toString()); frames.push(event.type);
      if (event.type === "session.update") {
        expect(event.session).toMatchObject({ model: GLM_REALTIME_MODEL, voice: "tongtong", turn_detection: { type: "client_vad" } });
        expect(event.session.tools).toBeUndefined(); expect(event.session.instructions).toBeUndefined();
        peer.send(JSON.stringify({ type: "session.updated", session: { model: GLM_REALTIME_MODEL } }));
      }
      if (event.type === "response.create") {
        peer.send(JSON.stringify({ type: "response.audio.delta", delta: "" }));
        if (outcome !== "empty") peer.send(JSON.stringify({ type: "response.audio.delta", delta: "AQACAA==" }));
        peer.send(JSON.stringify({ type: "response.done", response: { status: "completed" } })); peer.close(1000);
      }
    });
  });
  try {
    const opening = preview.start({ requestId: "glm-sample", modelId: GLM_REALTIME_MODEL, voice: "tongtong", text: "My sample." });
    if (outcome === "empty") await expect(opening).rejects.toThrow("realtime_preview_empty");
    else {
      expect(await opening).toEqual({ sampleRate: 24_000 });
      if (outcome === "retired key") { owned = false; await expect(preview.read("glm-sample")).rejects.toThrow("retired key"); }
      else {
        expect(new Uint8Array((await preview.read("glm-sample")).pcm)).toEqual(Uint8Array.of(1, 0, 2, 0));
        expect((await preview.read("glm-sample")).done).toBe(true);
      }
    }
    expect(frames).toEqual(["session.update", "conversation.item.create", "response.create"]);
  } finally { preview.cancel(); await wire.close(); }
});

it("waits for one completed and unambiguous GLM handoff before sending the untagged result", async () => {
  const wire = await localEndpoint(), handoff = vi.fn(async () => true);
  const call = new RealtimeVoiceSession(binding, "tongtong", "Speak briefly.", () => {}, () => {}, wire.dial, handoff);
  let socket: WebSocket;
  const results: { type: string; call_id?: string; output: string }[] = [];
  let creates = 0;
  wire.server.on("connection", peer => {
    socket = peer;
    peer.on("message", data => {
      const event = JSON.parse(data.toString());
      if (event.type === "session.update") peer.send(JSON.stringify({ type: "session.updated", session: event.session }));
      if (event.type === "response.create") creates++;
      if (event.item?.type === "function_call_output") results.push(event.item);
    });
  });
  const emit = (event: object) => socket.send(JSON.stringify(event));
  const args = { type: "response.function_call_arguments.done", name: "handoff_task", arguments: '{"supplement":""}', output_index: 0 };
  try {
    await call.open();
    emit({ type: "input_audio_buffer.committed", item_id: "one" });
    await vi.waitFor(() => expect(creates).toBe(1));
    emit({ type: "response.created", response: { id: "answer" } });
    emit({ ...args, response_id: "answer" }); emit({ ...args, response_id: "answer" });
    emit({ type: "response.done", response: { id: "answer", status: "completed" } });
    emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "one", transcript: "Save this note." });
    await vi.waitFor(() => expect(results).toEqual([{ type: "function_call_output", output: '{"status":"accepted"}' }]));
    expect(handoff.mock.calls).toEqual([["one"]]);
    await vi.waitFor(() => expect(creates).toBe(2));
    emit({ type: "response.created", response: { id: "continuation" } });
    emit({ type: "response.done", response: { id: "continuation", status: "completed" } });
    for (const [index, mixed] of ["audio activity", "multiple output items"].entries()) {
      const inputId = `input-${index}`;
      emit({ type: "input_audio_buffer.committed", item_id: inputId });
      emit({ type: "conversation.item.input_audio_transcription.completed", item_id: inputId, transcript: "Another note." });
      await vi.waitFor(() => expect(creates).toBe(3 + index));
      emit({ type: "response.created", response: { id: mixed } });
      emit({ ...args, response_id: mixed });
      if (mixed === "audio activity") emit({ type: "response.audio.delta", response_id: mixed, delta: "AQI=" });
      emit({ type: "response.done", response: { id: mixed, status: "completed", ...(mixed === "multiple output items"
        ? { output: [{ type: "function_call", status: "completed" }, { type: "message" }] } : {}) } });
    }
    emit({ type: "input_audio_buffer.committed", item_id: "two" });
    emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "two", transcript: "Another note." });
    await vi.waitFor(() => expect(creates).toBe(5));
    emit({ type: "response.created", response: { id: "ambiguous" } });
    emit({ ...args, response_id: "ambiguous" }); emit({ ...args, response_id: "ambiguous", output_index: 1 });
    emit({ type: "response.done", response: { id: "ambiguous", status: "completed" } });
    await vi.waitFor(() => expect(() => call.check()).toThrow("realtime_unavailable"));
    expect(handoff).toHaveBeenCalledTimes(1); expect(results).toHaveLength(1);
  } finally { call.close(); await wire.close(); }
});

it("sends one manual reply after speech stops, streams PCM and retires only an owned GLM cancellation", async () => {
  const wire = await localEndpoint();
  const transcript = vi.fn();
  const call = new RealtimeVoiceSession(binding, "female-shaonv", "Speak briefly.", () => {}, transcript, wire.dial);
  const received: { type: string; event_id?: string; client_timestamp?: number; audio?: string }[] = [];
  let socket: WebSocket;
  wire.server.on("connection", peer => {
    socket = peer;
    peer.on("message", data => {
      const event = JSON.parse(data.toString()); received.push(event);
      if (event.type === "session.update") peer.send(JSON.stringify({ type: "session.updated", session: event.session }));
    });
  });
  const emit = (event: object) => socket.send(JSON.stringify(event));
  const creates = () => received.filter(event => event.type === "response.create");
  try {
    await call.open();
    expect(received[0]).toMatchObject({ session: { model: GLM_REALTIME_MODEL, voice: "female-shaonv", input_audio_format: "pcm16",
      output_audio_format: "pcm", turn_detection: { type: "server_vad", create_response: false, interrupt_response: true } } });
    call.input(1n, Uint8Array.of(10, 0, 20, 0));
    await vi.waitFor(() => expect(received.find(event => event.type === "input_audio_buffer.append")?.audio).toBe("CgAUAA=="));
    emit({ type: "input_audio_buffer.speech_started", item_id: "one" });
    emit({ type: "input_audio_buffer.committed", item_id: "one" });
    emit({ type: "input_audio_buffer.committed", item_id: "one" });
    emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "one", transcript: "hello" });
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith("one", "user", "hello"));
    expect(creates()).toHaveLength(0);
    emit({ type: "input_audio_buffer.speech_stopped", item_id: "one" });
    await vi.waitFor(() => expect(creates()).toHaveLength(1));
    emit({ type: "response.created", response: { id: "answer" } });
    emit({ type: "response.audio.delta", response_id: "answer", item_id: "audio", delta: "AQI=" });
    emit({ type: "response.audio_transcript.done", response_id: "answer", item_id: "audio", transcript: "hi" });
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith("audio", "assistant", "hi"));
    const reply = await call.read(1n);
    expect([...reply.pcm]).toEqual([1, 2]);
    expect(reply.sampleRate).toBe(24000);
    call.interrupt(reply.realtimePlayback);
    await expect(call.read(1n)).resolves.toMatchObject({ audioSequence: 1n, audioInterrupted: true, pcm: new Uint8Array() });
    await vi.waitFor(() => expect(received.some(event => event.type === "response.cancel")).toBe(true));
    const cancel = received.find(event => event.type === "response.cancel")!;
    emit({ type: "error", error: { code: "stop_task_error", event_id: cancel.event_id } });
    emit({ type: "response.done", response: { id: "answer", status: "completed" } });
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "conversation.item.delete", item_id: "audio" })));
    expect(received.every(event => typeof event.client_timestamp === "number")).toBe(true);
    emit({ type: "error", error: { code: "stop_task_error", event_id: "other-call" } });
    await vi.waitFor(() => expect(() => call.check()).toThrow("realtime_unavailable"));
  } finally { call.close(); await wire.close(); }
});
