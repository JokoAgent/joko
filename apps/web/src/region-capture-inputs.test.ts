import { afterEach, expect, it, vi } from "vitest";
import { RecordingInputs } from "./region-capture-inputs.js";

afterEach(() => vi.unstubAllGlobals());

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
  await expect(inputs.open()).rejects.toThrow("denied");
  expect(b.screen.readyState).toBe("ended");
  expect(b.system.readyState).toBe("ended");
  await inputs.open();
  expect(inputs.audio).toBe(mixed);
  expect(mixed.readyState).toBe("live");
  a.mic.dispatchEvent(new Event("ended"));
  expect(interrupted).not.toHaveBeenCalled();
  c.mic.dispatchEvent(new Event("ended"));
  expect(interrupted).toHaveBeenCalledOnce();
  inputs.close();
  expect([c.screen, c.system, c.mic, mixed].every(t => t.readyState === "ended")).toBe(true);
});
