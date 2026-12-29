import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { CarPlayTaskSchema, type CarPlayTask, ControlDesktopVoiceConversationResponseSchema as Reply, DesktopVoiceCallRecordSchema, DesktopVoiceConversationAction as Action,
  type ControlDesktopVoiceConversationRequest as Request } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { MobilePartnerVoice, type MobilePartnerVoiceTransport, type PartnerAudio } from "./mobile-partner-voice";
import { watchCaptions } from "./watch-voice/captions";
import { MobilePartnerCarPlay } from "./mobile-partner-carplay";
import type { CarPlayBinding } from "./mobile-carplay-native";
import { mobileVoiceExitIntent } from "./mobile-partner-voice-exit";

type Fields = MessageInitShape<typeof Reply>;
const partner = { id: "ada", name: "Ada", sessionId: "task", generation: 3n };
const realtime = { backendId: "pi", providerId: "provider", modelId: "realtime", protocol: "openai-realtime", voice: "marin" };
function fixture() {
  let next = 0, send!: (pcm: Uint8Array) => void, deliver!: (fields: Fields) => void;
  const call = { callId: "id-1", sessionId: "task", sessionGeneration: 3n,
    handoffs: [] as { id: string; inputId: string; state: string; text: string }[], turns: [] as { id: string; role: string; text: string; complete: boolean }[] };
  const audio = { permission: vi.fn<PartnerAudio["permission"]>(async () => true), start: vi.fn<PartnerAudio["start"]>(async (_id, _car, onAudio) => { send = onAudio; }),
    stop: vi.fn(async () => {}), play: vi.fn<PartnerAudio["play"]>(async () => "queued"), mute: vi.fn(async () => {}), background: vi.fn(async () => {}),
    interrupt: vi.fn(async () => ({ itemId: "output", contentIndex: 1, sampleOffset: 480 })) } satisfies PartnerAudio;
  const control = vi.fn<MobilePartnerVoiceTransport["control"]>(async (_target, request, signal) => {
    if (request.action === Action.REALTIME_READ) return new Promise((resolve, reject) => {
      const cancel = () => reject(new Error("aborted")); signal?.addEventListener("abort", cancel, { once: true });
      deliver = fields => { signal?.removeEventListener("abort", cancel); resolve(create(Reply, {
        sampleRate: 24_000, audioSequence: request.audioSequence, ...fields })); };
    });
    if (request.action === Action.REALTIME_INPUT) return create(Reply, { accepted: true, audioSequence: request.audioSequence });
    return create(Reply, { preference: { revision: 4n, realtime }, realtimeModels: [{ ...realtime, displayName: "Duplex" }], call });
  });
  const port: MobilePartnerVoiceTransport = { ownerKey: "profile/phone", assertCurrent: vi.fn(), list: async () => [partner],
    newId: () => "id-" + ++next, control };
  const voice = new MobilePartnerVoice(audio);
  const requests = (action: Action): Request[] => control.mock.calls.map(args => args[1]).filter(item => item.action === action);
  return { voice, audio, call, port, control, requests, send: (bytes: Uint8Array) => send(bytes), read: (fields: Fields) => deliver(fields) };
}
async function carScene(roster: "ready" | "noCompanions" | "connectionFailed" = "ready") {
  const f = fixture();
  const task = create(CarPlayTaskSchema, { sessionId: "original-local-task", sessionGeneration: 6n, revision: 3n, title: "Short title" });
  const listeners = new Map<string, (event: any) => void>();
  let scope = "", push!: (tasks: readonly CarPlayTask[]) => void, releases = 0;
  let latest = [task] as readonly CarPlayTask[];
  const read = vi.fn(async (_item: CarPlayTask, _signal: AbortSignal) => "Ready to review.");
  const port: MobilePartnerVoiceTransport = {
    ...f.port,
    list: async () => {
      if (roster === "connectionFailed") throw new Error("Offline");
      return roster === "noCompanions" ? [] : [{ ...partner, hostName: "Computer", hostOnline: true }];
    },
    async *watchCarPlayTasks(signal) {
      try {
        yield latest;
        while (!signal.aborted) {
          const next = await new Promise<readonly CarPlayTask[]>(resolve => {
            const stop = () => resolve([]);
            signal.addEventListener("abort", stop, { once: true });
            push = rows => { signal.removeEventListener("abort", stop); latest = rows; resolve(rows); };
          });
          if (!signal.aborted) yield next;
        }
      } finally { releases++; }
    },
    readCarPlayConclusion: read,
  };
  const native = {
    enabled: true, attach: vi.fn(async (id: string) => { scope = id; }), detach: vi.fn(async () => {}),
    markReady: vi.fn(async () => {}), prepareConnectionCredentials: async () => true,
    getConnection: async () => ({ connected: true, active: true }), microphoneGranted: vi.fn(async () => true),
    configure: vi.fn<CarPlayBinding["configure"]>(async () => {}), update: vi.fn<CarPlayBinding["update"]>(async () => {}),
    setRecent: vi.fn<CarPlayBinding["setRecent"]>(async () => {}), setMuted: vi.fn(async () => {}),
    speak: vi.fn<CarPlayBinding["speak"]>(async () => true), stopReading: vi.fn(async () => {}),
    setTranscript: vi.fn(() => { throw new Error("No content on the car scene"); }),
    addListener: (name: string, callback: (event: any) => void) => { listeners.set(name, callback); return { remove: () => listeners.delete(name) }; },
  };
  const bridge = new MobilePartnerCarPlay(native as CarPlayBinding, f.voice, async () => port, () => false, "scene");
  await bridge.mount();
  await vi.waitFor(() => {
    expect(native.update).toHaveBeenLastCalledWith(scope, roster === "ready" ? "ready" : "unavailable");
    expect(native.configure.mock.calls.at(-1)?.[3]).toBe(roster === "ready" ? "" : roster);
    expect(native.setRecent).toHaveBeenCalledOnce();
  });
  const rows = () => native.setRecent.mock.calls.at(-1)![1];
  const id = rows()[0]!.id;
  return { ...f, task, bridge, native, rows, id, read, deliver: f.read, scope: () => scope, releases: () => releases,
    sendTasks: (...tasks: CarPlayTask[]) => push(tasks),
    scene: (connected: boolean, active = connected) => listeners.get("connection")?.({ connected, active }),
    command: (action: string, owner = scope) => listeners.get("command")?.({ action, scope: owner }) };
}

describe("paired car task scene", () => {
  it.each(["ready", "noCompanions", "connectionFailed"] as const)(
    "restores the original %s roster after a successful read supersedes a missing result",
    async roster => {
      const f = await carScene(roster);
      try {
        f.read.mockResolvedValueOnce("");
        f.command("read:" + f.id);
        await vi.waitFor(() => expect(f.native.configure.mock.calls.at(-1)?.[3]).toBe("noResult"));
        f.command("read:" + f.id);
        await vi.waitFor(() => expect(f.native.speak).toHaveBeenCalledOnce());
        f.command("readFinished:" + f.native.speak.mock.calls[0]![2]);
        await vi.waitFor(() => expect(f.native.update).toHaveBeenLastCalledWith(f.scope(), roster === "ready" ? "ready" : "unavailable"));
        expect(f.native.configure.mock.calls.at(-1)?.[3]).toBe(roster === "ready" ? "" : roster);
        expect(f.native.microphoneGranted).not.toHaveBeenCalled();
        expect(f.requests(Action.START)).toHaveLength(0);
      } finally { f.bridge.dispose(); }
    }
  );

  it("only sends compact rows and speaks on demand without microphone, draft, handoff or transcript", async () => {
    const f = await carScene();
    try {
      expect(f.rows()).toEqual([{ id: f.id, status: "task", title: f.task.title }]);
      expect(f.id).not.toContain(f.task.sessionId);
      expect(f.native.configure.mock.calls.at(-1)?.[1]).toEqual([{ id: "ada", name: "Ada", hostOnline: "1", hostName: "Computer" }]);
      expect(f.read).not.toHaveBeenCalled();
      f.command("read:" + f.id, "old"); f.command("read:invalid"); f.command("read:" + f.id); f.command("read:" + f.id);
      await vi.waitFor(() => expect(f.native.speak).toHaveBeenCalledOnce());
      const [scope, row, first, text] = f.native.speak.mock.calls[0]!;
      expect(row).toBe(f.id);
      expect(scope).toBe(f.scope()); expect(text).toBe("Ready to review.");
      expect(f.read).toHaveBeenCalledExactlyOnceWith(f.task, expect.any(AbortSignal));
      f.command("readFinished:" + first); f.command("read:" + f.id);
      await vi.waitFor(() => expect(f.native.speak).toHaveBeenCalledTimes(2));
      const second = f.native.speak.mock.calls[1]![2];
      expect(second).not.toBe(first);
      f.command("readFinished:" + first);
      f.command("start"); f.command("cancel");
      expect(f.native.stopReading).toHaveBeenCalledExactlyOnceWith(scope, row, second);
      expect(f.native.microphoneGranted).not.toHaveBeenCalled(); expect(f.audio.permission).not.toHaveBeenCalled();
      expect(f.native.setTranscript).not.toHaveBeenCalled();
    } finally { f.bridge.dispose(); }
  });

  it("rejects older results on an approval, disconnect or phone call and releases the subscription exactly once", async () => {
    const f = await carScene();
    try {
      let resolve!: (value: string) => void;
      f.read.mockImplementationOnce(() => new Promise(yes => { resolve = yes; }));
      f.command("read:" + f.id);
      await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce());
      f.sendTasks({ ...f.task, phoneOnly: true });
      await vi.waitFor(() => expect(f.rows()[0]?.status).toBe("phoneOnly"));
      expect(f.read.mock.calls[0]![1].aborted).toBe(true);
      resolve("Too late.");
      f.command("read:" + f.id); f.command("resume:" + f.id);
      f.sendTasks(f.task);
      await vi.waitFor(() => expect(f.rows()[0]?.status).toBe("task"));
      expect(f.native.speak).not.toHaveBeenCalled();
      expect(f.native.microphoneGranted).not.toHaveBeenCalled();
      f.read.mockImplementationOnce(() => new Promise(yes => { resolve = yes; }));
      const old = f.scope();
      f.command("read:" + f.id);
      await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(2));
      f.scene(false); f.scene(true);
      await vi.waitFor(() => expect(f.rows()[0]?.status).toBe("task"));
      expect(f.scope()).not.toBe(old);
      expect(f.releases()).toBe(1);
      const current = f.rows()[0]!.id;
      f.command("read:" + current, old);
      resolve("Wrong scene.");
      await Promise.resolve();
      expect(f.native.speak).not.toHaveBeenCalled();
      f.command("read:" + current);
      await vi.waitFor(() => expect(f.native.speak).toHaveBeenCalledOnce());
      await f.voice.prepare(f.port, partner);
      expect(f.native.stopReading).toHaveBeenLastCalledWith(f.scope(), current, f.native.speak.mock.calls[0]![2]);
      await f.voice.start();
      f.command("readFinished:" + f.native.speak.mock.calls[0]![2]);
      expect(f.voice.active).toBe(true);
      expect(f.native.setTranscript).not.toHaveBeenCalled();
      await f.voice.end();
      f.scene(true, false); f.scene(true, false);
      await vi.waitFor(() => expect(f.releases()).toBe(2));
      f.command("start"); expect(f.requests(Action.START)).toHaveLength(1);
    } finally { f.bridge.dispose(); }
  });

  it("continues the exact running task only with a live voice route and stops it on a matching phone request", async () => {
    const f = await carScene();
    try {
      f.sendTasks({ ...f.task, listenOnly: true });
      await vi.waitFor(() => expect(f.rows()[0]?.mode).toBe("listenOnly"));
      f.command("resume:" + f.id);
      expect(f.native.microphoneGranted).not.toHaveBeenCalled();
      f.sendTasks({ ...f.task, running: true });
      await vi.waitFor(() => expect(f.rows()[0]?.status).toBe("running"));
      f.command("read:" + f.id);
      expect(f.read).not.toHaveBeenCalled();
      f.native.microphoneGranted.mockResolvedValueOnce(false);
      f.command("resume:" + f.id);
      await vi.waitFor(() => expect(f.native.configure.mock.calls.at(-1)?.[3]).toBe("microphone"));
      expect(f.audio.permission).not.toHaveBeenCalled();
      f.command("resume:" + f.id);
      await vi.waitFor(() => expect(f.requests(Action.START)).toHaveLength(1));
      expect(f.requests(Action.START)[0]).toMatchObject({ sessionId: f.task.sessionId, sessionGeneration: 6n });
      expect(f.voice.state.partner?.carPlay).toEqual({ recentTask: true, voicePartnerId: partner.id });
      f.call.turns.push({ id: "private", role: "assistant", text: "private transcript", complete: false });
      f.call.sessionId = f.task.sessionId;
      f.call.sessionGeneration = f.task.sessionGeneration;
      f.call.handoffs.push({ id: "delivery", inputId: "private", state: "accepted", text: "private handoff" });
      f.deliver({});
      await vi.waitFor(() => expect(f.voice.state.call?.handoffs[0]?.text).toBe("private handoff"));
      f.sendTasks({ ...f.task, phoneOnly: true });
      await vi.waitFor(() => expect(f.requests(Action.END)).toHaveLength(1));
      expect(f.native.setTranscript).not.toHaveBeenCalled();
      expect(JSON.stringify(f.native.configure.mock.calls)).not.toContain("private transcript");
    } finally { f.bridge.dispose(); }
  });

  it("recovers after a native refusal and never reads a newer generation using a retained row", async () => {
    const f = await carScene();
    try {
      f.native.speak.mockResolvedValueOnce(false);
      f.command("read:" + f.id);
      await vi.waitFor(() => expect(f.native.configure.mock.calls.at(-1)?.[3]).toBe("voiceFailed"));
      f.sendTasks({ ...f.task, sessionGeneration: 7n });
      await vi.waitFor(() => expect(f.rows()[0]?.id).not.toBe(f.id));
      f.command("resume:" + f.id); f.command("read:" + f.id);
      expect(f.native.microphoneGranted).not.toHaveBeenCalled();
      expect(f.read).toHaveBeenCalledOnce();
      f.read.mockResolvedValueOnce("");
      f.command("read:" + f.rows()[0]!.id);
      await vi.waitFor(() => expect(f.native.configure.mock.calls.at(-1)?.[3]).toBe("noResult"));
      expect(f.native.speak).toHaveBeenCalledOnce();
    } finally { f.bridge.dispose(); }
  });
});

describe("mobile Partner duplex call", () => {
  it("shows a live user draft, partial companion speech, failed turns and independent task handoffs in the watch projection", () => {
    const extra = Array.from({ length: 30 }, (_, index) => ({ id: String(index), role: "user", text: String(index), complete: true }));
    const captions = watchCaptions(create(DesktopVoiceCallRecordSchema, { turns: [...extra,
      { id: "heard", role: "user", text: "", complete: true }, { id: "failed", role: "user", text: "Repeat", failed: true, complete: true },
      { id: "draft", role: "user", text: "Still speaking" }, { id: "reply", role: "assistant", text: "Partial response" }],
      handoffs: [{ id: "bound", inputId: "heard", text: "Check progress", state: "accepted" },
        { id: "task", inputId: "absent", text: "Follow up", state: "completed" }] }));
    expect(captions.liveDraft).toBe("Still speaking"); expect(captions.items).toHaveLength(24);
    expect(captions.items.slice(0, 4)).toMatchObject([{ id: "task", kind: "task", handoffState: "completed" },
      { id: "reply", kind: "assistant" }, { id: "failed", failed: "1" }, { id: "heard", text: "Check progress", handoffState: "accepted" }]);
    expect(watchCaptions()).toEqual({ liveDraft: "", items: [] });
  });
  it("waits for the original phone to resume after a microphone prompt and never admits a denied or retired call", async () => {
    for (const outcome of ["granted", "denied", "switched"] as const) {
      const f = fixture();
      let permit!: (allowed: boolean) => void, resume!: () => void;
      f.audio.permission.mockImplementationOnce(async (_car, _signal, prompting) => {
        prompting!(); return new Promise(resolve => { permit = resolve; });
      });
      const port = { ...f.port, assertPaired: vi.fn(), waitForForeground: vi.fn(async () => new Promise<void>(resolve => { resume = resolve; })) };
      await f.voice.prepare(port, partner);
      const opening = f.voice.start();
      await f.voice.lifecycle(false, false); f.voice.assertAuthority();
      expect(port.assertPaired).toHaveBeenCalledOnce();
      expect(f.requests(Action.START)).toHaveLength(0);
      permit(outcome !== "denied");
      if (outcome !== "denied") {
        await vi.waitFor(() => expect(port.waitForForeground).toHaveBeenCalledOnce());
        if (outcome === "switched") f.voice.clear();
        resume();
      }
      if (outcome === "granted") {
        await opening; expect(f.audio.start).toHaveBeenCalledOnce();
        await f.voice.lifecycle(false, false); expect(f.requests(Action.END)).toHaveLength(1);
      } else {
        await expect(opening).rejects.toThrow(); expect(f.requests(Action.START)).toHaveLength(0);
        expect(f.requests(Action.END)).toHaveLength(0); expect(f.audio.start).not.toHaveBeenCalled();
      }
    }
  });
  it("coalesces mobile PCM, retains the newest half second and retries an ambiguous receipt with identical bytes and sequence", async () => {
    const f = fixture(); await f.voice.prepare(f.port, partner); await f.voice.start();
    let lost!: () => void;
    f.control.mockImplementationOnce(async () => new Promise((_resolve, reject) => {
      lost = () => reject(new ConnectError("receipt lost", Code.Unavailable));
    }));
    f.send(new Uint8Array(1280)); expect(f.requests(Action.REALTIME_INPUT)).toHaveLength(0);
    f.send(new Uint8Array(1280));
    for (let frame = 1; frame <= 10; frame++) f.send(new Uint8Array(3200).fill(frame));
    expect(f.requests(Action.REALTIME_INPUT)).toHaveLength(1);
    lost(); await vi.waitFor(() => expect(f.requests(Action.REALTIME_INPUT)).toHaveLength(3));
    const [first, retry, recent] = f.requests(Action.REALTIME_INPUT);
    expect(retry).toBe(first); expect(recent?.audioSequence).toBe(2n);
    expect(recent?.microphonePcm).toHaveLength(16_000);
    expect([0, 3200, 6400, 9600, 12800].map(offset => recent!.microphonePcm[offset])).toEqual([6, 7, 8, 9, 10]);
    await f.voice.end();
  });
  it("uses the original Partner and preference, sequences bounded microphone PCM, plays host PCM and interrupts at native position", async () => {
    const f = fixture();
    await f.voice.prepare(f.port, partner); await f.voice.select(f.voice.state.models[0]!, "cedar");
    expect(f.requests(Action.SAVE_PREFERENCE)[0]?.preference?.revision).toBe(4n);
    await f.voice.start();
    f.send(new Uint8Array(20_000)); await vi.waitFor(() => expect(f.requests(Action.REALTIME_INPUT)).toHaveLength(2));
    expect(f.requests(Action.REALTIME_INPUT).map(r => [r.sessionId, r.callId, r.audioSequence, r.microphonePcm.length]))
      .toEqual([["task", "id-1", 1n, 16_000], ["task", "id-1", 2n, 4000]]);
    f.read({ pcm: Uint8Array.of(3, 0), realtimePlayback: { itemId: "output", contentIndex: 1, sampleOffset: 456 } });
    await vi.waitFor(() => expect(f.audio.play).toHaveBeenCalledOnce());
    await f.voice.interrupt(); expect(f.requests(Action.INTERRUPT)[0]?.realtimePlayback?.sampleOffset).toBe(480);
    await f.voice.mute(); f.send(Uint8Array.of(4, 0)); expect(f.requests(Action.REALTIME_INPUT)).toHaveLength(2);
    await f.voice.promote("utterance"); expect(f.requests(Action.PROMOTE)[0]?.inputId).toBe("utterance");
    await f.voice.lifecycle(false, false);
    expect(f.requests(Action.END)[0]).toMatchObject({ sessionId: "task", sessionGeneration: 3n, callId: "id-1", operationId: "id-2" });
    expect(f.audio.stop).toHaveBeenCalledWith("id-1");
  });
  it.each(["drain", "native playback discard", "interrupt during reconnect"] as const)("keeps two buffered seconds interruptible through empty reads until %s", async outcome => {
    const f = fixture();
    let now = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      await f.voice.prepare(f.port, partner); await f.voice.start();
      const read = async (fields: Fields) => {
        const next = f.requests(Action.REALTIME_READ).length + 1;
        f.read(fields);
        await vi.waitFor(() => expect(f.requests(Action.REALTIME_READ)).toHaveLength(next));
      };
      await read({ pcm: new Uint8Array(48_000) });
      await read({ pcm: new Uint8Array(48_000) });
      expect(f.audio.play).toHaveBeenCalledTimes(2);
      now += 1_500;
      await read({});
      expect(f.voice.state).toMatchObject({ phase: "speaking", playbackActive: true });
      if (outcome === "drain") {
        now += 500;
        await read({});
        expect(f.voice.state).toMatchObject({ phase: "listening", playbackActive: false });
      } else if (outcome === "native playback discard") {
        f.audio.play.mockResolvedValueOnce("dropped");
        await read({ pcm: new Uint8Array(48_000) });
        expect(f.voice.state).toMatchObject({ phase: "listening", playbackActive: false });
        expect(f.requests(Action.END)).toHaveLength(0);
        await read({ pcm: new Uint8Array(48_000) });
        expect(f.voice.state).toMatchObject({ phase: "speaking", playbackActive: true });
        now += 1_000;
        await read({});
        expect(f.voice.state).toMatchObject({ phase: "listening", playbackActive: false });
      } else {
        // The microphone can receive a reconnect receipt before the outstanding
        // speaker read delivers the server's interruption.
        f.control.mockImplementationOnce(async (_target, request) => create(Reply, {
          audioSequence: request.audioSequence, realtimeReconnecting: true
        }));
        f.send(new Uint8Array(2_560));
        await vi.waitFor(() => expect(f.voice.state.phase).toBe("reconnecting"));
        expect(f.voice.state.playbackActive).toBe(true);
        await f.voice.interrupt();
        expect(f.voice.state).toMatchObject({ phase: "reconnecting", playbackActive: false });
        expect(f.requests(Action.INTERRUPT)[0]?.realtimePlayback?.sampleOffset).toBe(480);
        f.send(new Uint8Array(2_560));
        expect(f.requests(Action.REALTIME_INPUT)).toHaveLength(1);
      }
    } finally { clock.mockRestore(); await f.voice.end(); }
  });
  it("cancels the original start across an owner switch and never opens a late microphone", async () => {
    const f = fixture(); await f.voice.prepare(f.port, partner);
    let finish!: () => void;
    f.control.mockImplementationOnce(async () => new Promise(resolve => { finish = () => resolve(create(Reply)); }));
    const opening = f.voice.start(); await vi.waitFor(() => expect(f.requests(Action.START)).toHaveLength(1));
    f.voice.clear(); await f.voice.prepare({ ...f.port, ownerKey: "new" }, { ...partner, id: "new" });
    finish(); await expect(opening).rejects.toThrow(); expect(f.audio.start).not.toHaveBeenCalled();
    expect(f.requests(Action.END)).toHaveLength(1); expect(f.voice.state.partner?.id).toBe("new");
  });
  it("holds the original call while a car is connected, stops on detach and rejects invalid playback receipts", async () => {
    const f = fixture(); await f.voice.prepare(f.port, partner, true); await f.voice.start();
    await f.voice.lifecycle(false, true); expect(f.audio.background).toHaveBeenCalledWith(true); expect(f.audio.stop).not.toHaveBeenCalled();
    await f.voice.lifecycle(true, false); expect(f.requests(Action.END)).toHaveLength(1);
    await f.voice.prepare(f.port, partner); await f.voice.start(); f.read({ audioSequence: 300n });
    await vi.waitFor(() => expect(f.voice.state.phase).toBe("error")); expect(f.audio.play).not.toHaveBeenCalled();
  });
  it("uses a cancellable farewell only for a completed original user turn", async () => {
    const f = fixture(); await f.voice.prepare(f.port, partner); await f.voice.start();
    f.call.turns.push({ id: "t1", role: "user", text: "晚安。", complete: true });
    f.read({}); await vi.waitFor(() => expect(f.voice.state.farewellSeconds).toBe(5));
    f.voice.keepTalking(); expect(f.voice.state.farewellSeconds).toBeUndefined();
    expect(mobileVoiceExitIntent("请把“挂断电话”写进任务")).toBeNull(); expect(mobileVoiceExitIntent("挂断电话")).toBe("command");
    await f.voice.end();
  });
  it("shows a locked cold start, requires the paired scene command and drops detached commands", async () => {
    const f = fixture();
    const listeners = new Map<string, (event: any) => void>();
    let unlocked = false, scope = "";
    const native = { enabled: true, markReady: vi.fn(async () => {}), prepareConnectionCredentials: async () => unlocked,
      getConnection: async () => ({ connected: true, active: true }), attach: async (id: string) => { scope = id; }, detach: vi.fn(async () => {}),
      configure: vi.fn(async () => {}), update: vi.fn(async () => {}), setMuted: vi.fn(async () => {}), microphoneGranted: async () => true,
      addListener: (name: string, callback: (event: any) => void) => { listeners.set(name, callback); return { remove: () => listeners.delete(name) }; }
    } as unknown as CarPlayBinding;
    const resolve = vi.fn(async () => f.port);
    const bridge = new MobilePartnerCarPlay(native, f.voice, resolve, () => false, "scene");
    await bridge.mount(); await vi.waitFor(() => expect(native.configure).toHaveBeenCalledWith(scope, [], "", "unlock"));
    expect(resolve).not.toHaveBeenCalled();
    unlocked = true; listeners.get("protectedData")?.({});
    await vi.waitFor(() => expect(native.update).toHaveBeenCalledWith(scope, "ready"));
    listeners.get("command")?.({ scope: "old", action: "start" }); expect(f.requests(Action.START)).toHaveLength(0);
    listeners.get("command")?.({ scope, action: "start" }); await vi.waitFor(() => expect(f.audio.start).toHaveBeenCalledOnce());
    expect(f.audio.permission).toHaveBeenCalledWith(true, expect.any(AbortSignal), expect.any(Function));
    listeners.get("connection")?.({ connected: false }); await vi.waitFor(() => expect(f.requests(Action.END)).toHaveLength(1));
    listeners.get("command")?.({ scope, action: "start" }); expect(f.requests(Action.START)).toHaveLength(1);
    bridge.dispose(); expect(listeners.size).toBe(0);
  });
  it("recovers from up to 2 transient iPhone microphone startup errors and aborts immediately when non-retryable or exhausted", async () => {
    // 1) Two transient initial onAudioError events (one before start resolves, one right after) recover on the 2nd retry
    {
      const f = fixture();
      const voice = new MobilePartnerVoice(f.audio, { micRecoveryDelayMs: 5 });
      let startCalls = 0;
      let latestOnError: ((err?: Error, recovery?: { canRetry: boolean }) => void) | undefined;
      f.audio.start.mockImplementation(async (_id, _car, onAudio, onError) => {
        startCalls += 1;
        latestOnError = onError;
        if (startCalls === 1) {
          // Native error arrives BEFORE start resolves!
          onError(new Error("Transient AVAudioEngine startup race"));
        }
        return undefined;
      });
      await voice.prepare(f.port, partner);
      await voice.start();
      expect(startCalls).toBe(2);
      expect(f.audio.stop).toHaveBeenCalledTimes(1);
      expect(voice.state.phase).toBe("listening");

      // Second transient error shortly after start resolves -> 2nd recovery retry succeeds!
      latestOnError?.(new Error("Route settle hiccup"), { canRetry: true });
      await vi.waitFor(() => expect(startCalls).toBe(3));
      expect(f.audio.stop).toHaveBeenCalledTimes(2);
      expect(voice.active).toBe(true);
      expect(voice.state.phase).toBe("listening");

      // Third transient error exceeds the 2-attempt recovery bound -> ends call with error
      latestOnError?.(new Error("Still broken"), { canRetry: true });
      await vi.waitFor(() => expect(voice.state.phase).toBe("error"));
      expect(f.requests(Action.END)).toHaveLength(1);
    }

    // 2) System interruption with canRetry: false aborts immediately without retrying
    {
      const f = fixture();
      const voice = new MobilePartnerVoice(f.audio, { micRecoveryDelayMs: 5 });
      let startCalls = 0;
      f.audio.start.mockImplementation(async (_id, _car, _onAudio, onError) => {
        startCalls += 1;
        onError(new Error("Realtime voice input was interrupted by the system."), { canRetry: false });
      });
      await voice.prepare(f.port, partner);
      await expect(voice.start()).rejects.toThrow(/interrupted by the system/);
      expect(startCalls).toBe(1);
      expect(voice.state.phase).toBe("error");
      expect(f.requests(Action.END)).toHaveLength(1);
    }
  });
});
