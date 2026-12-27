// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ControlDesktopVoiceConversationRequestSchema, ControlDesktopVoiceConversationResponseSchema, DesktopRealtimeCaptureState as CaptureState, DesktopVoiceConversationAction as Action,
  DesktopVoiceConversationPreferenceSchema, type ControlDesktopVoiceConversationRequest, type DesktopSpeakerPcm } from '@joko/contracts';
import { expect, it, vi } from 'vitest';
import type { AppController } from '../controller.js';
import type { SessionView } from '../model.js';
import { claimDictationMicrophone } from '../dictation-microphone.js';
import { WebAudioVoicePcmCapture } from '../voice-input-pcm.js';
import { DesktopVoiceConversationPanel } from './DesktopVoiceConversation.js';

it('keeps the original save operation after a lost reply and restores focus when its owning panel closes', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const before = Object.getOwnPropertyDescriptor(window, 'jokoDesktop');
  const saved: ControlDesktopVoiceConversationRequest[] = [];
  let preference = create(DesktopVoiceConversationPreferenceSchema, { revision: 0n, sentencePlayback: true,
    conversation: { backendId: 'backend', providerId: 'provider', modelId: 'tts-1', protocol: 'openai', voice: 'alloy' },
    playback: { backendId: 'backend', providerId: 'provider', modelId: 'tts-1', protocol: 'openai', voice: 'nova' } });
  Object.defineProperty(window, 'jokoDesktop', { configurable: true, value: { voiceConversation: { control: vi.fn(async (_serverId: string, bytes: Uint8Array) => {
    const request = fromBinary(ControlDesktopVoiceConversationRequestSchema, bytes);
    if (request.action === Action.SAVE_PREFERENCE) {
      if (!request.preference) throw new Error('Missing original voice preference.');
      saved.push(request); preference = create(DesktopVoiceConversationPreferenceSchema, { ...request.preference, revision: 1n });
      if (saved.length === 1) throw new Error('Reply lost after saving.');
    }
    return toBinary(ControlDesktopVoiceConversationResponseSchema, create(ControlDesktopVoiceConversationResponseSchema, { preference,
      models: [{ backendId: 'backend', providerId: 'provider', modelId: 'tts-1', displayName: 'Speech', providerName: 'My BYOK', protocol: 'openai', protocolLocked: true }] }));
  }) } } });
  const trigger = document.createElement('button'); trigger.textContent = 'Open'; document.body.append(trigger); trigger.focus();
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container);
  const controller = { state: { effectiveLocale: 'en' } } as unknown as AppController;
  const session = { id: 'task', generation: 1n, name: 'My task' } as SessionView;
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(value => value.textContent === label)!;
  try {
    await act(async () => root.render(<DesktopVoiceConversationPanel controller={controller} session={session} serverId="node" onClose={() => {}} />));
    await act(async () => button('Speech settings').click());
    expect(document.querySelectorAll('fieldset')).toHaveLength(2);
    expect([...document.querySelectorAll<HTMLInputElement>('fieldset input')].some(value => value.value === 'nova')).toBe(true);
    await act(async () => button('Save voice settings').click());
    await act(async () => button('Save voice settings').click());
    expect(saved).toHaveLength(2); expect(saved[1]?.operationId).toBe(saved[0]?.operationId);
    expect(saved[1]?.preference?.revision).toBe(0n); expect(saved[1]?.preference?.playback?.voice).toBe('nova');
    await act(async () => root.unmount());
    expect(document.activeElement).toBe(trigger);
  } finally {
    await act(async () => root.unmount()); container.remove(); trigger.remove();
    if (before) Object.defineProperty(window, 'jokoDesktop', before); else delete (window as { jokoDesktop?: unknown }).jokoDesktop;
  }
});

it.each([['button', 'openai-realtime'], ['speech start', 'openai-realtime'], ['buffered turn', 'openai-realtime'], ['button', 'glm-realtime'],
  ['pending speaker verdict across reconnect', 'openai-realtime'],
  ['missing gap receipt', 'openai-realtime'], ['mismatched gap receipt', 'openai-realtime']])('handles %s on the original %s capture and playback lease', async (trigger, protocol) => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const desktop = Object.getOwnPropertyDescriptor(window, 'jokoDesktop');
  const devices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const track = { enabled: true, addEventListener: vi.fn<(name: string, listener: () => void) => void>(), stop: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn(async () => {
    const next = { enabled: true, addEventListener: vi.fn<(name: string, listener: () => void) => void>(), stop: vi.fn() };
    return { getTracks: () => [next], getAudioTracks: () => [next] };
  }).mockResolvedValueOnce(stream);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  const decoded = new Float32Array(2400), pcm = new Uint8Array(4800);
  pcm.set([0, 64]);
  let audioTime = 0;
  const allocateBuffer = vi.fn((_channels: number, length: number, rate: number) =>
    ({ duration: length / rate, getChannelData: () => decoded }));
  const source = () => ({ start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), onended: null as (() => void) | null });
  const output = source(), unpositioned = source(), nextTurn = source();
  const createBufferSource = vi.fn(source).mockReturnValueOnce(output).mockReturnValueOnce(unpositioned).mockReturnValueOnce(nextTurn);
  vi.stubGlobal('AudioContext', class {
    state = 'running'; get currentTime() { return audioTime; } destination = {};
    createBuffer = allocateBuffer;
    createBufferSource = createBufferSource;
    async resume() {}
    async suspend() {}
    async close() {}
  });
  const capture = vi.spyOn(WebAudioVoicePcmCapture.prototype, 'start').mockImplementation(async (_stream, publish) => {
    publish({ audio: Uint8Array.of(42, 0), voiced: true, durationMs: 1 });
  });
  const selection = { backendId: 'pi', providerId: 'my-key', modelId: protocol === 'glm-realtime' ? 'glm-realtime-flash' : 'gpt-realtime',
    protocol, voice: protocol === 'glm-realtime' ? 'tongtong' : 'marin' };
  const preference = create(DesktopVoiceConversationPreferenceSchema, { realtime: selection, revision: 1n });
  const requests: ControlDesktopVoiceConversationRequest[] = [];
  let callId = '', release = () => {}, finishRead = () => {};
  const detach = vi.fn();
  const gated = trigger === 'pending speaker verdict across reconnect';
  const held: DesktopSpeakerPcm[] = [];
  const speaker = {
    begin: vi.fn(async () => ({ mode: 'active', id: 'original-gate' })),
    cancel: vi.fn(async () => {}),
    push: vi.fn(async (id: string, chunk: DesktopSpeakerPcm) => {
      expect(id).toBe('original-gate');
      if (chunk.audio[0] === 44) { held.push(chunk); return { chunks: [] }; }
      if (chunk.audio[0] === 45) return { chunks: [] };
      return { chunks: [...held.splice(0), chunk] };
    })
  };
  Object.defineProperty(window, 'jokoDesktop', { configurable: true, value: {
    ...(gated ? { voiceSpeaker: speaker } : {}),
    microphone: { onRelease: (listener: () => void) => { release = listener; return detach; } },
    voiceConversation: { control: async (node: string, bytes: Uint8Array) => {
      expect(node).toBe('original');
      const request = fromBinary(ControlDesktopVoiceConversationRequestSchema, bytes); requests.push(request);
      if (request.action === Action.START) callId = request.callId;
      if (request.action === Action.END) { callId = ''; finishRead(); }
      const firstAudio = request.action === Action.REALTIME_READ && request.audioSequence === 1n;
      if (request.action === Action.REALTIME_READ && !firstAudio) await new Promise<void>(resolve => { finishRead = resolve; });
      const speechStarted = trigger === 'speech start' && request.action === Action.REALTIME_READ && request.audioSequence === 2n;
      const buffering = trigger === 'buffered turn' && request.action === Action.REALTIME_READ;
      const gapFrame = (gated || trigger === 'button') && protocol === 'openai-realtime' && request.action === Action.REALTIME_INPUT && request.audioSequence === 2n;
      const reconnect = gated && request.action === Action.REALTIME_READ && request.audioSequence === 2n;
      const badReceipt = trigger.endsWith('gap receipt') && request.action === Action.REALTIME_INPUT;
      return toBinary(ControlDesktopVoiceConversationResponseSchema, create(ControlDesktopVoiceConversationResponseSchema, {
        preference, realtimeModels: [{ ...selection, protocolLocked: true, displayName: 'Realtime', providerName: 'My key' }],
        ...(callId ? { call: { callId, kind: 'realtime' } } : {}), audioSequence: badReceipt && trigger === 'mismatched gap receipt' ? 99n : request.audioSequence,
        ...(firstAudio ? { pcm, realtimePlayback: { itemId: 'speaking', contentIndex: 1, sampleOffset: 4800 } } : {}),
        ...(buffering && request.audioSequence === 2n ? { pcm } : {}),
        ...(buffering && request.audioSequence === 3n ? { pcm, realtimePlayback: { itemId: 'next-turn', contentIndex: 0, sampleOffset: 0 } } : {}),
        ...(speechStarted ? { audioInterrupted: true, interruptThroughResponse: 1 } : {}), sampleRate: 24_000, accepted: !gapFrame && !badReceipt,
        ...(gapFrame || reconnect || badReceipt && trigger === 'mismatched gap receipt' ? { realtimeReconnecting: true } : {})
      }));
    } }
  } });
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container);
  const button = (label: string) => {
    const controls = document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-label="Voice conversation"] button');
    const match = [...controls].find(row => row.textContent === label);
    expect(match, label).toBeDefined();
    return match!;
  };
  try {
    await act(async () => root.render(<DesktopVoiceConversationPanel controller={{ state: { effectiveLocale: 'en', activeProfile: { id: 'original-profile' } } } as unknown as AppController}
      session={{ id: 'owner-task', generation: 4n, name: 'Partner' } as SessionView} serverId="original" onClose={() => {}} />));
    await act(async () => button('Start call').click());
    expect(getUserMedia).toHaveBeenCalledOnce(); expect(capture).toHaveBeenCalledOnce();
    const input = requests.find(row => row.action === Action.REALTIME_INPUT)!;
    if (trigger.endsWith('gap receipt')) {
      await vi.waitFor(() => expect(requests.find(row => row.action === Action.END)?.callId).toBe(input.callId));
      expect(track.stop).toHaveBeenCalledOnce(); expect(requests.filter(row => row.action === Action.REALTIME_INPUT)).toHaveLength(1);
      return;
    }
    expect(input).toMatchObject({ callId, sessionId: 'owner-task', sessionGeneration: 4n, audioSequence: 1n });
    expect(Array.from(input.microphonePcm)).toEqual([42, 0]);
    expect(allocateBuffer).toHaveBeenCalledWith(1, 2400, 24_000);
    expect(decoded[0]).toBe(0.5); expect(output.start).toHaveBeenCalledOnce();
    if (gated) {
      const publish = (byte: number) => capture.mock.calls[0]![1]({ audio: Uint8Array.of(byte, 0), voiced: true, durationMs: 1 });
      const sent = () => requests.filter(row => row.action === Action.REALTIME_INPUT)
        .map(row => [row.callId, row.audioSequence, row.microphonePcm[0]]);
      await act(async () => { publish(44); });
      await act(async () => finishRead());
      await act(async () => { publish(45); });
      expect(sent()).toEqual([[callId, 1n, 42]]);
      await act(async () => { publish(46); });
      expect(sent()).toEqual([[callId, 1n, 42], [callId, 2n, 44], [callId, 3n, 46]]);
      expect(speaker.begin).toHaveBeenCalledExactlyOnceWith('original-profile');
      expect(speaker.cancel).not.toHaveBeenCalled();
      expect(getUserMedia).toHaveBeenCalledOnce();
      await act(async () => release());
      expect(speaker.cancel).toHaveBeenCalledExactlyOnceWith('original-gate');
      return;
    }
    if (trigger === 'buffered turn') {
      audioTime = 0.1;
      output.onended!();
      await act(async () => finishRead());
      expect(unpositioned.start).toHaveBeenCalledWith(audioTime);
      await act(async () => finishRead());
      expect(nextTurn.start).toHaveBeenCalledWith(0.2);
      await act(async () => button('Interrupt reply').click());
      expect(requests.find(row => row.action === Action.INTERRUPT)).toMatchObject({ callId: input.callId,
        realtimePlayback: { itemId: 'next-turn', contentIndex: 0, sampleOffset: 0 } });
      expect(output.stop).not.toHaveBeenCalled();
      expect(unpositioned.stop).toHaveBeenCalledOnce(); expect(nextTurn.stop).toHaveBeenCalledOnce();
      return;
    }
    await act(async () => button('Mute microphone').click()); expect(track.enabled).toBe(false);
    if (trigger === 'button') {
      await act(async () => finishRead());
      expect(requests.filter(row => row.action === Action.REALTIME_READ).at(-1)?.realtimeCaptureState).toBe(CaptureState.MUTED);
    }
    audioTime = 0.05;
    if (trigger === 'button') await act(async () => button('Interrupt reply').click());
    else await act(async () => finishRead());
    expect(output.stop).toHaveBeenCalledOnce();
    expect(requests.find(row => row.action === Action.INTERRUPT)).toMatchObject({ callId: input.callId,
      realtimePlayback: { itemId: 'speaking', contentIndex: 1, sampleOffset: 6000 } });
    expect(requests.find(row => row.action === Action.INTERRUPT)?.interruptThroughResponse).toBe(trigger === 'button' ? undefined : 1);
    if (trigger === 'button' && protocol === 'openai-realtime') {
      expect(track.stop).toHaveBeenCalledOnce();
      await act(async () => button('Resume listening').click());
      const current = (await getUserMedia.mock.results[1]!.value).getTracks()[0]!;
      const endTrack = current.addEventListener.mock.calls.find((args: readonly unknown[]) => args[0] === 'ended')![1];
      await act(async () => { endTrack(); await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(3)); });
      let releaseDictation!: () => void;
      await act(async () => { releaseDictation = claimDictationMicrophone(window); });
      expect(document.body.textContent).toContain('Dictation is using the microphone.');
      await act(async () => finishRead());
      expect(requests.filter(row => row.action === Action.REALTIME_READ).at(-1)?.realtimeCaptureState).toBe(CaptureState.DICTATION);
      await act(async () => { releaseDictation(); await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(4)); });
      expect(requests.filter(row => row.action === Action.START)).toHaveLength(1);
      expect(requests.find(row => row.action === Action.END)).toBeUndefined();
      expect(requests.filter(row => row.action === Action.REALTIME_INPUT).map(row => row.audioSequence)).toEqual([1n, 2n, 3n, 4n]);
    }
    await act(async () => release());
    expect(track.stop).toHaveBeenCalledOnce(); expect(detach).toHaveBeenCalledOnce();
    expect(requests.find(row => row.action === Action.END)?.callId).toBe(input.callId);
  } finally {
    await act(async () => root.unmount()); container.remove(); capture.mockRestore(); vi.unstubAllGlobals();
    if (desktop) Object.defineProperty(window, 'jokoDesktop', desktop); else delete (window as { jokoDesktop?: unknown }).jokoDesktop;
    if (devices) Object.defineProperty(navigator, 'mediaDevices', devices); else Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});

it.each([
  ['protocol default', undefined, 3],
  ['unsupported route', { case: 'speedUnsupported', value: true }, undefined],
  ['verified range', { case: 'speedRange', value: { min: 0.5, max: 2 } }, 2],
] as const)('uses the %s for controls, voice discovery, preview and saved selections', async (_label, speedSupport, expectedSpeed) => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const before = Object.getOwnPropertyDescriptor(window, 'jokoDesktop');
  const devices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const getUserMedia = vi.fn(), schedule = vi.fn();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('AudioContext', class {
    state = 'running'; destination = {}; get currentTime() { return performance.now() / 1000; }
    createBuffer() { return { getChannelData: () => new Float32Array(2) }; }
    createBufferSource() { return { connect() {}, start: schedule }; }
    async resume() {} async close() {}
  });
  const requests: ControlDesktopVoiceConversationRequest[] = [];
  let previewCall = '', previewReads = 0;
  let preference = create(DesktopVoiceConversationPreferenceSchema, { revision: 0n, sentencePlayback: true,
    conversation: { backendId: 'backend', providerId: 'provider', modelId: 'tts-1', protocol: 'openai', voice: 'alloy', speed: 3 },
    playback: { backendId: 'backend', providerId: 'provider', modelId: 'tts-1', protocol: 'openai', voice: 'nova', speed: 3 },
    realtime: { backendId: 'backend', providerId: 'provider', modelId: 'custom-realtime', protocol: 'openai-realtime', voice: 'marin' } });
  Object.defineProperty(window, 'jokoDesktop', { configurable: true, value: { voiceConversation: { control: vi.fn(async (_serverId: string, bytes: Uint8Array) => {
    const request = fromBinary(ControlDesktopVoiceConversationRequestSchema, bytes);
    requests.push(request);
    if (request.action === Action.START) {
      if (request.selection?.protocol !== 'openai-realtime') throw new Error('The controlled TTS preview stops before playback.');
      previewCall = request.callId;
    }
    if (request.action === Action.END && request.callId === previewCall) previewCall = '';
    if (request.action === Action.SAVE_PREFERENCE) preference = create(DesktopVoiceConversationPreferenceSchema, { ...request.preference!, revision: 1n });
    return toBinary(ControlDesktopVoiceConversationResponseSchema, create(ControlDesktopVoiceConversationResponseSchema, { preference,
      ...(previewCall ? { call: { callId: previewCall, kind: 'playback' } } : {}),
      ...(request.action === Action.SPEAK ? { accepted: true, sampleRate: 24_000 } : {}),
      ...(request.action === Action.READ_SPEECH ? { pcm: previewReads++ ? new Uint8Array() : Uint8Array.of(1, 0, 2, 0), speechDone: previewReads > 1 } : {}),
      realtimeModels: [{ backendId: 'backend', providerId: 'provider', modelId: 'custom-realtime', displayName: 'Realtime', providerName: 'My BYOK', protocol: 'openai-realtime' }],
      models: [{ backendId: 'backend', providerId: 'provider', modelId: 'tts-1', displayName: 'Speech', providerName: 'My BYOK', protocol: 'openai',
        protocolLocked: true, ...(speedSupport ? { speedSupport } : {}) }], voices: { source: 'provider', voices: [] } }));
  }) } } });
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container);
  const controller = { state: { effectiveLocale: 'en' } } as unknown as AppController;
  const session = { id: 'task', generation: 1n, name: 'My task' } as SessionView;
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(value => value.textContent === label)!;
  try {
    await act(async () => root.render(<DesktopVoiceConversationPanel controller={controller} session={session} serverId="node" onClose={() => {}} />));
    await act(async () => button('Speech settings').click());
    const speeds = [...document.querySelectorAll<HTMLInputElement>('fieldset input[type="number"]')];
    expect(speeds).toHaveLength(expectedSpeed === undefined ? 0 : 2);
    if (expectedSpeed !== undefined) {
      expect(speeds[0]!.value).toBe(String(expectedSpeed));
      expect(speeds[0]!.min).toBe(speedSupport ? '0.5' : '0.25');
      expect(speeds[0]!.max).toBe(speedSupport ? '2' : '4');
    }
    await act(async () => button('Load voices').click());
    expect(requests.find(request => request.action === Action.VOICES)?.selection?.speed).toBe(expectedSpeed);
    const previewIn = (legend: string) => {
      const field = [...document.querySelectorAll('fieldset')].find(row => row.querySelector('legend')?.textContent === legend)!;
      return [...field.querySelectorAll('button')].find(row => row.textContent === 'Preview voice')!;
    };
    await act(async () => previewIn('Conversation voice').click());
    expect(requests.find(request => request.action === Action.START)?.selection?.speed).toBe(expectedSpeed);
    const slider = document.querySelector<HTMLInputElement>('fieldset input[type=range]')!;
    expect([slider.min, slider.max, slider.value]).toEqual(['0.25', '1.5', '1.1']);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '1.35');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => previewIn('Two-way realtime voice').click());
    const preview = requests.filter(request => request.action === Action.START).at(-1)!;
    expect(preview).toMatchObject({ playbackOnly: true,
      selection: { backendId: 'backend', providerId: 'provider', modelId: 'custom-realtime', protocol: 'openai-realtime', voice: 'marin', speed: 1.35 } });
    await act(async () => { await vi.waitFor(() => expect(requests.some(row => row.callId === preview.callId && row.action === Action.END)).toBe(true)); });
    expect(requests.filter(row => row.callId === preview.callId).map(row => row.action)).toEqual([
      Action.START, Action.SPEAK, Action.READ_SPEECH, Action.READ_SPEECH, Action.END,
    ]);
    expect(getUserMedia).not.toHaveBeenCalled(); expect(schedule).toHaveBeenCalledOnce();
    expect(requests.some(request => request.action === Action.REALTIME_INPUT)).toBe(false);
    await act(async () => button('Save voice settings').click());
    const saved = requests.find(request => request.action === Action.SAVE_PREFERENCE);
    expect(saved).toBeDefined();
    expect(saved!.preference!.conversation!.speed).toBe(expectedSpeed);
    expect(saved!.preference!.playback!.speed).toBe(expectedSpeed);
    expect(saved!.preference!.realtime!.speed).toBeCloseTo(1.35);
    await act(async () => button('Speech settings').click());
    const protocol = [...document.querySelectorAll<HTMLSelectElement>('fieldset select')].find(select => select.value === 'openai-realtime')!;
    await act(async () => { protocol.value = 'qwen-audio-realtime'; protocol.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(document.querySelector('fieldset input[type=range]')).toBeNull();
    await act(async () => button('Save voice settings').click());
    expect(requests.filter(request => request.action === Action.SAVE_PREFERENCE).at(-1)?.preference?.realtime?.speed).toBeUndefined();
  } finally {
    await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals();
    if (before) Object.defineProperty(window, 'jokoDesktop', before); else delete (window as { jokoDesktop?: unknown }).jokoDesktop;
    if (devices) Object.defineProperty(navigator, 'mediaDevices', devices); else Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});

it('keeps listening quiet on reconnect attempt 1, shows reconnecting on attempt 2, and surfaces reconnect audio loss', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const before = Object.getOwnPropertyDescriptor(window, 'jokoDesktop');
  const devices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const track = { enabled: true, stop: vi.fn(), addEventListener: vi.fn() };
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] })) }
  });
  vi.stubGlobal('AudioContext', class {
    currentTime = 0; state = 'running'; destination = {};
    resume = vi.fn(async () => {}); suspend = vi.fn(async () => {}); close = vi.fn(async () => {});
  });
  const capture = vi.spyOn(WebAudioVoicePcmCapture.prototype, 'start').mockResolvedValue(undefined);

  const selection = { backendId: 'backend', providerId: 'provider', modelId: 'gpt-realtime', protocol: 'openai-realtime', voice: 'marin' };
  const preference = create(DesktopVoiceConversationPreferenceSchema, { realtime: selection, revision: 1n });
  let callId = '';
  let reconnectState: { reconnecting: boolean; attempt?: number; audioLost?: boolean } = { reconnecting: true, attempt: 1 };
  let serverModel: string | undefined = 'actual-realtime-model';
  let releaseRead = () => {};
  Object.defineProperty(window, 'jokoDesktop', {
    configurable: true,
    value: {
      microphone: { onRelease: () => () => {} },
      voiceConversation: {
        control: async (_node: string, bytes: Uint8Array) => {
          const request = fromBinary(ControlDesktopVoiceConversationRequestSchema, bytes);
          if (request.action === Action.START) callId = request.callId;
          if (request.action === Action.END) { callId = ''; releaseRead(); }
          if (request.action === Action.REALTIME_READ) {
            await new Promise<void>(resolve => { releaseRead = resolve; });
          }
          return toBinary(ControlDesktopVoiceConversationResponseSchema, create(ControlDesktopVoiceConversationResponseSchema, {
            preference,
            realtimeModels: [{ ...selection, protocolLocked: true, displayName: 'Realtime', providerName: 'My key' }],
            ...(callId ? { call: { callId, kind: 'realtime' } } : {}),
            audioSequence: request.audioSequence,
            sampleRate: 24_000,
            accepted: true,
            ...(callId ? {
              realtimeServerModel: serverModel,
              realtimeReconnecting: reconnectState.reconnecting,
              ...(reconnectState.attempt !== undefined ? { realtimeReconnectAttempt: reconnectState.attempt } : {}),
              ...(reconnectState.audioLost ? { realtimeReconnectAudioLost: true } : {})
            } : {})
          }));
        }
      }
    }
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const statuses = () => [...document.querySelectorAll('[role="dialog"] [role="status"]')].map(el => el.textContent ?? '');
  try {
    vi.useFakeTimers();
    await act(async () => root.render(<DesktopVoiceConversationPanel
      controller={{ state: { effectiveLocale: 'en' } } as unknown as AppController}
      session={{ id: 'owner-task', generation: 4n, name: 'Partner' } as SessionView}
      serverId="node" onClose={() => {}} />));
    const startBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Start call')!;
    const heading = () => document.querySelector('[role="dialog"] header')!;
    expect(heading().textContent).not.toContain('actual-realtime-model');
    await act(async () => startBtn.click());
    expect(heading().querySelector('[title="actual-realtime-model"]')?.textContent).toBe('actual-realtime-model');

    // Attempt 1 keeps Listening status without warning banner.
    expect(statuses()).toContain('Listening');
    expect(statuses().some(line => line.includes('Reconnecting to the voice provider'))).toBe(false);

    // Attempt 2 surfaces reconnecting banner; audio loss surfaces explicit warning on next poll.
    reconnectState = { reconnecting: true, attempt: 2, audioLost: true };
    serverModel = undefined;
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(statuses()).toContain('Reconnecting to the voice provider. Wait before speaking.');
    expect(statuses()).toContain('Some speech could not be recovered while reconnecting. Please repeat what you just said.');
    expect(heading().textContent).not.toContain('actual-realtime-model');
    expect(heading().textContent).not.toContain(selection.modelId);
    reconnectState = { reconnecting: false };
    serverModel = 'replacement-realtime-model';
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(heading().textContent).toContain('replacement-realtime-model');
  } finally {
    await act(async () => { releaseRead(); root.unmount(); });
    vi.useRealTimers();
    capture.mockRestore();
    container.remove();
    vi.unstubAllGlobals();
    if (before) Object.defineProperty(window, 'jokoDesktop', before); else delete (window as { jokoDesktop?: unknown }).jokoDesktop;
    if (devices) Object.defineProperty(navigator, 'mediaDevices', devices); else Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});
