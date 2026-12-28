/** The encoder keeps a stable audio track across pauses. Each capture interval
 * owns fresh device tracks, all of which are stopped before leaving it. */
export class RecordingInputs {
  private interval: AbortController | undefined;
  private readonly inputs = new Set<MediaStreamTrack>();
  private readonly nodes = new Set<MediaStreamAudioSourceNode>();
  private context: AudioContext | undefined;
  private mix: MediaStreamAudioDestinationNode | undefined;
  private closed = false;

  constructor(private readonly video: HTMLVideoElement, private readonly options: {
    microphone: boolean;
    systemAudio: boolean;
    interrupted: () => void;
  }) {}

  get audio() { return this.mix?.stream.getAudioTracks()[0]; }

  async open() {
    if (this.closed || this.interval) throw new Error("Recording input is unavailable.");
    const interval = this.interval = new AbortController();
    const { signal } = interval;
    const own = (stream: MediaStream) => {
      if (signal.aborted) {
        for (const track of stream.getTracks()) track.stop();
        signal.throwIfAborted();
      }
      for (const track of stream.getTracks()) {
        this.inputs.add(track);
        track.addEventListener("ended", this.options.interrupted, { once: true, signal });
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
      const display = own(await navigator.mediaDevices.getDisplayMedia({ video: true, audio: this.options.systemAudio }));
      if (!display.getVideoTracks().some(track => track.readyState === "live")) throw new Error("The selected display is unavailable.");
      if (this.options.systemAudio) connect(display);
      if (this.options.microphone) connect(own(await navigator.mediaDevices.getUserMedia({ audio: true, video: false })));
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

  check() {
    if (!this.interval || [...this.inputs].some(track => track.readyState !== "live")) throw new Error("Recording input ended.");
  }

  release() {
    this.interval?.abort();
    this.interval = undefined;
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
