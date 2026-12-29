import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect } from "vitest";

const command = promisify(execFile);
const sink = "joko-recording-lab";

interface AudioLab {
  readonly runtime: string;
  play(hz: 500 | 1000): Promise<void>;
  monitors(): Promise<number[]>;
}

interface PipeWireObject {
  readonly type: string;
  readonly info?: { readonly state?: string; readonly props?: Record<string, unknown> };
}

// Only a private PipeWire server and its single virtual sink may be sampled.
// The test has no microphone source and never plays through the host's default output.
export async function withX11AudioLab(check: (lab: AudioLab) => Promise<void>): Promise<void> {
  if (process.platform !== "linux" || process.env.GITHUB_ACTIONS !== "true"
    || process.env.JOKO_DESKTOP_CI_XVFB !== "1" || !process.env.DBUS_SESSION_BUS_ADDRESS) {
    throw new Error("Recording requires the private Linux GUI session.");
  }
  const runtime = await mkdtemp(join(tmpdir(), "joko-x11-audio-"));
  const env = { ...process.env, PIPEWIRE_RUNTIME_DIR: runtime, PIPEWIRE_REMOTE: "pipewire-0",
    XDG_CONFIG_HOME: runtime, XDG_STATE_HOME: runtime };
  const cleanups: (() => Promise<void>)[] = [];
  const launch = (file: string, args: string[] = []) => {
    const child = spawn(file, args, { env, stdio: "ignore", timeout: 150_000 });
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    child.on("error", () => { /* Readiness is checked against the live graph. */ });
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    };
    cleanups.push(stop);
    return stop;
  };
  const nodes = async () => {
    const { stdout } = await command("/usr/bin/pw-dump", [], { env, timeout: 3_000, maxBuffer: 4 * 1024 * 1024 });
    const graph = JSON.parse(stdout) as PipeWireObject[];
    return graph.filter(item => item.type === "PipeWire:Interface:Node").map(item => item.info!);
  };
  const monitors = async () => {
    const graph = await nodes();
    expect(graph.filter(node => node.props?.["media.class"] === "Audio/Sink")
      .map(node => node.props?.["node.name"])).toEqual([sink]);
    expect(graph.some(node => node.props?.["media.class"] === "Audio/Source")).toBe(false);
    return graph.filter(node => node.props?.["media.class"] === "Stream/Input/Audio").map(node => {
      expect(node.props?.["node.name"]).toBe("joko-desktop-audio");
      expect(String(node.props?.["stream.capture.sink"])).toBe("true");
      expect(node.state).toBe("running");
      const serial = Number(node.props?.["object.serial"]);
      expect(serial).toBeGreaterThan(0);
      return serial;
    });
  };
  try {
    const config = join(runtime, "pipewire", "pipewire.conf.d");
    await mkdir(config, { recursive: true });
    await writeFile(join(config, "90-recording.conf"), `context.objects = [
      { factory = adapter args = {
          factory.name = support.null-audio-sink
          node.name = ${sink}
          media.class = Audio/Sink
          audio.position = [ FL FR ]
      } }
    ]`);
    launch("/usr/bin/pipewire");
    await expect.poll(async () => (await nodes()).some(node => node.props?.["node.name"] === sink),
      { timeout: 10_000 }).toBe(true);
    launch("/usr/bin/wireplumber");
    let stop: (() => Promise<void>) | undefined;
    const play = async (hz: 500 | 1000) => {
      await stop?.();
      const path = join(runtime, `probe-${hz}.wav`);
      await command("/usr/bin/ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
        `sine=frequency=${hz}:sample_rate=48000:duration=45`, "-ac", "2", path], { timeout: 5_000 });
      stop = launch("/usr/bin/pw-play", ["--target=" + sink, path]);
      await expect.poll(async () => (await nodes()).filter(node => node.props?.["media.class"] === "Stream/Output/Audio")
        .map(node => node.state), { timeout: 10_000 }).toEqual(["running"]);
    };
    await check({ runtime, play, monitors });
  } finally {
    for (const stop of cleanups.reverse()) await stop();
    await rm(runtime, { recursive: true, force: true });
  }
}

export async function verifyRecordingAudio(path: string, enabled: boolean) {
  const { stdout } = await command("/usr/bin/ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries",
    "stream=codec_name", "-of", "json", path], { timeout: 5_000 });
  expect(JSON.parse(stdout).streams).toEqual(enabled ? [{ codec_name: "opus" }] : []);
  if (!enabled) return;
  const { stdout: samples } = await command("/usr/bin/ffmpeg", ["-v", "error", "-i", path, "-map", "0:a:0",
    "-ar", "8000", "-ac", "1", "-f", "s16le", "pipe:1"], { timeout: 5_000, encoding: "buffer" });
  expect(samples.length).toBeGreaterThan(2 * 8000 * 2);
  // Inspect independent 50 ms blocks. A silent track or stale samples from
  // before the pause cannot satisfy both frequency checks.
  function matches(start: number, hz: 500 | 1000) {
    let count = 0;
    for (let offset = start; offset < start + 16_000; offset += 800) {
      let x = 0, y = 0;
      for (let i = 0; i < 400; i++) {
        const sample = samples.readInt16LE(offset + 2 * i) / 32768;
        const phase = i * 2 * Math.PI * hz / 8000;
        x += sample * Math.cos(phase);
        y += sample * Math.sin(phase);
      }
      if (Math.hypot(x, y) / 200 > 0.02) count++;
    }
    return count;
  }
  expect(matches(0, 500)).toBeGreaterThan(8);
  expect(matches(samples.length - 16_000, 1000)).toBeGreaterThan(8);
}
