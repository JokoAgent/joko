import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, ProxyAgent, WebSocket } from "undici";
import { DesktopRealtimeCaptureState as CaptureState, OPENAI_REALTIME_SPEED, type DesktopRealtimePlaybackPosition } from "@joko/contracts";
import { createSocks5Dispatcher } from "@joko/outbound-network";
import type { RealtimeConnection } from "./models.js";
import { GLM_REALTIME_MODEL, glmSessionUpdate } from "./realtime-protocol.js";
import { handoffTaskFunction, RealtimeTaskHandoffs, type RealtimeHandoffEvent } from "./realtime-handoff.js";

const NORMAL_CLOSE_TIMEOUT_MS = 1_000;

export type RealtimeDial = (binding: RealtimeConnection, signal: AbortSignal, assertCurrent: () => void, handshakeStatus?: (status: number) => void) => Promise<WebSocket>;
export function realtimeDial(resolveProxy?: (url: string, signal: AbortSignal) => Promise<string | undefined | null>): RealtimeDial {
  return async (binding, signal, assertCurrent, handshakeStatus) => {
    const target = new URL(binding.url); target.protocol = target.protocol === "wss:" ? "https:" : "http:";
    const proxy = await resolveProxy?.(target.href, signal); signal.throwIfAborted(); assertCurrent();
    const webSocket = { maxFragments: 131_072, maxPayloadSize: 2 * 1024 * 1024 };
    const dispatcher = !proxy ? new Agent({ webSocket }) : /^socks5h?:/.test(proxy)
      ? createSocks5Dispatcher(proxy, { webSocket, signal }) : new ProxyAgent({ uri: proxy, webSocket });
    try {
      const observed = handshakeStatus ? dispatcher.compose(dispatch => (options, handler) => dispatch(options, {
        ...handler, onHeaders(status, headers, resume, statusText) {
          handshakeStatus(status);
          return handler.onHeaders?.(status, headers, resume, statusText) ?? true;
        }
      })) : dispatcher;
      // Preserve the 2 MiB WebSocket payload limit across ProxyAgent and ComposedDispatcher.
      Object.defineProperty(observed, "webSocketOptions", { value: webSocket, enumerable: true, configurable: true });
      const socket = new WebSocket(binding.url, { headers: { ...binding.headers }, dispatcher: observed });
      const release = () => {
        signal.removeEventListener("abort", release);
        socket.removeEventListener("close", release);
        void dispatcher.destroy().catch(() => undefined);
      };
      signal.addEventListener("abort", release, { once: true });
      socket.addEventListener("close", release, { once: true });
      return socket;
    } catch (error) { void dispatcher.destroy().catch(() => {}); throw error; }
  };
}

type PlaybackPosition = Pick<DesktopRealtimePlaybackPosition, "itemId" | "contentIndex" | "sampleOffset">;
interface AudioRead {
  pcm: Uint8Array; audioSequence: bigint; audioInterrupted: boolean; sampleRate: number;
  realtimePlayback?: PlaybackPosition; interruptThroughResponse?: number;
}
interface OutputItem {
  response: string; generation: number; itemId: string; contentIndex: number;
  samples: number; delivered: number; done: boolean; reconciled: boolean;
}
type Transcript = (id: string, role: "user" | "assistant", text: string) => void;
interface RealtimeDraft { id: string; role: "user" | "assistant"; text: string; createdAt: number }
function recoverableProviderError(error?: { type?: string; code?: string }): boolean {
  return !["authentication_error", "permission_error", "invalid_request_error", "not_found_error"].includes(error?.type ?? "")
    && !["invalid_api_key", "insufficient_quota", "billing_hard_limit_reached", "model_not_found", "account_deactivated", "unauthorized", "forbidden"].includes(error?.code ?? "");
}
/** The authenticated call owns one current socket and two monotonic PCM streams. */
export class RealtimeVoiceSession {
  readonly #lifetime = new AbortController();
  #closed = false;
  #wire?: AbortController;
  #reconnecting = false;
  #standby = false;
  #captureState = CaptureState.UNSPECIFIED;
  #connectedAt = 0;
  #retryIndex = 0;
  #lastInputAccepted = false;
  readonly #pendingResults = new Map<string, string>();
  #previewResponse?: string;
  #previewBytes = 0;
  #previewDone = false;
  #preview = false;
  #socket?: WebSocket;
  #ready = false;
  #wake?: () => void;
  #inputSequence = 0n;
  #lastInput = "";
  #outputSequence = 0n;
  #lastRead?: AudioRead;
  #reading = false;
  #chunks: { item: OutputItem; pcm: Buffer }[] = [];
  #bytes = 0;
  #interrupted = false;
  #response?: string;
  #responseGeneration = 0;
  #silencedThrough = 0;
  #lastReadGeneration = 0;
  #interruptThrough?: number;
  readonly #outputs = new Map<string, OutputItem>();
  readonly #deletedItems = new Set<string>();
  readonly #cancelEvents = new Map<string, { eventId: string; expiresAt: number }>();
  #lastSample?: number;
  readonly #drafts = new Map<RealtimeDraft["role"], RealtimeDraft>();
  #captionInput?: string;
  #resamplePosition = 0;
  readonly #inputs = new Map<string, { started: boolean; committed: boolean; state: "pending" | "ready" | "failed" }>();
  readonly #responses = new Set<string>();
  readonly #handoffs?: RealtimeTaskHandoffs;
  #speaking?: string;
  // Undefined means no request. Null means a continuation or multiple unassigned inputs.
  #queuedInput?: string | null;
  #requestedInput?: string | null;
  #wireResponse?: string;
  #discardRequested = false;
  #continuation = false;
  constructor(readonly binding: RealtimeConnection, readonly selectedVoice: string, readonly instructions: string,
    readonly assertCurrent: () => void, readonly transcript: Transcript, readonly dial: RealtimeDial,
    handoff?: (inputId: string) => Promise<boolean>, readonly recovery?: { readonly context: () => string; readonly delays?: readonly number[] }) {
    if (handoff) this.#handoffs = new RealtimeTaskHandoffs(binding.protocol === "glm-realtime",
      id => { const input = this.#inputs.get(id); return input?.committed ? input.state : undefined; },
      id => { this.check(); return handoff(id); },
      (wireId, accepted) => {
        this.#send({ type: "conversation.item.create", item: { type: "function_call_output", ...(wireId ? { call_id: wireId } : {}),
          output: JSON.stringify({ status: accepted ? "accepted" : "not_accepted" }) } });
        this.#continuation = true; this.#requestReply();
      }, () => this.close());
  }

  async open(mode: "conversation" | "preview" = "conversation"): Promise<void> {
    if (this.#closed || this.#wire || this.#lifetime.signal.aborted || mode === "preview" && (this.#handoffs || this.recovery)) throw new Error("realtime_unavailable");
    this.#preview = mode === "preview";
    try { await this.#connect(false); } catch (error) { this.close(); throw error; }
  }
  async #connect(resume: boolean): Promise<void> {
    this.assertCurrent();
    const wire = new AbortController(); this.#wire = wire;
    const signal = AbortSignal.any([this.#lifetime.signal, wire.signal]);
    const timeout = setTimeout(() => wire.abort(), 15_000);
    try {
      let httpStatus: number | undefined;
      const socket = await this.dial(this.binding, signal, this.assertCurrent, status => { httpStatus = status; });
      if (signal.aborted) { socket.close(); throw new Error("realtime_unavailable"); }
      this.#socket = socket;
      signal.addEventListener("abort", () => {
        try {
          if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
        } catch { /* The connection already closed. */ }
      }, { once: true });
      await new Promise<void>((resolve, reject) => {
        const aborted = () => reject(new Error("realtime_unavailable"));
        signal.addEventListener("abort", aborted, { once: true });
        const disconnected = (recoverable: boolean) => {
          if (this.#closed || signal.aborted || this.#wire !== wire) return;
          if (this.#previewDone && recoverable) { this.#socket = undefined; wire.abort(); return; }
          const wasReady = this.#ready;
          this.#ready = false; this.#socket = undefined; wire.abort();
          if (!recoverable || httpStatus === 401 || httpStatus === 403) { this.close(); return; }
          if (wasReady && this.recovery) {
            if (Date.now() - this.#connectedAt >= 30_000) this.#retryIndex = 0;
            this.#recover();
          }
          else if (wasReady) this.close();
        };
        let speed = this.binding.protocol === "openai-realtime" ? this.binding.speed ?? OPENAI_REALTIME_SPEED.default : undefined;
        const instructions = resume && this.recovery ? `${this.instructions}\n${this.recovery.context()}` : this.instructions;
        const configure = () => {
          if (this.#closed || signal.aborted || this.#wire !== wire) return;
          try {
            if (this.binding.protocol === "glm-realtime") {
              this.#send(glmSessionUpdate(this.selectedVoice, this.#preview ? undefined : instructions, this.#handoffs !== undefined));
              return;
            }
            const turn = { type: "server_vad", silence_duration_ms: 500 };
            const session = this.binding.protocol === "openai-realtime" ? {
              type: "realtime", instructions, output_modalities: ["audio"],
              audio: { input: { format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-4o-mini-transcribe" },
                turn_detection: this.#preview ? null : { ...turn, create_response: true, interrupt_response: true } },
                output: { format: { type: "audio/pcm", rate: 24000 }, voice: this.selectedVoice, speed } }
            } : { instructions, voice: this.selectedVoice, modalities: ["text", "audio"], input_audio_format: "pcm",
              output_audio_format: "pcm", turn_detection: this.#preview ? null : { ...turn, threshold: 0.5 } };
            const tools = this.binding.protocol === "qwen-audio-realtime"
              ? [{ type: "function", function: handoffTaskFunction }] : [{ type: "function", ...handoffTaskFunction }];
            this.#send({ type: "session.update", session: this.#handoffs ? { ...session, tools } : session });
          } catch { this.close(); }
        };
        socket.addEventListener("open", configure, { once: true });
        socket.addEventListener("close", event => disconnected(![1002, 1003, 1007, 1008, 4001, 4003, 4401, 4403].includes(event.code)), { once: true });
        socket.addEventListener("error", () => {
          if (signal.aborted || this.#wire !== wire) return;
          if (httpStatus === 401 || httpStatus === 403) { disconnected(false); return; }
          // A protocol close can follow an error. Give it the chance to classify retirement first.
          const fallback = setTimeout(() => disconnected(true), 125);
          signal.addEventListener("abort", () => clearTimeout(fallback), { once: true });
        }, { once: true });
        socket.addEventListener("message", event => {
          try {
            if (signal.aborted) return;
            this.assertCurrent();
            if (typeof event.data !== "string" || event.data.length > 2 * 1024 * 1024) throw new Error("realtime_message");
            const item = JSON.parse(event.data);
            if (item.type === "session.updated") {
              if (this.binding.protocol === "glm-realtime" && (item.session?.model && item.session.model !== GLM_REALTIME_MODEL ||
                item.session?.turn_detection?.create_response === true)) throw new Error("realtime_configuration");
              if (!this.#ready) this.#connectedAt = Date.now();
              this.#ready = true; signal.removeEventListener("abort", aborted); resolve();
            }
            else if (item.type === "error") {
              const param = item.error?.param;
              if (!this.#ready && speed !== undefined && (param === "speed" || param === "audio.output.speed"
                || param === "session.audio.output.speed" || !param && item.error?.type === "invalid_request_error")) {
                speed = undefined;
                configure();
                return;
              }
              if (!this.#isCancellationReply(item.error)) disconnected(recoverableProviderError(item.error));
            }
            else if (!this.#preview && this.#ready && item.type === "response.done" && item.response?.status === "failed"
              && item.response?.id === this.#wireResponse) disconnected(recoverableProviderError(item.response.status_details?.error));
            else if (this.#ready) this.#event(item);
          } catch { this.close(); }
        });
        if (socket.readyState === WebSocket.OPEN) configure();
        else if (socket.readyState !== WebSocket.CONNECTING) disconnected(true);
      });
    } finally { clearTimeout(timeout); if (!this.#ready) wire.abort(); }
  }

  get reconnecting(): boolean { return this.#reconnecting && !this.#standby && !this.#ready; }
  get drafts(): Iterable<RealtimeDraft> { return this.#drafts.values(); }
  #caption(id: string, role: RealtimeDraft["role"], value: string, append: boolean): void {
    if (!id || id.length > 256) return;
    const previous = this.#drafts.get(role);
    const same = previous?.id === id ? previous : undefined;
    const text = append && same ? same.text + value : value;
    if (!text || text.length > 32_000) { this.#drafts.delete(role); return; }
    this.#drafts.set(role, { id, role, text, createdAt: same?.createdAt ?? Date.now() });
  }
  #canPark(): boolean {
    return (this.#captureState === CaptureState.DICTATION || this.#captureState === CaptureState.MUTED) && !this.#pendingResults.size;
  }
  #wakeStandby(): void {
    if (!this.#standby || this.#captureState === CaptureState.DICTATION || this.#canPark()) return;
    this.#standby = false; this.#reconnect(true);
  }
  #recover(): void {
    this.#drafts.clear(); this.#captionInput = undefined;
    this.#handoffs?.clear();
    for (const input of this.#inputs.values()) if (input.state === "pending") input.state = "failed";
    this.#wireResponse = this.#requestedInput = this.#queuedInput = this.#speaking = this.#response = undefined;
    this.#discardRequested = this.#continuation = false;
    this.#resamplePosition = 0; this.#lastSample = undefined;
    this.#outputs.clear(); this.#cancelEvents.clear(); this.#deletedItems.clear();
    this.#interruptThrough = undefined;
    this.#dropAudio(this.#responseGeneration);
    this.#interrupted = true; this.#wake?.();
    if (this.#canPark()) { this.#standby = true; return; }
    this.#reconnect(false);
  }
  #reconnect(immediate: boolean): void {
    if (this.#reconnecting) return;
    this.#reconnecting = true;
    void (async () => {
      try {
        const delays = this.recovery?.delays ?? [1000, 2500, 5000];
        while (immediate || this.#retryIndex < delays.length) {
          if (!immediate) await delay(delays[this.#retryIndex]!, undefined, { signal: this.#lifetime.signal });
          if (this.#canPark()) { this.#standby = true; return; }
          if (!immediate) this.#retryIndex++;
          immediate = false;
          this.assertCurrent();
          try { await this.#connect(true); } catch { this.#lifetime.signal.throwIfAborted(); continue; }
          if (!this.#ready) continue;
          this.#requestReply();
          return;
        }
        this.close();
      } catch { /* Endpoint, credential or call ownership was retired. */ }
      finally { this.#reconnecting = false; if (!this.#ready && !this.#standby) this.close(); }
    })();
  }

  #send(message: Record<string, unknown>): void {
    this.assertCurrent();
    const socket = this.#socket;
    if (this.#closed || this.#lifetime.signal.aborted || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 512_000) throw new Error("realtime_unavailable");
    socket.send(JSON.stringify(this.binding.protocol === "glm-realtime" ? { ...message, client_timestamp: Date.now() } : message));
  }
  #isCancellationReply(error?: { code?: string; type?: string; param?: string; event_id?: string }): boolean {
    if (!error) return false;
    const now = performance.now();
    for (const [responseId, request] of this.#cancelEvents) {
      if (request.expiresAt <= now) { this.#cancelEvents.delete(responseId); continue; }
      if (request.eventId === error.event_id) {
        this.#cancelEvents.delete(responseId);
        return error.code === "response_cancel_not_active" || error.type === "invalid_request_error" ||
          this.binding.protocol === "glm-realtime" && error.code === "stop_task_error";
      }
    }
    // A completed response can race a cancel on the same socket. Some providers omit the event ID.
    const oldest = this.#cancelEvents.keys().next().value;
    const cancelled = !error.event_id && oldest !== undefined && (error.code === "response_cancel_not_active"
      || (error.type === "invalid_request_error" && error.param === "response.cancel") ||
        this.binding.protocol === "glm-realtime" && error.code === "stop_task_error");
    if (cancelled) this.#cancelEvents.delete(oldest);
    return cancelled;
  }
  #event(event: RealtimeHandoffEvent & { type?: string; item_id?: string; content_index?: number;
    response?: { id?: string; status?: string; output?: unknown }; item?: { type?: string; id?: string };
    delta?: string; transcript?: string; text?: string; stash?: string }): void {
    const { type, item_id: id, response_id: responseId } = event;
    if (this.#preview) {
      if (this.#previewResponse === undefined || this.#previewDone) return;
      const response = event.response?.id ?? responseId;
      if (response && this.#previewResponse && this.#previewResponse !== response) throw new Error("realtime_preview_response");
      if (response) this.#previewResponse = response;
      if (type === "response.audio.delta" || type === "response.output_audio.delta") {
        if (event.delta === "") return;
        if (typeof event.delta !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(event.delta)) throw new Error("realtime_preview_audio");
        const pcm = Buffer.from(event.delta, "base64");
        const canonical = pcm.toString("base64");
        this.#previewBytes += pcm.length;
        if ((event.delta !== canonical && event.delta !== canonical.replace(/=+$/u, ""))
          || pcm.length % 2 || this.#previewBytes > 24_000 * 2 * 60) throw new Error("realtime_preview_audio");
        const item: OutputItem = { response: this.#previewResponse, generation: 1, itemId: "", contentIndex: 0,
          samples: pcm.length / 2, delivered: 0, done: true, reconciled: true };
        this.#chunks.push({ item, pcm }); this.#bytes += pcm.length; this.#wake?.();
      } else if (type === "response.done") {
        if (event.response?.status !== "completed") throw new Error("realtime_preview_failed");
        this.#previewDone = true; this.#wake?.();
      }
      return;
    }
    const outputResponse = responseId ?? this.#wireResponse;
    if (type && outputResponse) this.#handoffs?.observeOutput(outputResponse, type, event.output_index, event.item);
    if (type === "response.created" && event.response?.id) {
      const response = event.response.id;
      if (typeof response !== "string" || response.length > 256) throw new Error("realtime_unbound_response");
      if (this.#responses.has(response)) return;
      if (this.binding.protocol === "glm-realtime" && (this.#wireResponse || this.#requestedInput === undefined)) throw new Error("realtime_unbound_response");
      if (++this.#responseGeneration > 2000) throw new Error("realtime_limit");
      const requested = this.#requestedInput !== undefined;
      const origin = requested ? this.#requestedInput : this.#queuedInput;
      if (!requested) this.#queuedInput = undefined;
      this.#responses.add(response);
      this.#drafts.delete("assistant");
      this.#wireResponse = this.#response = response;
      this.#requestedInput = undefined;
      this.#continuation = false;
      this.#handoffs?.begin(response, this.#speaking ? undefined : origin ?? undefined);
      if (this.#discardRequested) { this.#discardRequested = false; this.interrupt(); }
    } else if (type === "response.done" && event.response?.id) {
      this.#handoffs?.done(event.response.id, event.response.status === "completed", event.response.output);
      for (const item of this.#outputs.values()) {
        if (item.response !== event.response.id) continue;
        item.done = true;
        if (item.reconciled) this.#deleteCompletedItem(item);
      }
      if (event.response.id === this.#response) {
        this.#drafts.delete("assistant");
        if (event.response.status === "failed") throw new Error("realtime_failed");
        this.#response = undefined;
      }
      if (event.response.id === this.#wireResponse) { this.#wireResponse = undefined; this.#requestReply(); }
    } else if (type === "input_audio_buffer.speech_started") {
      if (id) {
        const input = this.#input(id);
        if (input.started) return;
        input.started = true;
      }
      this.#handoffs?.clear();
      this.#drafts.delete("user"); this.#captionInput = id;
      this.#speaking = id;
      if (this.#requestedInput !== undefined) this.#discardRequested = true;
      this.#interruptThrough = this.#responseGeneration;
      this.#dropAudio(this.#responseGeneration);
      this.#interrupted = true;
      this.#wake?.();
    } else if (type === "input_audio_buffer.speech_stopped" && this.#speaking === id) {
      this.#speaking = undefined; this.#requestReply();
    } else if (type === "input_audio_buffer.committed" && id) {
      const input = this.#input(id);
      if (input.committed) return;
      input.committed = true;
      if (!this.#captionInput || !input.started && !this.#speaking) { this.#captionInput = id; this.#drafts.delete("user"); }
      if (this.#requestedInput !== undefined) this.#discardRequested = true;
      this.#handoffs?.clear();
      this.#queuedInput = this.#queuedInput === undefined ? id : null;
      this.#requestReply();
    } else if (id && id === this.#captionInput && this.#inputs.get(id)?.state === "pending"
      && (type === "conversation.item.input_audio_transcription.delta" || type === "conversation.item.input_audio_transcription.text")) {
      if (type.endsWith(".delta") && typeof event.delta === "string") this.#caption(id, "user", event.delta, true);
      if (type.endsWith(".text") && typeof event.text === "string") this.#caption(id, "user", event.text + (typeof event.stash === "string" ? event.stash : ""), false);
    } else if ((type === "conversation.item.input_audio_transcription.completed" || type === "conversation.item.input_audio_transcription.failed") && id) {
      if (id === this.#captionInput) { this.#drafts.delete("user"); this.#captionInput = undefined; }
      const input = this.#inputs.get(id);
      if (!input || input.state !== "pending") return;
      const text = event.transcript;
      if (type.endsWith(".completed") && typeof text === "string" && text.length <= 32_000 && text.trim()) {
        this.transcript(id, "user", text);
        input.state = "ready";
      } else input.state = "failed";
      this.#handoffs?.flush();
    } else if (type === "response.function_call_arguments.done") {
      if (responseId === this.#response && this.#responseGeneration > this.#silencedThrough) this.#handoffs?.receive(event);
    } else if (responseId && responseId === this.#response && this.#responseGeneration > this.#silencedThrough) {
      if (type === "response.audio.delta" || type === "response.output_audio.delta") {
        if (typeof event.delta !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(event.delta)) throw new Error("realtime_audio");
        const bytes = Buffer.from(event.delta, "base64");
        if (bytes.length % 2 || this.#bytes + bytes.length > 2 * 1024 * 1024) throw new Error("realtime_limit");
        if (bytes.length) {
          const contentIndex = event.content_index ?? 0;
          if ((id !== undefined && (typeof id !== "string" || id.length > 256)) || !Number.isSafeInteger(contentIndex)
            || contentIndex < 0 || contentIndex > 0xffffffff) throw new Error("realtime_audio");
          const key = JSON.stringify([id || null, contentIndex, id ? null : responseId]);
          let item = this.#outputs.get(key);
          if (!item) {
            if (this.#outputs.size >= 2000) throw new Error("realtime_limit");
            item = { response: responseId, generation: this.#responseGeneration, itemId: id ?? "", contentIndex,
              samples: 0, delivered: 0, done: false, reconciled: false };
            this.#outputs.set(key, item);
          }
          if (item.response !== responseId || item.samples + bytes.length / 2 > 0xffffffff) throw new Error("realtime_audio");
          item.samples += bytes.length / 2;
          this.#chunks.push({ item, pcm: bytes }); this.#bytes += bytes.length; this.#wake?.();
        }
      } else if ((type === "response.audio_transcript.delta" || type === "response.output_audio_transcript.delta") && id && typeof event.delta === "string") {
        this.#caption(id, "assistant", event.delta, true);
      } else if ((type === "response.audio_transcript.done" || type === "response.output_audio_transcript.done") && id) {
        const draft = this.#drafts.get("assistant");
        const final = event.transcript ?? (draft?.id === id ? draft.text : undefined);
        if (draft?.id === id) this.#drafts.delete("assistant");
        if (typeof final === "string" && final.trim()) this.transcript(id, "assistant", final);
      }
    }
  }
  input(sequence: bigint, pcm: Uint8Array): boolean {
    this.check();
    if (!pcm.length || pcm.length % 2 || pcm.length > 32000) throw new Error("realtime_audio");
    const digest = createHash("sha256").update(pcm).digest("hex");
    if (sequence === this.#inputSequence && digest === this.#lastInput) return this.#lastInputAccepted;
    if (sequence !== this.#inputSequence + 1n) throw new Error("realtime_sequence");
    if (this.reconnecting || this.#standby || this.recovery && this.#socket?.readyState !== WebSocket.OPEN) {
      this.#inputSequence = sequence; this.#lastInput = digest; this.#lastInputAccepted = false;
      return false;
    }
    let bytes = Buffer.from(pcm);
    if (this.binding.protocol === "openai-realtime") {
      const samples: number[] = this.#lastSample === undefined ? [] : [this.#lastSample];
      for (let i = 0; i < bytes.length; i += 2) samples.push(bytes.readInt16LE(i));
      const output = Buffer.alloc(Math.ceil(samples.length * 1.5) * 2);
      let count = 0, position = this.#resamplePosition;
      while (Math.floor(position / 3) + 1 < samples.length) {
        const index = Math.floor(position / 3), fraction = (position % 3) / 3;
        output.writeInt16LE(Math.round(samples[index]! * (1 - fraction) + samples[index + 1]! * fraction), count++ * 2); position += 2;
      }
      this.#resamplePosition = position - (samples.length - 1) * 3; this.#lastSample = samples.at(-1);
      bytes = output.subarray(0, count * 2);
    }
    if (bytes.length) this.#send({ type: "input_audio_buffer.append", audio: bytes.toString("base64") });
    this.#inputSequence = sequence; this.#lastInput = digest; this.#lastInputAccepted = true; return true;
  }
  async read(sequence: bigint, captureState = CaptureState.UNSPECIFIED): Promise<AudioRead> {
    this.check();
    if (this.#lastRead?.audioSequence === sequence) return this.#lastRead;
    if (this.#reading || sequence !== this.#outputSequence + 1n) throw new Error("realtime_sequence");
    if (captureState !== CaptureState.UNSPECIFIED && this.#captureState !== captureState) {
      if (![CaptureState.LISTENING, CaptureState.MUTED, CaptureState.DICTATION].includes(captureState)) throw new Error("realtime_capture");
      this.#captureState = captureState; this.#wakeStandby(); this.#requestReply();
    }
    this.#reading = true;
    try {
      if (!this.#bytes && !this.#interrupted) await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 350); this.#wake = () => { clearTimeout(timer); resolve(); };
      });
      this.check();
      const item = this.#chunks[0]?.item;
      const pcm = Buffer.alloc(Math.min(this.#bytes, 48_000));
      const position = item?.itemId ? { itemId: item.itemId, contentIndex: item.contentIndex, sampleOffset: item.delivered } : undefined;
      let offset = 0;
      while (offset < pcm.length && this.#chunks[0]?.item === item) {
        const chunk = this.#chunks[0]!, size = Math.min(chunk.pcm.length, pcm.length - offset);
        chunk.pcm.copy(pcm, offset, 0, size); offset += size; this.#bytes -= size;
        if (size === chunk.pcm.length) this.#chunks.shift(); else chunk.pcm = chunk.pcm.subarray(size);
      }
      if (item) item.delivered += offset / 2;
      this.#lastRead = { pcm: pcm.subarray(0, offset), sampleRate: 24_000, audioSequence: sequence, audioInterrupted: this.#interrupted,
        realtimePlayback: position, interruptThroughResponse: this.#interruptThrough };
      this.#lastReadGeneration = item?.generation ?? this.#responseGeneration;
      this.#outputSequence = sequence; this.#interrupted = false; this.#interruptThrough = undefined;
      return this.#lastRead;
    } finally { this.#wake = undefined; this.#reading = false; }
  }
  interrupt(position?: PlaybackPosition, throughResponse?: number): void {
    this.check();
    if (this.reconnecting || this.#standby) return;
    const through = throughResponse ?? this.#responseGeneration;
    if (through > this.#responseGeneration) throw new Error("realtime_sequence");
    if (through === this.#responseGeneration) this.#handoffs?.clear();
    if (this.#response && this.#responseGeneration <= through) {
      const eventId = "cancel_" + randomUUID();
      this.#send({ type: "response.cancel", event_id: eventId });
      if (this.#cancelEvents.size >= 16) this.#cancelEvents.delete(this.#cancelEvents.keys().next().value!);
      this.#cancelEvents.set(this.#response, { eventId, expiresAt: performance.now() + 10_000 });
      this.#response = undefined;
    }
    let afterPlaying = false;
    for (const item of this.#outputs.values()) {
      if (item.generation > through || item.reconciled || !item.itemId) continue;
      const playing = position?.itemId === item.itemId && position.contentIndex === item.contentIndex;
      if (playing) afterPlaying = true;
      if (item.done && item.delivered === item.samples && (!afterPlaying || (playing && position.sampleOffset >= item.samples))) continue;
      if (this.binding.protocol === "openai-realtime") {
        const heard = playing ? Math.min(position.sampleOffset, item.delivered) : 0;
        this.#send({ type: "conversation.item.truncate", item_id: item.itemId, content_index: item.contentIndex, audio_end_ms: Math.floor(heard / 24) });
      } else this.#deleteCompletedItem(item);
      item.reconciled = true;
    }
    this.#dropAudio(through);
    if (throughResponse === undefined) { this.#interrupted = true; this.#wake?.(); }
  }
  #input(id: string) {
    if (typeof id !== "string" || !id || id.length > 256) throw new Error("realtime_input");
    let input = this.#inputs.get(id);
    if (!input) {
      if (this.#inputs.size >= 2000) throw new Error("realtime_limit");
      input = { started: false, committed: false, state: "pending" };
      this.#inputs.set(id, input);
    }
    return input;
  }

  deliverResult(taskId: string, text: string): void {
    this.check();
    this.#pendingResults.set(taskId, text.slice(0, 32_000)); this.#wakeStandby(); this.#requestReply();
  }

  startPreview(text: string): void {
    this.check();
    if (!this.#preview || this.#handoffs || this.recovery || this.#previewResponse !== undefined || !text.trim() || text.length > 512) throw new Error("realtime_preview");
    this.#previewResponse = ""; this.#requestedInput = null;
    this.#send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [
      { type: "input_text", text: "Read this sample aloud exactly as written: " + text }
    ] } });
    this.#send({ type: "response.create" });
  }
  get previewComplete(): boolean { return this.#previewDone && this.#chunks.length === 0; }

  #requestReply(): void {
    if (!this.#ready || this.#socket?.readyState !== WebSocket.OPEN || this.#captureState === CaptureState.DICTATION
      || this.#speaking || this.#wireResponse || this.#requestedInput !== undefined || this.#handoffs?.waiting) return;
    if (this.#queuedInput === undefined && this.#pendingResults.size) {
      for (const [taskId, text] of this.#pendingResults) {
        this.#send({ type: "conversation.item.create", item: { type: "message", role: "system", content: [
          { type: "input_text", text: JSON.stringify({ taskResult: { taskId, text } }) }
        ] } });
        this.#pendingResults.delete(taskId);
      }
      this.#continuation = true;
    }
    if (this.binding.protocol === "glm-realtime") {
      if (this.#queuedInput === undefined && !this.#continuation) return;
    } else if (!this.#continuation || this.#queuedInput !== undefined) return;
    this.#requestedInput = this.#queuedInput ?? null;
    this.#queuedInput = undefined; this.#continuation = false;
    this.#send({ type: "response.create" });
  }
  #deleteCompletedItem(item: OutputItem): void {
    if (this.binding.protocol === "openai-realtime" || !item.done || this.#deletedItems.has(item.itemId)) return;
    this.#send({ type: "conversation.item.delete", item_id: item.itemId });
    this.#deletedItems.add(item.itemId);
  }
  #dropAudio(through: number): void {
    if (through >= this.#responseGeneration) this.#drafts.delete("assistant");
    this.#silencedThrough = Math.max(this.#silencedThrough, through);
    this.#chunks = this.#chunks.filter(chunk => chunk.item.generation > through);
    this.#bytes = this.#chunks.reduce((total, chunk) => total + chunk.pcm.length, 0);
    if (this.#outputSequence > 0n && this.#lastReadGeneration <= through) {
      this.#lastRead = { pcm: new Uint8Array(), sampleRate: 24_000, audioSequence: this.#outputSequence, audioInterrupted: true,
        interruptThroughResponse: Math.max(through, this.#interruptThrough ?? 0) };
    }
  }
  check(): void { this.assertCurrent(); if ((!this.#ready && !this.reconnecting && !this.#standby) || this.#closed || this.#lifetime.signal.aborted) throw new Error("realtime_unavailable"); }
  close(): void {
    if (this.#closed || this.#lifetime.signal.aborted) return;
    this.#closed = true;
    const socket = this.#socket;
    const wire = this.#wire;
    this.#socket = undefined;
    this.#wire = undefined;
    this.#ready = false;
    this.#drafts.clear(); this.#captionInput = undefined;
    this.#reconnecting = this.#standby = false; this.#pendingResults.clear();
    this.#wake?.(); this.#chunks = []; this.#bytes = 0; this.#lastRead = undefined;
    this.#handoffs?.clear(); this.#outputs.clear(); this.#deletedItems.clear(); this.#inputs.clear(); this.#responses.clear();
    this.#cancelEvents.clear();
    const abortTransports = () => {
      this.#lifetime.abort();
      wire?.abort();
    };
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      abortTransports();
      try { socket?.close(); } catch { /* The connection already closed. */ }
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      socket.removeEventListener("close", finish);
      abortTransports();
    };
    const timer = setTimeout(finish, NORMAL_CLOSE_TIMEOUT_MS);
    timer.unref();
    socket.addEventListener("close", finish, { once: true });
    try {
      socket.close(1000);
    } catch {
      finish();
    }
  }
}
