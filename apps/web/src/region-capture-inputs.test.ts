import { afterEach, expect, it, vi } from "vitest";
import { RecordingInputs } from "./region-capture-inputs.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function track() {
  const item = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn(() => { item.readyState = "ended"; }) });
  return item;
}

function source() {
  const screen = track(), system = track(), mic = track();
  const stream = {
    getVideoTracks: () => [screen], getAudioTracks: () => [system], getTracks: () => [screen, system]
  };
  const microphone = { getTracks: () => [mic], getAudioTracks: () => [mic] };
  return { screen, system, mic, stream, microphone };
}

function linuxRecording() {
  vi.useFakeTimers();
  const video = { play: async () => {}, srcObject: null } as unknown as HTMLVideoElement;
  const mixed = track(), microphone = track(), screen = track();
  const interrupted = vi.fn(), start = vi.fn(), stop = vi.fn(), disconnect = vi.fn(), connect = vi.fn();
  const channels = [new Float32Array(2), new Float32Array(2)];
  const readSystemAudio = vi.fn(async (_token: string): Promise<Uint8Array> =>
    new Uint8Array(new Float32Array([0.75, -0.5, 2, NaN]).buffer));
  const getDisplayMedia = vi.fn(async () => ({ getVideoTracks: () => [screen], getAudioTracks: () => [], getTracks: () => [screen] }));
  const getUserMedia = vi.fn(async () => ({ getAudioTracks: () => [microphone], getTracks: () => [microphone] }));
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia, getUserMedia } });
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("AudioContext", class {
    currentTime = 0;
    createMediaStreamDestination() { return { stream: { getAudioTracks: () => [mixed] } }; }
    createMediaStreamSource() { return { connect, disconnect }; }
    createBufferSource() { return { connect, disconnect, start, stop }; }
    createBuffer(count: number, size: number, rate: number) {
      expect([count, size, rate]).toEqual([2, 2, 48_000]);
      return { getChannelData: (channel: number) => channels[channel]! };
    }
    async resume() {}
    async close() {}
  });
  const inputs = new RecordingInputs(video, { microphone: true, systemAudio: true, interrupted, readSystemAudio });
  return { inputs, getDisplayMedia, getUserMedia, readSystemAudio, mixed, screen, microphone, start, stop, connect, channels, interrupted };
}

it("mixes stereo monitor frames and the microphone without a Chromium loopback or late audio after pause", async () => {
  const f = linuxRecording();
  await f.inputs.open("original");
  expect(f.getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false });
  expect(f.getUserMedia).toHaveBeenCalledOnce();
  expect(f.readSystemAudio).toHaveBeenCalledWith("original");
  expect(f.inputs.audio).toBe(f.mixed);
  expect([...f.channels[0]!]).toEqual([0.75, 1]);
  expect([...f.channels[1]!]).toEqual([-0.5, 0]);
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.connect).toHaveBeenCalledTimes(2);
  let deliver!: (bytes: Uint8Array) => void;
  f.readSystemAudio.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  await vi.advanceTimersByTimeAsync(25);
  f.inputs.release();
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.microphone.stop).toHaveBeenCalledOnce();
  expect(f.mixed.stop).not.toHaveBeenCalled();
  deliver(new Uint8Array(16));
  await vi.advanceTimersByTimeAsync(3_500);
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.interrupted).not.toHaveBeenCalled();
  f.inputs.close();
  expect(f.mixed.stop).toHaveBeenCalledOnce();
});

it.each(["malformed", "oversize", "timeout", "denied", "no grant"])("never starts silent after a %s monitor read", async fault => {
  const f = linuxRecording();
  if (fault === "denied") f.readSystemAudio.mockRejectedValue(new Error("denied"));
  else f.readSystemAudio.mockResolvedValue(new Uint8Array(fault === "timeout" ? 0 : fault === "oversize" ? 38_408 : 7));
  const refused = expect(f.inputs.open(fault === "no grant" ? undefined : "original")).rejects.toMatchObject({ source: "system" });
  await vi.advanceTimersByTimeAsync(4_000);
  await refused;
  expect(f.start).not.toHaveBeenCalled();
  if (fault === "no grant") expect(f.readSystemAudio).not.toHaveBeenCalled();
  else expect(f.screen.stop).toHaveBeenCalledOnce();
  f.inputs.close();
});

it("interrupts a live recording once if its owner cannot read any more monitor samples", async () => {
  const f = linuxRecording();
  await f.inputs.open("original");
  f.readSystemAudio.mockResolvedValue(new Uint8Array());
  await vi.advanceTimersByTimeAsync(4_000);
  expect(f.interrupted).toHaveBeenCalledExactlyOnceWith("system");
  expect(() => f.inputs.check()).toThrow("System audio is unavailable.");
  f.inputs.close();
});

it("keeps the original mix on a denied monitor restart and admits only the next interval", async () => {
  const f = linuxRecording();
  await f.inputs.open("original");
  let delayed!: (bytes: Uint8Array) => void;
  f.readSystemAudio.mockImplementationOnce(() => new Promise(resolve => { delayed = resolve; }));
  await vi.advanceTimersByTimeAsync(25);
  f.inputs.release();
  const denied = track(), next = track(), mic = track();
  for (const screen of [denied, next]) {
    f.getDisplayMedia.mockResolvedValueOnce({ getVideoTracks: () => [screen], getAudioTracks: () => [], getTracks: () => [screen] });
  }
  f.getUserMedia.mockResolvedValueOnce({ getAudioTracks: () => [mic], getTracks: () => [mic] });
  f.readSystemAudio.mockRejectedValueOnce(new Error("private diagnostic"));
  await expect(f.inputs.open("denied")).rejects.toMatchObject({ source: "system", message: "System audio is unavailable." });
  expect(denied.stop).toHaveBeenCalledOnce();
  expect(f.getUserMedia).toHaveBeenCalledOnce();
  expect(f.inputs.audio).toBe(f.mixed);
  await f.inputs.open("fresh");
  delayed(new Uint8Array(16));
  await vi.advanceTimersByTimeAsync(1);
  expect(f.readSystemAudio.mock.calls.map(args => args[0])).toEqual(["original", "original", "denied", "fresh"]);
  expect(f.inputs.audio).toBe(f.mixed);
  expect(f.start).toHaveBeenCalledTimes(2);
  expect([...f.channels[0]!]).toEqual([0.75, 1]);
  expect(f.interrupted).not.toHaveBeenCalled();
  f.inputs.check();
  f.inputs.close();
  expect([next, mic, f.mixed].every(item => item.readyState === "ended")).toBe(true);
});

it("releases a microphone delivered after the original capture has closed", async () => {
  const video = { srcObject: null } as HTMLVideoElement;
  const { screen, stream, microphone, mic } = source();
  let resolve!: (value: typeof microphone) => void;
  const request = new Promise<typeof microphone>(accept => { resolve = accept; });
  const getUserMedia = vi.fn(() => request);
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: () => stream, getUserMedia } });
  const inputs = new RecordingInputs(video, { microphone: true, systemAudio: false, interrupted: vi.fn() });
  const opening = inputs.open();
  await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
  inputs.close();
  resolve(microphone);
  await expect(opening).rejects.toThrow();
  expect(screen.stop).toHaveBeenCalledOnce();
  expect(mic.stop).toHaveBeenCalledOnce();
  expect(video.srcObject).toBeNull();
  await expect(inputs.open()).rejects.toThrow();
});

it("keeps the encoder track, releases both audio devices, and drops late interruption events across a retry", async () => {
  const video = { play: async () => {}, srcObject: null } as unknown as HTMLVideoElement;
  const a = source(), b = source(), c = source(), mixed = track();
  const interrupted = vi.fn();
  const getDisplayMedia = vi.fn().mockResolvedValueOnce(a.stream).mockResolvedValueOnce(b.stream).mockResolvedValueOnce(c.stream);
  const getUserMedia = vi.fn().mockResolvedValueOnce(a.microphone).mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(c.microphone);
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia, getUserMedia } });
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("AudioContext", class {
    createMediaStreamDestination() { return { stream: { getAudioTracks: () => [mixed] } }; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    async resume() {}
    async close() {}
  });
  const inputs = new RecordingInputs(video, { microphone: true, systemAudio: true, interrupted });
  await inputs.open();
  expect(inputs.audio).toBe(mixed);
  inputs.release();
  expect([a.screen, a.system, a.mic].every(t => t.readyState === "ended")).toBe(true);
  await expect(inputs.open()).rejects.toMatchObject({ source: "microphone", message: "Microphone is unavailable." });
  expect(b.screen.readyState).toBe("ended");
  expect(b.system.readyState).toBe("ended");
  await inputs.open();
  expect(inputs.audio).toBe(mixed);
  expect(mixed.readyState).toBe("live");
  a.mic.dispatchEvent(new Event("ended"));
  expect(interrupted).not.toHaveBeenCalled();
  c.mic.dispatchEvent(new Event("ended"));
  expect(interrupted).toHaveBeenCalledExactlyOnceWith("microphone");
  inputs.close();
  expect([c.screen, c.system, c.mic, mixed].every(t => t.readyState === "ended")).toBe(true);
});
