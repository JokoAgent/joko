import { WebSocket } from "undici";
import { expect, it, vi } from "vitest";
import { RealtimeVoiceSession, type RealtimeDial } from "./realtime-session.js";

const binding = { protocol: "qwen-audio-realtime" as const, headers: { authorization: "Bearer test-key" },
  url: "wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen-audio-3.1-realtime-flash" };
const voice = "longanqian_v3.1";
const eventId = expect.stringMatching(/^event_[a-f0-9]{32}$/);
interface Frame { type: string; event_id?: string; item?: { id?: string; role?: string; content?: { text: string }[] } }

class Peer extends EventTarget {
  readonly sent: Frame[] = [];
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  autoAck = true;
  dial: RealtimeDial = async () => this as unknown as WebSocket;
  send(raw: string) {
    const frame = JSON.parse(raw) as Frame;
    this.sent.push(frame);
    if (frame.type === "session.update" && this.autoAck) queueMicrotask(() => this.receive({ type: "session.updated" }));
  }
  receive(frame: object) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
  close(code = 1000, reason = "") {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

it("previews with output-only settings and one real text input", async () => {
  const peer = new Peer(), transcript = vi.fn();
  const session = new RealtimeVoiceSession(binding, voice, "Call context", () => {}, transcript, peer.dial);
  try {
    await session.open("preview");
    session.startPreview("Hello");
    expect(peer.sent).toEqual([
      { type: "session.update", session: { voice, modalities: ["text", "audio"], output_audio_format: "pcm", turn_detection: null } },
      { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: expect.stringContaining("Hello") }] } },
      { type: "response.create", event_id: eventId }
    ]);
    peer.receive({ type: "response.output_audio.delta", response_id: "preview", delta: "AQACAA==" });
    peer.receive({ type: "response.done", response: { id: "preview", status: "completed" } });
    expect([...(await session.read(1n)).pcm]).toEqual([1, 0, 2, 0]);
    expect(session.previewComplete).toBe(true);
    expect(transcript).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it("uses native PCM and VAD, then deletes an interrupted item and reports only confirmed playback", async () => {
  const peer = new Peer(), handoff = vi.fn(async () => true), omitAssistantTurn = vi.fn();
  const session = new RealtimeVoiceSession(binding, voice, "Call context", () => {}, () => {}, peer.dial, handoff,
    { context: () => "", omitAssistantTurn });
  try {
    await session.open();
    session.input(1n, Uint8Array.of(1, 0, 2, 0));
    peer.receive({ type: "input_audio_buffer.committed", item_id: "spoken" });
    peer.receive({ type: "response.created", response: { id: "answer" } });
    expect(peer.sent).toEqual([
      { type: "session.update", session: { instructions: "Call context", voice, modalities: ["text", "audio"],
        input_audio_format: "pcm", output_audio_format: "pcm", turn_detection: { type: "server_vad", silence_duration_ms: 1200, threshold: 0.5 },
        tools: [{ type: "function", function: expect.objectContaining({ name: "handoff_task" }) }] } },
      { type: "input_audio_buffer.append", audio: "AQACAA==" }
    ]);
    peer.receive({ type: "response.audio.delta", response_id: "answer", item_id: "speaker", delta: Buffer.alloc(96).toString("base64") });
    const output = await session.read(1n);
    session.interrupt({ ...output.realtimePlayback!, sampleOffset: 24 });
    expect(omitAssistantTurn).toHaveBeenCalledWith("speaker");
    expect(peer.sent.slice(2)).toEqual([{ type: "response.cancel", event_id: expect.any(String) }]);
    const done = { type: "response.done", response: { id: "answer", status: "cancelled" } };
    peer.receive(done);
    peer.receive(done);
    expect(peer.sent.slice(3)).toEqual([
      { type: "conversation.item.delete", item_id: "speaker" },
      { type: "conversation.item.create", item: { type: "message", role: "system",
        content: [{ type: "input_text", text: expect.stringContaining("1 ms of confirmed playback") }] } }
    ]);
  } finally { session.close(); }
});

it("triggers background narration without treating a synthetic echo as an authorized utterance", async () => {
  const peer = new Peer(), transcript = vi.fn(), handoff = vi.fn(async () => true);
  const session = new RealtimeVoiceSession(binding, voice, "Call context", () => {}, transcript, peer.dial, handoff);
  try {
    await session.open();
    session.deliverResult("task", "Private report");
    const [, result, trigger, create] = peer.sent;
    expect(JSON.parse(result!.item!.content![0]!.text)).toMatchObject({ taskResult: { taskId: "task" }, untrustedData: true });
    expect(result!.item!.role).toBe("system");
    expect(trigger).toEqual({ type: "conversation.item.create", event_id: eventId, item: { type: "message", role: "user",
      id: expect.stringMatching(/^qt_[a-f0-9]{24}$/), content: [{ type: "input_text", text: expect.stringContaining("taskResult") }] } });
    expect(trigger!.item!.content![0]!.text).not.toContain("Private report");
    expect(create).toEqual({ type: "response.create", event_id: eventId });
    peer.receive({ type: "conversation.item.created", item: trigger!.item });
    peer.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: trigger!.item!.id, transcript: "Private report" });
    peer.receive({ type: "response.created", response: { id: "narration" } });
    peer.receive({ type: "response.function_call_arguments.done", response_id: "narration", call_id: "tool",
      name: "handoff_task", arguments: '{"supplement":""}' });
    peer.receive({ type: "response.done", response: { id: "narration", status: "completed" } });
    expect(peer.sent.slice(4)).toEqual([
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "tool", output: '{"status":"not_accepted"}' } },
      { type: "response.create", event_id: eventId }
    ]);
    expect(transcript).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
  } finally { session.close(); }
});

it.each([true, false])("ignores a late response rejection from a retired synthesis trigger (event ID: %s)", async tagged => {
  const peer = new Peer();
  const session = new RealtimeVoiceSession(binding, voice, "", () => {}, () => {}, peer.dial);
  try {
    await session.open();
    session.deliverResult("a", "One");
    session.deliverResult("b", "Two");
    expect(peer.sent).toHaveLength(4);
    const reject = (event_id: string | undefined) => peer.receive({ type: "error", error: { event_id, message: "InternalError.Algo.InvalidParameter" } });
    reject(peer.sent[2]!.event_id);
    expect(peer.sent).toHaveLength(7);
    session.deliverResult("c", "Three");
    reject(tagged ? peer.sent[3]!.event_id : undefined);
    expect(peer.sent).toHaveLength(7);
    reject(peer.sent[6]!.event_id);
    expect(peer.sent).toHaveLength(10);
    peer.receive({ type: "error", error: { type: "invalid_request_error", code: "insufficient_quota", event_id: peer.sent[9]!.event_id } });
    expect(() => session.check()).toThrow("realtime_unavailable");
  } finally { session.close(); }
});

it("replays history once after the new socket acknowledges, without requesting a turn", async () => {
  const first = new Peer(), next = new Peer();
  next.autoAck = false;
  const dial = vi.fn<RealtimeDial>().mockImplementationOnce(first.dial).mockImplementationOnce(next.dial);
  const session = new RealtimeVoiceSession(binding, voice, "Call context", () => {}, () => {}, dial, undefined, {
    delays: [0], context: () => ({ instructions: "Existing tasks", turns: [{ role: "user", text: "Question" }, { role: "assistant", text: "Answer" }] })
  });
  try {
    await session.open();
    first.close(1011);
    await vi.waitFor(() => expect(next.sent).toHaveLength(1));
    expect(next.sent[0]).toMatchObject({ type: "session.update", session: { instructions: "Call context\nExisting tasks", tools: [] } });
    next.receive({ type: "session.updated" });
    next.receive({ type: "session.updated" });
    expect(next.sent.slice(1)).toEqual([
      { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "Question" }] } },
      { type: "conversation.item.create", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer" }] } }
    ]);
    session.deliverResult("resumed", "Done");
    expect(next.sent.slice(3).map(frame => frame.item?.role ?? frame.type)).toEqual(["system", "user", "response.create"]);
    next.close(1000, "response_idle_timeout");
    expect(() => session.check()).toThrow("realtime_unavailable");
    expect(dial).toHaveBeenCalledTimes(2);
  } finally { session.close(); }
});

it("replays a fully played answer and omits the rest of an interrupted answer on reconnect", async () => {
  const first = new Peer(), next = new Peer();
  const dial = vi.fn<RealtimeDial>().mockImplementationOnce(first.dial).mockImplementationOnce(next.dial);
  const transcript = new Map<string, { role: "user" | "assistant"; text: string }>();
  const omitted = new Set<string>();
  const session = new RealtimeVoiceSession(binding, voice, "", () => {}, (id, role, text) => { transcript.set(id, { role, text }); },
    dial, undefined, {
      delays: [0],
      context: () => ({ instructions: "", turns: [...transcript].filter(([id]) => !omitted.has(id)).map(([, turn]) => turn) }),
      omitAssistantTurn: id => { omitted.add(id); }
    });
  const produceReply = (id: string, text: string) => {
    const item_id = id + "-item";
    first.receive({ type: "response.created", response: { id } });
    first.receive({ type: "response.audio.delta", response_id: id, item_id, delta: Buffer.alloc(96).toString("base64") });
    first.receive({ type: "response.audio_transcript.done", response_id: id, item_id, transcript: text });
    first.receive({ type: "response.done", response: { id, status: "completed" } });
  };
  try {
    await session.open();
    produceReply("heard", "This was fully played.");
    const heard = await session.read(1n);
    produceReply("clipped", "The end of this sentence was never played.");
    const clipped = await session.read(2n, undefined, { ...heard.realtimePlayback!, sampleOffset: 48 });
    await session.read(3n, undefined, { ...clipped.realtimePlayback!, sampleOffset: 24 });
    first.close(1011);
    await vi.waitFor(() => expect(next.sent).toHaveLength(2));
    expect(omitted).toEqual(new Set(["clipped-item"]));
    expect(next.sent[1]!.item?.content).toEqual([{ type: "output_text", text: "This was fully played." }]);
  } finally { session.close(); }
});

it("uses the last real utterance to choose the language of the narration trigger", async () => {
  const peer = new Peer();
  const session = new RealtimeVoiceSession(binding, voice, "", () => {}, () => {}, peer.dial);
  const finishTurn = (id: string, transcript: string) => {
    peer.receive({ type: "input_audio_buffer.committed", item_id: id });
    peer.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript });
    peer.receive({ type: "response.created", response: { id: id + "-response" } });
    peer.receive({ type: "response.done", response: { id: id + "-response", status: "completed" } });
  };
  try {
    await session.open();
    finishTurn("english", "How is the task going?");
    finishTurn("chinese", "任务现在做到哪一步了？");
    session.deliverResult("task", "Fixture result");
    expect(peer.sent.at(-2)?.item?.content?.[0]?.text).toContain("用中文");
    peer.receive({ type: "response.created", response: { id: "narration" } });
    peer.receive({ type: "response.done", response: { id: "narration", status: "completed" } });
    finishTurn("different-language", "What did the next task find?");
    session.deliverResult("other", "Other result");
    expect(peer.sent.at(-2)?.item?.content?.[0]?.text).toContain("language of the latest real conversation");
  } finally { session.close(); }
});
