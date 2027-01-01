import { expect, it, vi } from 'vitest';
vi.mock('@joko/connection-transport/trust', () => ({ installEndpointTransportPreparation: vi.fn(), installHttpConnectClientBinding: vi.fn(), installIrohClientBinding: vi.fn(), installWebRtcClientBinding: vi.fn() }));
vi.mock('./mobile-iroh-native', () => ({ mobileIrohNativeAvailable: () => false, mobileIrohNativeBridge: { request: vi.fn() } }));
vi.mock('./mobile-http-connect-native', () => ({ mobileHttpConnectNativeBridge: { request: vi.fn() } }));
vi.mock('./linkspan-runtime-assets', () => ({ linkspanWebRtcRuntimeAssets: [1, 2], linkspanRuntimeAssets: {} }));
vi.mock('@joko/connection-transport/webrtc', () => ({
  connectWebRtcBridge: (bridge: { request(input: object): Promise<unknown> }) =>
    bridge.request({ method: 'connect', streamId: 'original-stream', args: 'private' })
}));
import { androidNotificationClients, MobileLinkspanRuntime, mobileLinkspanRuntime, notificationRuntime, prepareAndroidNotificationRenderer } from './mobile-linkspan-runtime';

import { observeNotificationRenderer, type NotificationRenderer } from './android-notification-renderer';

it('sends and retires notification frames through the private Android port while the foreground renderer is paused', async () => {
  const listener = new AbortController(), remove = vi.fn();
  const writeRenderer = vi.fn(async (_id: number, _frame: string) => {}), closeRenderer = vi.fn(async () => {});
  let emit!: Parameters<NotificationRenderer['addListener']>[1];
  const prepareRenderer = vi.fn(async () => {});
  const stop = observeNotificationRenderer(notificationRuntime, () => ({
    addListener: (_, callback) => { emit = callback; return { remove }; }, prepareRenderer, writeRenderer, closeRenderer
  }), async surface => 'bundled:' + surface.kind);
  try {
    const preparing = prepareAndroidNotificationRenderer('webrtc', listener.signal);
    await vi.waitFor(() => expect(prepareRenderer).toHaveBeenCalledOnce());
    const occurrence = notificationRuntime.snapshot()[0]!.occurrence;
    expect(prepareRenderer).toHaveBeenCalledWith(occurrence, 'bundled:webrtc');
    emit({ occurrence, frame: JSON.stringify({ type: 'ready' }) });
    await preparing;
    mobileLinkspanRuntime.suspend();
    const read = androidNotificationClients(listener.signal).webRtc.connect('https://paired.example', 'pinned', { signal: listener.signal });
    await vi.waitFor(() => expect(writeRenderer).toHaveBeenCalledOnce());
    const [owner, frame] = writeRenderer.mock.calls[0]!;
    expect(owner).toBe(occurrence);
    const { id, request } = JSON.parse(frame);
    expect(request).toMatchObject({ method: 'connect', streamId: 'original-stream' });
    const result = (value: string) => JSON.stringify({ type: 'result', id, success: true, result: value });
    emit({ occurrence: occurrence + 1, frame: result('wrong') });
    emit({ occurrence, frame: result('right') });
    await expect(read).resolves.toBe('right');
    listener.abort();
    expect(remove).toHaveBeenCalledOnce();
    expect(closeRenderer).toHaveBeenCalledExactlyOnceWith(occurrence);
    emit({ occurrence, frame: result('late') });
    expect(notificationRuntime.snapshot()).toEqual([]);
  } finally { listener.abort(); stop(); mobileLinkspanRuntime.resume(); }
});

it('does not open a stale notification port after a delayed asset read', async () => {
  const listener = new AbortController(), open = vi.fn(), load = Promise.withResolvers<string>();
  const stop = observeNotificationRenderer(notificationRuntime, open, () => load.promise);
  try {
    const pending = prepareAndroidNotificationRenderer('webrtc', listener.signal);
    listener.abort();
    load.resolve('retired');
    await expect(pending).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  } finally { listener.abort(); stop(); }
});

it('prepares just the selected listener renderer before Home and uses it for the first background stream', async () => {
  const listener = new AbortController(), send = vi.fn(), started = vi.fn();
  const preparing = prepareAndroidNotificationRenderer('webrtc', listener.signal).then(started);
  try {
    await Promise.resolve();
    expect(started).not.toHaveBeenCalled();
    const [surface] = notificationRuntime.snapshot();
    expect(surface?.kind).toBe('webrtc');
    notificationRuntime.ready(surface!, send);
    await preparing;
    expect(send).not.toHaveBeenCalled();
    mobileLinkspanRuntime.suspend();
    const read = androidNotificationClients(listener.signal).webRtc.connect('https://paired.example', 'pinned', { signal: listener.signal });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(notificationRuntime.snapshot()).toEqual([surface]);
    notificationRuntime.settle(surface!, send.mock.calls[0]![0], true, 'connected');
    await expect(read).resolves.toBe('connected');
  } finally { listener.abort(); mobileLinkspanRuntime.resume(); }
});

it('retires a preparing listener without reusing its late WebView on another connection', async () => {
  const first = new AbortController(), second = new AbortController();
  const pending = prepareAndroidNotificationRenderer('webrtc', first.signal);
  const [retired] = notificationRuntime.snapshot();
  first.abort();
  await expect(pending).rejects.toThrow('suspended');
  const current = prepareAndroidNotificationRenderer('webrtc', second.signal);
  try {
    notificationRuntime.ready(retired!, vi.fn());
    const [replacement] = notificationRuntime.snapshot();
    expect(replacement).not.toBe(retired);
    notificationRuntime.fail(replacement!, 'did not start');
    await expect(current).rejects.toThrow('did not start');
  } finally { second.abort(); }
});

it('keeps only the Android listener bridge on Home and discards late results after replacing a listener', async () => {
  const first = new AbortController(), second = new AbortController();
  const connect = (signal: AbortSignal) => androidNotificationClients(signal).webRtc.connect('https://paired.example', 'pinned', { signal });
  const foreground = mobileLinkspanRuntime.request('webrtc', { method: 'connect', streamId: 'ordinary' });
  const failed = expect(foreground).rejects.toThrow('suspended');
  const pending = connect(first.signal);
  try {
    await vi.waitFor(() => expect(notificationRuntime.snapshot()).toHaveLength(1));
    mobileLinkspanRuntime.suspend();
    await failed;
    await expect(mobileLinkspanRuntime.request('webrtc', { method: 'connect', streamId: 'other' })).rejects.toMatchObject({ code: 'closed' });
    const original = notificationRuntime.snapshot()[0]!;
    const send = vi.fn(), dispose = vi.fn();
    notificationRuntime.ready(original, send, dispose);
    expect(send).toHaveBeenCalledWith(expect.any(Number), expect.objectContaining({ streamId: 'original-stream' }));
    expect(JSON.stringify(original)).not.toContain('private');
    expect(() => androidNotificationClients(second.signal)).toThrow('Another Android listener');
    const dropped = expect(pending).rejects.toThrow('suspended');
    first.abort();
    await dropped;
    expect(dispose).toHaveBeenCalledOnce();
    expect(notificationRuntime.snapshot()).toEqual([]);
    const next = connect(second.signal);
    await vi.waitFor(() => expect(notificationRuntime.snapshot()).toHaveLength(1));
    const current = notificationRuntime.snapshot()[0]!;
    const currentSend = vi.fn();
    notificationRuntime.ready(current, currentSend);
    const id = currentSend.mock.calls[0]![0];
    notificationRuntime.settle(original, id, true, 'stale');
    notificationRuntime.settle(current, id, true, 'confirmed');
    await expect(next).resolves.toBe('confirmed');
  } finally {
    first.abort(); second.abort(); mobileLinkspanRuntime.resume();
  }
});

it('loads only the requested native runtime and keeps locator secrets out of its public snapshot', async () => {
  const runtime = new MobileLinkspanRuntime();
  const request = { method: 'connect' as const, streamId: 'private-stream', args: { address: 'PRIVATE-PSK' } };
  const pending = runtime.request('tailcat', request);
  const [surface] = runtime.snapshot();
  expect(surface?.kind).toBe('tailcat');
  expect(JSON.stringify(runtime.snapshot())).not.toContain('PRIVATE-PSK');
  const send = vi.fn(), dispose = vi.fn(); runtime.ready(surface!, send, dispose);
  expect(send).toHaveBeenCalledWith(1, request);
  runtime.settle(surface!, 1, true, { connected: true });
  await expect(pending).resolves.toEqual({ connected: true });
  runtime.suspend(); expect(runtime.snapshot()).toEqual([]); expect(dispose).toHaveBeenCalledOnce();
});

it('retires pending streams on background and ignores replies from an old renderer occurrence', async () => {
  const runtime = new MobileLinkspanRuntime();
  const first = runtime.request('iroh', { method: 'connect', streamId: 'stream-a' });
  const rejected = expect(first).rejects.toThrow(/suspended/u);
  const [old] = runtime.snapshot(); runtime.suspend(); await rejected;
  await expect(runtime.request('iroh', { method: 'abort', streamId: 'stream-a' })).rejects.toThrow(/suspended/u);
  expect(runtime.snapshot()).toEqual([]); runtime.resume();
  const next = runtime.request('iroh', { method: 'connect', streamId: 'stream-b' });
  const [current] = runtime.snapshot();
  const oldSend = vi.fn(); runtime.ready(old!, oldSend);
  runtime.settle(old!, 2, true, { bytes: [99] });
  expect(oldSend).not.toHaveBeenCalled();
  runtime.ready(current!, () => {}); runtime.settle(current!, 2, true, { bytes: [1], done: false });
  await expect(next).resolves.toEqual({ bytes: [1], done: false });
  runtime.suspend();
});

it('retires the selected WebRTC engine with the original renderer on background', async () => {
  const runtime = new MobileLinkspanRuntime();
  const pending = runtime.request('webrtc', { method: 'connect', streamId: 'rtc-request', args: { origin: 'https://trusted.example', expectedPublicKey: 'private-pin-context' } });
  const rejected = expect(pending).rejects.toThrow(/suspended/u);
  const [surface] = runtime.snapshot(); expect(surface!.kind).toBe('webrtc');
  expect(JSON.stringify(runtime.snapshot())).not.toContain('private-pin-context');
  runtime.ready(surface!, () => {}, vi.fn()); runtime.suspend(); await rejected;
  expect(runtime.snapshot()).toEqual([]);
});

it('preserves only stable error codes and rejects oversized native frames', async () => {
  const runtime = new MobileLinkspanRuntime();
  await expect(runtime.request('iroh', { method: 'write', streamId: 'stream', args: 'secret'.repeat(200_000) })).rejects.toThrow(/large/u);
  expect(runtime.snapshot()).toEqual([]);
  const result = runtime.request('iroh', { method: 'connect', streamId: 'stream' });
  runtime.settle(runtime.snapshot()[0]!, 1, false, undefined, 'identity_mismatch');
  await expect(result).rejects.toMatchObject({ name: 'LinkspanError', code: 'identity_mismatch' });
  runtime.suspend();
});

it('retires requests when an attached or newly ready renderer cannot accept a message', async () => {
  const runtime = new MobileLinkspanRuntime();
  const queued = runtime.request('tailcat', { method: 'identity', streamId: '0'.repeat(32) });
  const rejected = expect(queued).rejects.toThrow(/renderer stopped/u);
  runtime.ready(runtime.snapshot()[0]!, () => { throw new Error('renderer missing'); });
  await rejected; expect(runtime.snapshot()).toEqual([]);
  const first = runtime.request('iroh', { method: 'connect', streamId: 'stream-one' });
  const [surface] = runtime.snapshot();
  let rendererPresent = true;
  runtime.ready(surface!, () => { if (!rendererPresent) throw new Error('renderer gone'); }); runtime.settle(surface!, 2, true, { done: true }); await first;
  runtime.ready(surface!, () => { throw new Error('cannot replace the live renderer'); });
  rendererPresent = false;
  const attached = runtime.request('iroh', { method: 'read', streamId: 'stream-two' });
  await expect(attached).rejects.toThrow(/renderer stopped/u);
  expect(runtime.snapshot()).toEqual([]);
  await expect(runtime.request('iroh', { method: 'abort', streamId: 'stream-one' })).resolves.toBeUndefined();
  await expect(runtime.request('iroh', { method: 'read', streamId: 'stream-one' })).rejects.toMatchObject({ code: 'closed' });
  expect(runtime.snapshot()).toEqual([]);
});
