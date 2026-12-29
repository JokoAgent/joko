type RecordingAudioSource = "microphone" | "system";

export class RecordingAudioError extends Error {
  constructor(readonly source: RecordingAudioSource) {
    super(source === "microphone" ? "Microphone is unavailable." : "System audio is unavailable.");
  }
}

/** The encoder keeps a stable audio track across pauses. Each capture interval
 * owns fresh device tracks, all of which are stopped before leaving it. */
export class RecordingInputs {
  private interval: AbortController | undefined;
  private readonly inputs = new Set<MediaStreamTrack>();
  private readonly nodes = new Set<MediaStreamAudioSourceNode>();
  private context: AudioContext | undefined;
  private mix: MediaStreamAudioDestinationNode | undefined;
  private closed = false;
  private monitorReady = false;
  private failedSource: RecordingAudioSource | undefined;

  constructor(private readonly video: HTMLVideoElement, private readonly options: {
    microphone: boolean;
    systemAudio: boolean;
    readSystemAudio?: (grant: string) => Promise<Uint8Array>;
    interrupted: (source?: RecordingAudioSource) => void;
  }) {}

  get audio() { return this.mix?.stream.getAudioTracks()[0]; }

  async open(systemAudioToken?: string) {
    if (this.closed || this.interval) throw new Error("Recording input is unavailable.");
    const read = this.options.readSystemAudio;
    if (read && (!this.options.systemAudio || !systemAudioToken) || !read && systemAudioToken !== undefined) {
      throw new RecordingAudioError("system");
    }
    const interval = this.interval = new AbortController();
    const { signal } = interval;
    const own = (stream: MediaStream, source: RecordingAudioSource) => {
      if (signal.aborted) {
        for (const track of stream.getTracks()) track.stop();
        signal.throwIfAborted();
      }
      for (const track of stream.getTracks()) {
        this.inputs.add(track);
        const audio = stream.getAudioTracks().includes(track);
        track.addEventListener("ended", () => {
          if (audio) this.failedSource = source;
          this.options.interrupted(audio ? source : undefined);
        }, { once: true, signal });
      }
      return stream;
    };
    const connect = (stream: MediaStream) => {
      const track = stream.getAudioTracks().find(item => item.readyState === "live");
      if (!track) throw new Error("The requested recording audio is unavailable.");
      const context = this.context ??= new AudioContext();
      const mix = this.mix ??= context.createMediaStreamDestination();
      const node = context.createMediaStreamSource(new MediaStream([track]));
      this.nodes.add(node);
      node.connect(mix);
    };

    let deadline: number | undefined;
    try {
      const display = own(await navigator.mediaDevices.getDisplayMedia({ video: true, audio: this.options.systemAudio && !read }), "system");
      if (!display.getVideoTracks().some(track => track.readyState === "live")) throw new Error("The selected display is unavailable.");
      try {
        if (read && systemAudioToken) await this.connectMonitor(() => read(systemAudioToken), signal);
        else if (this.options.systemAudio) connect(display);
      } catch {
        signal.throwIfAborted();
        throw new RecordingAudioError("system");
      }
      signal.throwIfAborted();
      if (this.options.microphone) {
        try {
          connect(own(await navigator.mediaDevices.getUserMedia({ audio: true, video: false }), "microphone"));
        } catch {
          signal.throwIfAborted();
          throw new RecordingAudioError("microphone");
        }
      }
      this.video.srcObject = display;
      await Promise.race([
        Promise.all([this.video.play(), this.context?.resume()]),
        new Promise<never>((_, reject) => {
          deadline = window.setTimeout(() => reject(new Error("Timed out opening the selected recording inputs.")), 6_000);
        })
      ]);
      signal.throwIfAborted();
      this.check();
    } catch (error) {
      if (this.interval === interval) this.release();
      throw error;
    } finally { window.clearTimeout(deadline); }
  }

  // PipeWire delivers bounded 48 kHz float stereo, interleaved by frame. Only
  // the encoder destination hears these samples. No local playback is created.
  private connectMonitor(read: () => Promise<Uint8Array>, signal: AbortSignal) {
    const context = this.context ??= new AudioContext({ sampleRate: 48_000, latencyHint: "interactive" });
    const mix = this.mix ??= context.createMediaStreamDestination();
    return new Promise<void>((resolve, reject) => {
      const queued = new Set<AudioBufferSourceNode>();
      let retired = false, next = 0, timer: number | undefined, deadline: number | undefined;
      const drain = () => {
        for (const source of queued) { source.stop(); source.disconnect(); }
        queued.clear();
      };
      const stop = () => {
        if (retired) return;
        retired = true;
        const started = this.monitorReady;
        this.monitorReady = false;
        window.clearTimeout(timer); window.clearTimeout(deadline);
        signal.removeEventListener("abort", stop);
        drain();
        if (!started) reject(new Error("System audio is unavailable."));
        else if (!signal.aborted) this.options.interrupted("system");
      };
      const waitForSamples = () => {
        window.clearTimeout(deadline);
        deadline = window.setTimeout(stop, 3_000);
      };
      const poll = async () => {
        if (retired) return;
        try {
          const bytes = await read();
          if (retired) return;
          if (!(bytes instanceof Uint8Array) || bytes.byteLength > 38_400 || bytes.byteLength % 8 !== 0) return stop();
          if (bytes.length) {
            const frames = bytes.byteLength / 8;
            const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const buffer = context.createBuffer(2, frames, 48_000);
            for (let channel = 0; channel < 2; channel++) {
              const samples = buffer.getChannelData(channel);
              for (let i = 0; i < frames; i++) {
                const value = data.getFloat32(i * 8 + channel * 4, true);
                samples[i] = Number.isFinite(value) ? Math.min(1, Math.max(-1, value)) : 0;
              }
            }
            if (next > context.currentTime + 0.15) { drain(); next = 0; }
            const source = context.createBufferSource();
            source.buffer = buffer;
            source.connect(mix);
            source.onended = () => { queued.delete(source); source.disconnect(); };
            next = Math.max(context.currentTime + 0.02, next);
            source.start(next);
            queued.add(source);
            next += frames / 48_000;
            waitForSamples();
            if (!this.monitorReady) { this.monitorReady = true; resolve(); }
          }
          timer = window.setTimeout(() => { void poll(); }, 20);
        } catch { stop(); }
      };
      signal.addEventListener("abort", stop, { once: true });
      waitForSamples();
      void poll();
    });
  }

  check() {
    if (this.failedSource) throw new RecordingAudioError(this.failedSource);
    if (this.interval && this.options.readSystemAudio && !this.monitorReady) throw new RecordingAudioError("system");
    if (!this.interval || [...this.inputs].some(track => track.readyState !== "live")) throw new Error("Recording input ended.");
  }

  release() {
    this.interval?.abort();
    this.interval = undefined;
    this.failedSource = undefined;
    for (const track of this.inputs) track.stop();
    this.inputs.clear();
    for (const node of this.nodes) node.disconnect();
    this.nodes.clear();
    this.video.srcObject = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.release();
    this.audio?.stop();
    void this.context?.close().catch(() => undefined);
  }
}
