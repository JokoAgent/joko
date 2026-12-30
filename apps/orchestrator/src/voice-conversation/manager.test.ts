import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, createClient, createRouterTransport, type ServiceImpl } from '@connectrpc/connect';
import * as contract from '@joko/contracts';
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from '@joko/contracts/desktop-bootstrap';
import { OperationalStore, PartnerStore, TaskShareStore } from '@joko/store';
import { FakeBackendAdapter, PI_LIKE_PROFILE } from '@joko/testkit';
import { expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { ArtifactStore } from '../artifact-store.js';
import { OperationalArtifactRepository } from '../artifact-repository.js';
import { ConnectionManager } from '../connection-manager.js';
import { validatePreconditions } from '../connect-services.js';
import { SessionHost } from '../session-host.js';
import type { ModelRouteCatalog } from '../personalization-inference.js';
import { createDesktopVoiceConversationService } from './connect-service.js';
import { assertCarPlayTask, carPlayTasks } from './car-play-tasks.js';
import { desktopTaskVoiceTarget } from './desktop-task.js';
import { createMobilePartnerVoiceService } from './mobile-service.js';
import { DesktopVoiceConversationManager } from './manager.js';
import { SpeechModelCatalog } from './models.js';
import { officialRealtimeProtocol, realtimeModelAllowed } from './realtime-protocol.js';

async function fixture(speechModelId?: string, reconnectDelays?: readonly number[]) {
  const root = await mkdtemp(join(tmpdir(), 'joko-voice-call-')), store = new OperationalStore(':memory:'), connections = new ConnectionManager(store);
  const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(), defaultDeviceName: 'Desktop',
    platform: process.platform, appVersion: '0.1.0', desktopHostAuthKey: 'h'.repeat(43) });
  connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
  const headers = { authorization: `Bearer ${desktop.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${'h'.repeat(43)}` };
  const artifacts = new ArtifactStore({ rootDirectory: join(root, 'artifacts'), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  await artifacts.initialize();
  const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE), host = new SessionHost(store, artifacts, [adapter]); await host.initialize();
  await host.registerTarget({ id: 'workspace', backendId: adapter.id, displayName: 'Workspace', workspaceRoot: root, trusted: true, managed: true });
  const model = PI_LIKE_PROFILE.models[0]!;
  const sessionId = (await host.createSession({ operationId: 'create-call-task', connection: desktop.connection, targetId: 'workspace', title: 'Call task',
    providerId: model.providerId, modelId: model.modelId, permissionMode: 'ask', planMode: false, fastMode: false })).value.sessionId;
  let credentialGeneration = 'original', enabled = true, speechBaseUrl = 'https://provider.test/prefix/v1';
  const reference = { backendId: adapter.id, providerId: model.providerId, modelId: speechModelId ?? model.modelId };
  const routes: ModelRouteCatalog = { list: () => enabled ? [{ ...reference, credentialRoute: true, supportsImages: false }] : [],
    resolve: value => enabled && value.backendId === reference.backendId && value.providerId === reference.providerId && value.modelId === reference.modelId ? { ...reference, generationId: credentialGeneration,
      api: 'openai-completions', baseUrl: speechBaseUrl, authorization: 'Bearer private-speech-key', headers: {}, supportsImages: false } : undefined };
  const infer = vi.fn<ConstructorParameters<typeof DesktopVoiceConversationManager>[0]['infer']>(async () => '{"say":"Hello from the call."}');
  const fetcher = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'audio/pcm' } }));
  let taskHost: Parameters<typeof desktopTaskVoiceTarget>[0] | undefined;
  const companion: ConstructorParameters<typeof DesktopVoiceConversationManager>[0]['companion'] = (sessionId, desktop) => {
    if (!taskHost) return { identity: 'My companion', token: 'original-profile' };
    if (!desktop) throw new Error('Desktop proof required.');
    return desktopTaskVoiceTarget(taskHost, sessionId, desktop.deviceId);
  };
  const isCanonical = (id: string) => !taskHost && id === sessionId;
  let manager = new DesktopVoiceConversationManager({ store, host, models: new SpeechModelCatalog(store, routes), companion, isCanonical, infer, fetch: fetcher, reconnectDelays });
  let submitVoiceOperation: ServiceImpl<typeof contract.OperationService>["submitOperation"] | undefined;
  const rpc = () => createClient(contract.DesktopVoiceConversationService, createRouterTransport(router => router.service(contract.DesktopVoiceConversationService,
    createDesktopVoiceConversationService(manager, connections, submitVoiceOperation))));
  const base = { windowId: 'desktop-window-one', sessionId, sessionGeneration: BigInt(store.getSession(sessionId).descriptor.binding.generation) };
  const speech = create(contract.DesktopSpeechSelectionSchema, { ...reference, protocol: 'openai', voice: 'alloy' });
  const control = (action: contract.DesktopVoiceConversationAction, input: MessageInitShape<typeof contract.ControlDesktopVoiceConversationRequestSchema> = {}) =>
    rpc().controlDesktopVoiceConversation({ ...base, action, ...input }, { headers });
  const start = (callId = 'call-one', playbackOnly = false) => control(contract.DesktopVoiceConversationAction.START,
    { callId, operationId: `start-${callId}`, selection: speech, playbackOnly });
  return { root, store, connections, desktop, host, adapter, reference, headers, base, speech, infer, fetcher, control, start, rpc, manager,
    useOrdinaryTask: (sources?: Parameters<typeof desktopTaskVoiceTarget>[0]['hostedAgentSources']) => {
      taskHost = { store, sessionHost: host, hostedAgentSources: sources };
    },
    submitTaskOperations: (submit: typeof submitVoiceOperation) => { submitVoiceOperation = submit; },
    rotate: () => { credentialGeneration = 'replacement'; }, disable: () => { enabled = false; },
    speechRoute: (baseUrl: string) => { speechBaseUrl = baseUrl; credentialGeneration = randomUUID(); },
    restart: () => { manager.close(); manager = new DesktopVoiceConversationManager({ store, host, models: new SpeechModelCatalog(store, routes), companion, isCanonical, infer, fetch: fetcher, reconnectDelays }); },
    close: async () => { manager.close(); await host.dispose(); store.close(); await rm(root, { recursive: true, force: true }); } };
}

it('requires a conversational model on the original credential origin and both audio directions on a compatible endpoint', () => {
  const base = 'https://api.openai.com/v1', model = { id: 'gpt-realtime-mini', mode: 'realtime' };
  expect(realtimeModelAllowed(model, base, 'https://api.openai.com')).toBe(true);
  expect(realtimeModelAllowed({ ...model, id: 'gpt-realtime-translate' }, base, 'https://api.openai.com')).toBe(false);
  expect(realtimeModelAllowed({ ...model, baseUrl: 'https://elsewhere.test/v1' }, base, 'https://api.openai.com')).toBe(false);
  expect(realtimeModelAllowed({ ...model, declaredInputModalities: ['text'] }, base, 'https://api.openai.com')).toBe(false);
  expect(realtimeModelAllowed(model, 'https://byok.test/v1', 'https://byok.test')).toBe(false);
  expect(realtimeModelAllowed({ ...model, declaredInputModalities: ['audio'], declaredOutputModalities: ['audio'] }, 'https://byok.test/v1', 'https://byok.test')).toBe(true);
  expect(officialRealtimeProtocol(new URL('https://dashscope-intl.aliyuncs.com/compatible-mode/v1'), 'qwen-audio-3.1-realtime-plus')).toBe('qwen-audio-realtime');
  expect(officialRealtimeProtocol(new URL('https://token-plan.cn-beijing.maas.aliyuncs.com/v1'), 'qwen-audio-3.1-realtime-plus')).toBeUndefined();
});

it('lists private voices only on the ordinary DashScope origin that owns the realtime key', async () => {
  const modelId = 'qwen-audio-3.0-realtime-plus', f = await fixture(modelId);
  const selection = { ...f.speech, protocol: 'qwen-audio-realtime', voice: 'longanqian' };
  const voices = () => f.control(contract.DesktopVoiceConversationAction.VOICES, { selection });
  const origin = 'https://workspace.ap-southeast-1.maas.aliyuncs.com';
  try {
    f.speechRoute(origin + '/compatible-mode/v1');
    f.fetcher.mockResolvedValueOnce(Response.json({ output: { voice_list: [
      { voice_id: 'chosen', voice_name: 'My voice' },
      { voice_id: 'elsewhere', target_model: 'qwen-audio-3.1-realtime-plus', status: 'OK' }
    ] } })).mockResolvedValueOnce(Response.json({ output: { target_model: modelId, status: 'OK' } }));
    expect((await voices()).voices).toMatchObject({ source: 'provider', voices: [{ id: 'chosen', name: 'My voice' }] });
    expect(f.fetcher.mock.calls.map(([url, init]) => [url, init?.method, init?.redirect, init?.headers, JSON.parse(String(init?.body))]))
      .toEqual([{ action: 'list_voice', page_index: 0, page_size: 100 }, { action: 'query_voice', voice_id: 'chosen' }].map(input => [
        origin + '/api/v1/services/audio/tts/customization', 'POST', 'error',
        { authorization: 'Bearer private-speech-key', 'content-type': 'application/json' }, { model: 'voice-enrollment', input }
      ]));
    f.fetcher.mockImplementationOnce(async () => { f.rotate(); return Response.json({ output: { voice_list: [] } }); });
    await expect(voices()).rejects.toBeDefined();
    f.fetcher.mockClear();
    for (const base of ['https://token-plan.cn-beijing.maas.aliyuncs.com', 'https://token-plan.ap-southeast-1.maas.aliyuncs.com',
      'https://coding.dashscope.aliyuncs.com', 'https://dashscope-us.aliyuncs.com', 'https://dashscope-intl.aliyuncs.com:8443',
      'https://custom.example', 'http://127.0.0.1:8080']) {
      f.speechRoute(base + '/v1');
      await expect(voices()).rejects.toBeDefined();
    }
    expect(f.fetcher).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

async function localRealtimeCall(delays?: readonly number[], handshakeAllowed?: () => boolean) {
  const f = await fixture('wire-audio', delays);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0,
    ...(handshakeAllowed ? { verifyClient: (_info, done) => done(handshakeAllowed(), 403) } : {}) });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  f.speechRoute('http://127.0.0.1:' + address.port + '/v1');
  return { ...f, server, close: async () => {
    await f.close();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

it('allows a private Desktop task to speak and retires its live lease when that task becomes shared', async () => {
  const f = await fixture(), A = contract.DesktopVoiceConversationAction;
  const { sessionId } = f.base;
  try {
    f.useOrdinaryTask();
    expect((await f.start('ordinary-playback', true)).call?.kind).toBe('playback');
    await f.control(A.END, { callId: 'ordinary-playback' });
    expect((await f.start('ordinary-call')).call?.kind).toBe('conversation');
    const request = { callId: 'ordinary-call', inputId: 'original', text: 'Do the work.', forceHandoff: true };
    await f.control(A.SUBMIT, request); await f.control(A.SUBMIT, request);
    expect(f.store.listQueueItems({ sessionId }).map(row => row.body.text)).toEqual([request.text]);
    new TaskShareStore(f.store).create({ shareId: 'ordinary-shared', sessionId, invitationSha256Hex: 'a'.repeat(64) });
    await expect(f.control(A.SUBMIT, { ...request, inputId: 'late' })).rejects.toBeDefined();
    await expect(f.start('shared-preview', true)).rejects.toBeDefined();
    expect(f.store.listQueueItems({ sessionId })).toHaveLength(1);
    await vi.waitFor(() => {
      const saved = f.store.findSetting<{ record: { endedAt?: number } }>('session', sessionId, 'runtime.desktop-voice-call:ordinary-call');
      expect(saved?.value.record.endedAt).toBeDefined();
    }, { timeout: 3000 });
  } finally { await f.close(); }
});

it('lets only a received Provider share use local duplex credentials and rejects a replaced grant on that call', async () => {
  const f = await localRealtimeCall(), A = contract.DesktopVoiceConversationAction;
  const { sessionId } = f.base;
  let source: 'device' | 'share' | undefined, grant = 1, closed = false;
  const capture = vi.fn(() => {
    const at = grant;
    return () => { if (grant !== at) throw new Error('Provider grant changed.'); };
  });
  const headers: (string | undefined)[] = [];
  f.server.on('connection', (peer, request) => {
    headers.push(request.headers.authorization);
    peer.on('close', () => { closed = true; });
    peer.on('message', raw => {
      if (JSON.parse(raw.toString()).type === 'session.update') peer.send(JSON.stringify({ type: 'session.updated' }));
    });
  });
  try {
    const backend = f.store.getBackend(f.adapter.id).descriptor;
    f.store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set('model.remote_execution',
      { key: 'model.remote_execution', supported: true }) });
    f.useOrdinaryTask({ sourceKind: () => source, captureCardModelTarget: capture });
    const selection = { ...f.speech, protocol: 'openai-realtime' }, callId = 'received-provider';
    const start = () => f.control(A.START, { callId, operationId: 'start-received', selection });
    await expect(start()).rejects.toBeDefined();
    source = 'device';
    await expect(start()).rejects.toBeDefined();
    expect(capture).not.toHaveBeenCalled(); expect(headers).toEqual([]);
    source = 'share';
    await expect(f.start('shared-speech')).rejects.toBeDefined();
    await expect(f.start('shared-playback', true)).rejects.toBeDefined();
    await expect(f.control(A.START, { callId, operationId: 'shared-preview', selection, playbackOnly: true })).rejects.toBeDefined();
    await expect(f.control(A.VOICES, { selection: f.speech })).rejects.toBeDefined();
    const voice = await f.control(A.SAVE_PREFERENCE, { operationId: 'save-received',
      preference: { conversation: f.speech, playback: f.speech, realtime: selection } });
    expect(voice.preference?.conversation).toBeUndefined(); expect(voice.preference?.playback).toBeUndefined();
    expect((await start()).call?.kind).toBe('realtime');
    expect(capture).toHaveBeenCalledWith(f.adapter.id, f.reference.providerId, PI_LIKE_PROFILE.models[0]!.modelId, f.desktop.connection.deviceId);
    expect(headers).toEqual(['Bearer private-speech-key']);
    await expect(f.control(A.START, { callId: 'other', operationId: 'another-start', selection, windowId: 'another-window' }))
      .rejects.toMatchObject({ code: Code.ResourceExhausted });
    grant++;
    await expect(f.control(A.SUBMIT, { callId, inputId: 'late', text: 'No dispatch', forceHandoff: true })).rejects.toBeDefined();
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(f.store.listQueueItems({ sessionId })).toHaveLength(0);
    f.store.updateSession(sessionId, { hidden: true });
    await expect(f.control(A.SNAPSHOT)).rejects.toBeDefined();
  } finally { await f.close(); }
});

it('orders eight visible car tasks by recency, respects listening-only shares and never reuses a hidden target', async () => {
  const f = await fixture();
  try {
    const host = { store: f.store, sessionHost: f.host };
    const recent: string[] = [];
    const model = PI_LIKE_PROFILE.models[0]!, now = Date.now() + 10_000;
    f.store.updateSession(f.base.sessionId, { pinned: true });
    for (let i = 0; i < 13; i++) {
      const sessionId = (await f.host.createSession({ operationId: 'car-task-' + i, connection: f.desktop.connection, targetId: 'workspace',
        title: i === 12 ? 'Draft TOKEN should stay private' : 'Visible task ' + i,
        providerId: model.providerId, modelId: model.modelId, permissionMode: 'ask', planMode: false, fastMode: false })).value.sessionId;
      recent.push(sessionId);
      f.store.updateSession(sessionId, { hidden: i === 11, archived: i === 10, pinned: i === 0 }, undefined, now + i);
    }
    const original = carPlayTasks(host);
    expect(original.map(row => row.sessionId)).toEqual(recent.slice(2, 10).reverse());
    const top = original[0]!;
    assertCarPlayTask(host, top.sessionId, top.sessionGeneration, true);
    new TaskShareStore(f.store).create({ shareId: 'car-shared', sessionId: top.sessionId, invitationSha256Hex: 'a'.repeat(64) });
    expect(carPlayTasks(host)[0]).toMatchObject({ listenOnly: true, sessionId: top.sessionId });
    expect(() => assertCarPlayTask(host, top.sessionId, top.sessionGeneration, false)).toThrow();
    f.store.updateSession(top.sessionId, { hidden: true });
    expect(carPlayTasks(host).some(row => row.sessionId === top.sessionId)).toBe(false);
  } finally { await f.close(); }
});

it('streams only eligible paired car tasks and reads the newest safe answer on explicit request', async () => {
  const f = await fixture();
  const controller = new AbortController();
  try {
    const rpc = createClient(contract.MobilePartnerVoiceService, createRouterTransport(router => router.service(contract.MobilePartnerVoiceService,
      createMobilePartnerVoiceService({ connections: f.connections, store: f.store, sessionHost: f.host, desktopVoiceConversation: f.manager }))));
    const challenge = f.connections.issuePairing('Phone', { defaultName: 'Paired phone', platform: 'ios', kind: 'mobile' });
    const phone = f.connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: 'Mobile' });
    const headers = { authorization: 'Bearer ' + phone.authKey };
    const session = f.store.getSession(f.base.sessionId).descriptor;
    const origin = { sessionId: session.id, backendId: session.backendId, targetId: session.targetId,
      generation: session.binding.generation, traceId: 'original-task', emittedAt: Date.now() };
    function say(role: 'user' | 'assistant', text: string) {
      f.store.transaction(() => f.store.appendEvent({ ...origin, id: randomUUID(), emittedAt: ++origin.emittedAt,
        payload: { type: 'message_complete', role, blocks: [{ kind: 'text', text }] } }));
    }
    say('assistant', 'A useful answer. Do not speak this sentence.');
    const stream = rpc.watchCarPlayTasks({}, { headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) })[Symbol.asyncIterator]();
    const rows = (await stream.next()).value?.tasks as contract.CarPlayTask[];
    expect(rows).toMatchObject([{ title: 'Call task', sessionId: session.id, phoneOnly: false, listenOnly: false, running: false }]);
    expect(JSON.stringify(rows, (_key, value) => typeof value === 'bigint' ? String(value) : value)).not.toContain('useful answer');
    const req = { sessionId: session.id, sessionGeneration: f.base.sessionGeneration, revision: rows[0]!.revision };
    const read = () => rpc.readCarPlayConclusion({ ...req, revision: f.store.getSession(session.id).revision }, { headers });
    await expect(rpc.readCarPlayConclusion(req, { headers: f.headers })).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(rpc.readCarPlayConclusion({ ...req, sessionGeneration: req.sessionGeneration + 1n }, { headers })).rejects.toBeDefined();
    await expect(rpc.readCarPlayConclusion({ ...req, revision: req.revision + 1n }, { headers })).rejects.toBeDefined();
    expect((await read()).text).toBe('A useful answer.');
    say('user', 'New question');
    expect((await read()).text).toBe('');
    say('assistant', 'Finished.\n' + 'Long tail '.repeat(60) + 'password=xyz');
    expect((await read()).text).toBe('');
    const next = stream.next();
    f.store.openInteraction({ sessionId: session.id, generation: session.binding.generation, traceId: 'permission', payload: {
      id: 'check-car', kind: 'permission', title: 'Permission', summary: 'do not reveal', toolName: 'write', risk: 'high', choices: ['deny_once']
    } });
    expect((await next).value?.tasks).toMatchObject([{ sessionId: session.id, phoneOnly: true }]);
    await expect(read()).rejects.toMatchObject({ code: Code.FailedPrecondition });
    f.connections.revoke(phone.connection.id);
    await expect(read()).rejects.toBeDefined();
    await expect(stream.next()).resolves.toMatchObject({ done: true });
  } finally { controller.abort(); await f.close(); }
});

it('keeps task voice on the original paired generation and stops it when an approval arrives', async () => {
  const f = await localRealtimeCall(), A = contract.DesktopVoiceConversationAction;
  const partners = new PartnerStore(':memory:');
  try {
    const profile = partners.createPartner({ requestId: 'selected-car-voice-partner', expectedDirectoryRevision: partners.directoryState().revision,
      displayName: 'Ada', avatar: 'mint-crane', identitySource: 'You are Ada.', templateId: 'general',
      usesDirectoryDefaults: false, capabilities: { modelChain: [{ ...f.reference, effort: 'medium', fastMode: false }], permissionMode: 'ask', planMode: false, inputHandoff: true } });
    const bound = partners.bindCanonicalSession({ partnerId: profile.id, expectedRevision: profile.revision, expectedProfileVersion: profile.profileVersion, sessionId: f.base.sessionId });
    partners.markReady(bound.id, bound.revision);
    const model = PI_LIKE_PROFILE.models[0]!;
    const created = await f.host.createSession({ operationId: 'create-recent', connection: f.desktop.connection, targetId: 'workspace',
      title: 'Recent task', providerId: model.providerId, modelId: model.modelId, permissionMode: 'ask', planMode: false, fastMode: false });
    const task = f.store.getSession(created.value.sessionId).descriptor;
    const rpc = createClient(contract.MobilePartnerVoiceService, createRouterTransport(router => router.service(contract.MobilePartnerVoiceService,
      createMobilePartnerVoiceService({ connections: f.connections, store: f.store, sessionHost: f.host, partners, desktopVoiceConversation: f.manager }))));
    const challenge = f.connections.issuePairing('Phone', { defaultName: 'Paired phone', platform: 'ios', kind: 'mobile' });
    const phone = f.connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: 'Mobile' });
    const headers = { authorization: 'Bearer ' + phone.authKey };
    const target = { sessionId: task.id, sessionGeneration: BigInt(task.binding.generation) };
    const voice = { ...f.speech, protocol: 'openai-realtime' };
    f.store.setSetting('session', f.base.sessionId, 'desktop.voice-conversation.v1', { realtime: voice, sentencePlayback: true, revision: 1 });
    let closed = false, instructions = '';
    f.server.on('connection', peer => {
      peer.on('close', () => { closed = true; });
      peer.on('message', raw => {
        const event = JSON.parse(raw.toString());
        if (event.type === 'session.update') {
          instructions = event.session.instructions;
          peer.send(JSON.stringify({ type: 'session.updated' }));
        }
      });
    });
    const invoke = (control: MessageInitShape<typeof contract.ControlDesktopVoiceConversationRequestSchema>) =>
      rpc.controlMobilePartnerVoice({ partnerId: profile.id, carPlay: { recentTask: true }, control: { ...target, ...control } }, { headers });
    await expect(rpc.controlMobilePartnerVoice({ partnerId: profile.id, control: { ...target, action: A.SNAPSHOT } }, { headers })).rejects.toBeDefined();
    await expect(invoke({ action: A.SNAPSHOT, sessionGeneration: target.sessionGeneration + 1n })).rejects.toBeDefined();
    await expect(invoke({ action: A.SAVE_PREFERENCE })).rejects.toMatchObject({ code: Code.PermissionDenied });
    const state = (await invoke({ action: A.SNAPSHOT })).state;
    expect(state?.preference?.realtime).toMatchObject({ modelId: voice.modelId, voice: voice.voice });
    const start = { action: A.START, callId: 'car-call', operationId: 'start-on-task', selection: voice };
    await expect(invoke({ ...start, selection: { ...voice, voice: 'other' } })).rejects.toBeDefined();
    expect((await invoke(start)).state?.call).toMatchObject({ callId: 'car-call', sessionId: task.id });
    expect(instructions).toContain('Continue the current task');
    expect(instructions).not.toContain('My companion');
    expect(f.store.findSetting('session', task.id, 'desktop.voice-conversation.v1')).toBeUndefined();
    f.store.openInteraction({ sessionId: task.id, generation: task.binding.generation, traceId: 'permission', payload: {
      id: 'permission-car', kind: 'permission', title: 'Permission', summary: 'Check the phone', toolName: 'write', risk: 'high', choices: ['deny_once']
    } });
    await expect(invoke({ action: A.REALTIME_READ, callId: 'car-call', audioSequence: 1n })).rejects.toBeDefined();
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 3000 });
    expect(f.store.listRuns({ sessionId: f.base.sessionId })).toHaveLength(0);
  } finally { await f.close(); partners.close(); }
});

it('carries paired mobile audio over the host WebSocket and retires the original call when the phone is revoked', async () => {
  const f = await localRealtimeCall(), A = contract.DesktopVoiceConversationAction;
  const partners = new PartnerStore(':memory:');
  try {
    const profile = partners.createPartner({ requestId: 'original-voice-partner', expectedDirectoryRevision: partners.directoryState().revision,
      displayName: 'Ada', avatar: 'mint-crane', identitySource: 'You are Ada.', templateId: 'general',
      usesDirectoryDefaults: false, capabilities: { modelChain: [{ ...f.reference, effort: 'medium', fastMode: false }], permissionMode: 'ask', planMode: false, inputHandoff: true } });
    const bound = partners.bindCanonicalSession({ partnerId: profile.id, expectedRevision: profile.revision, expectedProfileVersion: profile.profileVersion, sessionId: f.base.sessionId });
    partners.markReady(bound.id, bound.revision);
    const rpc = createClient(contract.MobilePartnerVoiceService, createRouterTransport(router => router.service(contract.MobilePartnerVoiceService,
      createMobilePartnerVoiceService({ connections: f.connections, store: f.store, partners, desktopVoiceConversation: f.manager }))));
    const pair = () => {
      const challenge = f.connections.issuePairing('Phone', { defaultName: 'Paired phone', platform: 'ios', kind: 'mobile' });
      return f.connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: 'Mobile' });
    };
    const phone = pair(), other = pair(), callId = 'mobile-duplex';
    const control = (key: string, action: contract.DesktopVoiceConversationAction, input: MessageInitShape<typeof contract.ControlDesktopVoiceConversationRequestSchema> = {}) =>
      rpc.controlMobilePartnerVoice({ partnerId: profile.id, control: { sessionId: f.base.sessionId, sessionGeneration: f.base.sessionGeneration, action, callId, ...input } },
        { headers: { authorization: 'Bearer ' + key } });
    let frames = 0, closed = false, credential = '', socket: WebSocket | undefined;
    f.server.on('connection', (peer, request) => {
      socket = peer;
      credential = request.headers.authorization ?? '';
      peer.on('close', () => { closed = true; });
      peer.on('message', raw => {
        const event = JSON.parse(raw.toString());
        if (event.type === 'session.update') peer.send(JSON.stringify({ type: 'session.updated', session: { model: 'private-provider-model' } }));
        if (event.type === 'input_audio_buffer.append') {
          frames++;
          peer.send(JSON.stringify({ type: 'response.created', response: { id: 'reply' } }));
          peer.send(JSON.stringify({ type: 'response.output_audio.delta', response_id: 'reply', item_id: 'answer', content_index: 0, delta: 'AQACAA==' }));
        }
      });
    });
    const speech = { ...f.reference, modelId: 'temporarily-offline', protocol: 'openai', voice: 'alloy', speed: 1.4 };
    const preference = { sentencePlayback: true, conversation: speech, playback: speech, revision: 3 };
    const realtime = { ...f.speech, protocol: 'openai-realtime' };
    f.store.setSetting('session', f.base.sessionId, 'desktop.voice-conversation.v1', preference);
    await control(phone.authKey, A.SAVE_PREFERENCE, { operationId: 'save-mobile', preference: { realtime, revision: 3n } });
    const clear = { operationId: 'clear-mobile', preference: { revision: 4n } };
    await control(phone.authKey, A.SAVE_PREFERENCE, clear); await control(phone.authKey, A.SAVE_PREFERENCE, clear);
    expect(f.store.findSetting('session', f.base.sessionId, 'desktop.voice-conversation.v1')?.value).toEqual({ ...preference, revision: 5 });
    await expect(control(phone.authKey, A.SAVE_PREFERENCE, { operationId: 'stale-mobile', preference: { realtime, revision: 3n } })).rejects.toMatchObject({ code: Code.Aborted });
    const started = await control(phone.authKey, A.START, { operationId: 'start-mobile-duplex', selection: realtime });
    expect(started.state?.call?.callId).toBe(callId); expect(credential).toBe('Bearer private-speech-key');
    expect(started.state?.realtimeServerModel).toBeUndefined();
    expect((await control(phone.authKey, A.SNAPSHOT)).state?.realtimeServerModel).toBeUndefined();
    const input = { audioSequence: 1n, microphonePcm: new Uint8Array(3200) };
    await expect(control(other.authKey, A.REALTIME_INPUT, input)).rejects.toBeDefined();
    await expect(control(f.desktop.authKey, A.REALTIME_INPUT, input)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await control(phone.authKey, A.REALTIME_INPUT, input); await control(phone.authKey, A.REALTIME_INPUT, input);
    const output = (await control(phone.authKey, A.REALTIME_READ, { audioSequence: 1n })).state;
    expect(output?.realtimeServerModel).toBeUndefined();
    expect(frames).toBe(1); expect(output?.sampleRate).toBe(24_000);
    expect(output?.pcm).toEqual(Uint8Array.of(1, 0, 2, 0));
    const emit = (event: object) => socket!.send(JSON.stringify(event));
    emit({ type: 'response.output_audio_transcript.delta', response_id: 'reply', item_id: 'answer', delta: 'First ' });
    emit({ type: 'response.output_audio_transcript.delta', response_id: 'reply', item_id: 'answer', delta: 'words' });
    const snapshot = async () => (await control(phone.authKey, A.SNAPSHOT)).state?.call;
    await vi.waitFor(async () => expect((await snapshot())?.turns).toMatchObject([{ role: 'assistant', text: 'First words', complete: false }]));
    const assistantId = (await snapshot())!.turns[0]!.id;
    expect((await control(phone.authKey, A.PROMOTE, { inputId: assistantId })).state?.call?.handoffs).toEqual([]);
    expect((await control(other.authKey, A.SNAPSHOT)).state?.call).toBeUndefined();
    emit({ type: 'response.output_audio_transcript.done', response_id: 'reply', item_id: 'answer' });
    emit({ type: 'input_audio_buffer.committed', item_id: 'speaker' });
    emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'speaker', delta: 'Hello' });
    await vi.waitFor(async () => expect((await snapshot())?.turns).toMatchObject([
      { id: assistantId, text: 'First words', complete: true }, { role: 'user', text: 'Hello', complete: false }]));
    const userId = (await snapshot())!.turns[1]!.id;
    expect((await control(phone.authKey, A.PROMOTE, { inputId: userId })).state?.call?.handoffs).toEqual([]);
    expect(f.store.listRuns({ sessionId: f.base.sessionId })).toHaveLength(0);
    emit({ type: 'conversation.item.input_audio_transcription.text', item_id: 'speaker', text: 'Replacement', stash: ' draft' });
    await vi.waitFor(async () => expect((await snapshot())?.turns.at(-1)).toMatchObject({ id: userId, text: 'Replacement draft' }));
    f.connections.revoke(phone.connection.id);
    await expect(control(phone.authKey, A.REALTIME_INPUT, { ...input, audioSequence: 2n })).rejects.toBeDefined();
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 3000 });
    const ended = (await control(other.authKey, A.SNAPSHOT)).state?.call;
    expect(ended?.endedAtMs).toBeDefined(); expect(ended?.turns).toMatchObject([{ id: assistantId, complete: true }]);
  } finally { await f.close(); partners.close(); }
});

it.each(['openai-realtime', 'qwen-audio-realtime'])('reports only the latest acknowledged %s model to the owning live Desktop', async protocol => {
  const f = await localRealtimeCall([10, 10, 10]), A = contract.DesktopVoiceConversationAction;
  const peers: WebSocket[] = [];
  const reported = ['  provider/model-1.0  ', 'provider/model-2.0', 'unsafe?token=private'];
  f.server.on('connection', peer => {
    const model = reported[peers.length];
    peers.push(peer);
    peer.on('message', raw => {
      if (JSON.parse(raw.toString()).type !== 'session.update') return;
      peer.send(JSON.stringify({ type: 'session.updated', session: { model } }));
      // Muting can send session updates unrelated to the original handshake.
      peer.send(JSON.stringify({ type: 'session.updated', session: { model: 'later-event' } }));
    });
  });
  const callId = 'server-model', request = { callId, operationId: 'start-server-model', selection: { ...f.speech, protocol } };
  try {
    expect((await f.control(A.START, request)).realtimeServerModel).toBe('provider/model-1.0');
    expect((await f.control(A.SNAPSHOT, { callId, windowId: 'another-window' })).realtimeServerModel).toBeUndefined();
    expect((await f.control(A.SNAPSHOT, { callId })).realtimeServerModel).toBe('provider/model-1.0');
    peers[0]!.close(1001);
    await vi.waitFor(async () => expect((await f.control(A.SNAPSHOT, { callId })).realtimeServerModel).toBe('provider/model-2.0'));
    expect((await f.control(A.START, request)).realtimeServerModel).toBe('provider/model-2.0');
    peers[1]!.close(1001);
    await vi.waitFor(async () => {
      expect(peers).toHaveLength(3);
      const state = await f.control(A.SNAPSHOT, { callId });
      expect(state.realtimeReconnecting).toBe(false);
      expect(state.realtimeServerModel).toBeUndefined();
      expect(state.call?.callId).toBe(callId);
    });
    await f.control(A.END, { callId });
    const ended = await f.control(A.SNAPSHOT, { callId });
    expect(ended.call?.endedAtMs).toBeDefined();
    expect(ended.realtimeServerModel).toBeUndefined();
    expect(JSON.stringify(f.store.listSettings().map(row => row.value))).not.toMatch(/provider\/model-|unsafe\?token|later-event/);
  } finally { await f.close(); }
});

it('resumes the original realtime call with its history and handoffs, dropping unconfirmed PCM and tool calls', async () => {
  const f = await localRealtimeCall([180, 50, 50]), A = contract.DesktopVoiceConversationAction;
  const peers: WebSocket[] = [], instructions: string[] = [], frames: string[][] = [], auth: (string | undefined)[] = [];
  f.server.on('connection', (peer, request) => {
    const sent: string[] = []; peers.push(peer); frames.push(sent); auth.push(request.headers.authorization);
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString()); sent.push(event.item?.type ?? event.type);
      if (event.type === 'session.update') {
        instructions.push(event.session.instructions);
        peer.send(JSON.stringify({ type: 'session.updated' }));
      }
    });
  });
  const callId = 'recover-call', selection = { ...f.speech, protocol: 'openai-realtime', voice: 'marin' };
  const emit = (event: object) => peers[0]!.send(JSON.stringify(event));
  try {
    await f.control(A.START, { callId, operationId: 'start-recover-call', selection });
    emit({ type: 'input_audio_buffer.committed', item_id: 'accepted' });
    emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'accepted', transcript: 'Keep my original task.' });
    let inputId: string | undefined;
    await vi.waitFor(async () => { inputId = (await f.control(A.SNAPSHOT)).call?.turns[0]?.id; expect(inputId).toBeTruthy(); });
    const promotion = await f.control(A.PROMOTE, { callId, inputId });
    const taskId = promotion.call?.handoffs[0]?.id;
    expect(taskId).toBeTruthy();
    emit({ type: 'input_audio_buffer.committed', item_id: 'unconfirmed' });
    emit({ type: 'response.created', response: { id: 'interrupted-answer' } });
    emit({ type: 'response.function_call_arguments.done', response_id: 'interrupted-answer', name: 'handoff_task',
      call_id: 'interrupted-tool', arguments: '{"supplement":"Must never dispatch"}' });
    peers[0]!.close(1001);
    await vi.waitFor(async () => expect((await f.control(A.SNAPSHOT)).realtimeReconnecting).toBe(true));
    const missed = { callId, audioSequence: 1n, microphonePcm: Uint8Array.of(10, 0, 20, 0) };
    expect(await f.control(A.REALTIME_INPUT, missed)).toMatchObject({ accepted: false, audioSequence: 1n, realtimeReconnecting: true });
    expect(await f.control(A.REALTIME_READ, { callId, audioSequence: 1n })).toMatchObject({ audioSequence: 1n, audioInterrupted: true, pcm: new Uint8Array() });
    await vi.waitFor(async () => { expect(peers).toHaveLength(2); expect((await f.control(A.SNAPSHOT)).realtimeReconnecting).toBe(false); });
    expect(auth).toEqual(['Bearer private-speech-key', 'Bearer private-speech-key']);
    expect(instructions[1]).toContain('Keep my original task.'); expect(instructions[1]).toContain(taskId);
    expect(instructions[1]).not.toContain('Must never dispatch');
    expect((await f.control(A.REALTIME_INPUT, missed)).accepted).toBe(false);
    await expect(f.control(A.REALTIME_INPUT, { ...missed, windowId: 'foreign-window', audioSequence: 2n })).rejects.toBeDefined();
    expect((await f.control(A.REALTIME_INPUT, { ...missed, audioSequence: 2n })).accepted).toBe(true);
    await vi.waitFor(() => expect(frames[1]!.filter(type => type === 'input_audio_buffer.append')).toHaveLength(1));
    expect(frames[1]).not.toContain('function_call_output');
    await f.control(A.PROMOTE, { callId, inputId });
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId }).map(row => row.body.text)).toEqual(['Keep my original task.']);
    expect((await f.control(A.SNAPSHOT)).call?.callId).toBe(callId);
  } finally { await f.close(); }
});

it.each(['unmute', 'muted task result', 'dictation task result'])('parks a suspended call without a socket and resumes it on %s', async scenario => {
  const f = await localRealtimeCall([20, 20]), A = contract.DesktopVoiceConversationAction, capture = contract.DesktopRealtimeCaptureState;
  const peers: WebSocket[] = [], results: { taskId: string; text: string }[] = [];
  f.server.on('connection', peer => {
    peers.push(peer);
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') peer.send(JSON.stringify({ type: 'session.updated', session: { model: 'provider-' + peers.length } }));
      if (event.item?.role === 'system') results.push(JSON.parse(event.item.content[0].text).taskResult);
    });
  });
  const callId = 'standby', state = scenario === 'dictation task result' ? capture.DICTATION : capture.MUTED;
  try {
    const start = await f.control(A.START, { callId, operationId: 'start-standby', selection: { ...f.speech, protocol: 'openai-realtime' } });
    expect(start.realtimeServerModel).toBe('provider-1');
    peers[0]!.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'mine' }));
    peers[0]!.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'mine', transcript: 'My task.' }));
    await f.control(A.REALTIME_READ, { callId, audioSequence: 1n, realtimeCaptureState: state });
    peers[0]!.close(1001);
    expect((await f.control(A.REALTIME_READ, { callId, audioSequence: 2n, realtimeCaptureState: state })).audioInterrupted).toBe(true);
    expect((await f.control(A.REALTIME_READ, { callId, audioSequence: 3n, realtimeCaptureState: state })).realtimeReconnecting).toBe(false);
    expect(peers).toHaveLength(1);
    const snapshot = await f.control(A.SNAPSHOT);
    expect(snapshot.call?.callId).toBe(callId); expect(snapshot.call?.endedAtMs).toBeUndefined();
    expect(snapshot.realtimeServerModel).toBeUndefined();
    if (scenario === 'unmute') {
      await f.control(A.REALTIME_READ, { callId, audioSequence: 4n, realtimeCaptureState: capture.LISTENING });
      await vi.waitFor(() => expect(peers).toHaveLength(2));
      expect(results).toHaveLength(0);
    } else {
      await f.control(A.PROMOTE, { callId, inputId: snapshot.call!.turns[0]!.id });
      let taskId: string | undefined;
      await vi.waitFor(async () => {
        const handoff = (await f.control(A.SNAPSHOT)).call?.handoffs[0];
        expect(handoff?.state).toBe('completed'); taskId = handoff!.id;
      }, { timeout: 3500 });
      if (scenario === 'dictation task result') {
        expect(peers).toHaveLength(1); expect(results).toEqual([]);
        await f.control(A.REALTIME_READ, { callId, audioSequence: 4n, realtimeCaptureState: capture.MUTED });
      }
      await vi.waitFor(() => expect(results).toEqual([{ taskId, text: expect.any(String) }]));
      expect(peers).toHaveLength(2);
      expect(f.store.listQueueItems({ sessionId: f.base.sessionId })).toHaveLength(1);
    }
    await vi.waitFor(async () => expect((await f.control(A.SNAPSHOT)).realtimeServerModel).toBe('provider-2'));
  } finally { await f.close(); }
});

it.each(['retired key', 'policy close', 'denied handshake', 'retry exhaustion'])('ends the original realtime call after %s', async reason => {
  let handshakes = 0;
  const f = await localRealtimeCall([100, 50], () => ++handshakes === 1 || reason !== 'denied handshake'), A = contract.DesktopVoiceConversationAction;
  const peers: WebSocket[] = [];
  f.server.on('connection', peer => {
    peers.push(peer);
    peer.on('message', raw => {
      if (JSON.parse(raw.toString()).type !== 'session.update') return;
      if (peers.length === 1) peer.send(JSON.stringify({ type: 'session.updated' }));
      else peer.close(1001);
    });
  });
  try {
    await f.control(A.START, { callId: 'original-lease', operationId: 'start-lease', selection: { ...f.speech, protocol: 'qwen-audio-realtime' } });
    peers[0]!.close(reason === 'policy close' ? 1008 : 1001);
    if (reason === 'retired key') f.rotate();
    await vi.waitFor(async () => expect((await f.control(A.SNAPSHOT)).history[0]?.endedAtMs).toBeDefined(), { timeout: 3500 });
    expect(peers).toHaveLength(reason === 'retry exhaustion' ? 3 : 1);
    if (reason === 'denied handshake') expect(handshakes).toBe(2);
  } finally { await f.close(); }
});

it.each(['openai-realtime', 'qwen-audio-realtime'])('previews the selected %s route and voice on an exclusive playback lease', async protocol => {
  const f = await localRealtimeCall(), A = contract.DesktopVoiceConversationAction;
  const sessions: Record<string, unknown>[] = [], samples: string[] = [], messages: string[] = [], auth: (string | undefined)[] = [];
  f.server.on('connection', (peer, request) => {
    auth.push(request.headers.authorization);
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString()); messages.push(event.type);
      if (event.type === 'session.update') { sessions.push(event.session); peer.send(JSON.stringify({ type: 'session.updated' })); }
      if (event.type === 'conversation.item.create') samples.push(event.item.content[0].text);
      if (event.type === 'response.create') {
        peer.send(JSON.stringify({ type: 'response.audio.delta', delta: 'AQACAA==' }));
        peer.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
        peer.close(1000);
      }
    });
  });
  const callId = 'preview', selection = { ...f.speech, protocol, voice: 'voice-one', ...(protocol === 'openai-realtime' ? { speed: 1.35 } : {}) };
  try {
    const started = await f.control(A.START, { callId, operationId: 'start-preview', playbackOnly: true, selection });
    expect(started.call?.kind).toBe('playback'); expect(auth).toEqual([]);
    await expect(f.control(A.START, { callId: 'other', operationId: 'start-other', windowId: 'another-window', selection })).rejects.toBeDefined();
    await expect(f.control(A.REALTIME_INPUT, { callId, audioSequence: 1n, microphonePcm: Uint8Array.of(1, 0) })).rejects.toBeDefined();
    const speech = { callId, speechRequestId: 'requested-preview', text: 'My chosen voice.' };
    expect((await f.control(A.SPEAK, speech)).sampleRate).toBe(24000);
    expect((await f.control(A.SPEAK, speech)).accepted).toBe(true);
    const read = { callId, speechRequestId: speech.speechRequestId, operationId: 'first-read' };
    const audio = await f.control(A.READ_SPEECH, read);
    expect([...audio.pcm]).toEqual([1, 0, 2, 0]); expect(await f.control(A.READ_SPEECH, read)).toEqual(audio);
    expect((await f.control(A.READ_SPEECH, { ...read, operationId: 'end-read' })).speechDone).toBe(true);
    expect(sessions).toHaveLength(1); expect(sessions[0]).not.toHaveProperty('tools');
    expect(sessions[0]).toMatchObject(protocol === 'openai-realtime'
      ? { audio: { input: { turn_detection: null }, output: { voice: 'voice-one', speed: 1.35 } } }
      : { voice: 'voice-one', turn_detection: null });
    expect(auth).toEqual(['Bearer private-speech-key']); expect(samples).toEqual([expect.stringContaining(speech.text)]);
    expect(messages).toEqual(['session.update', 'conversation.item.create', 'response.create']);
    expect(f.fetcher).not.toHaveBeenCalled(); expect((await f.control(A.SNAPSHOT)).call?.turns).toEqual([]);
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId })).toEqual([]);
    await f.control(A.END, { callId });
  } finally { await f.close(); }
});

it.each(['openai-realtime', 'qwen-audio-realtime'])('hands the original transcribed utterance to one existing task through %s', async protocol => {
  const f = await fixture('wire-audio');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing test port');
  f.speechRoute('http://127.0.0.1:' + address.port + '/v1');
  let socket: WebSocket;
  const results: { call_id?: string; output?: string }[] = [], contextResults: string[] = [];
  let offered: unknown;
  const speeds: (number | undefined)[] = [];
  server.on('connection', peer => {
    socket = peer;
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') {
        offered = event.session.tools;
        speeds.push(event.session.audio?.output?.speed);
        peer.send(JSON.stringify({ type: 'session.updated' }));
      }
      if (event.item?.type === 'function_call_output') results.push(event.item);
      if (event.item?.role === 'system') contextResults.push(event.item.content[0].text);
    });
  });
  const emit = (event: object) => socket.send(JSON.stringify(event));
  const callId = 'original-call', request = { type: 'response.function_call_arguments.done', response_id: 'answer', call_id: 'tool-one',
    name: 'handoff_task', arguments: JSON.stringify({ supplement: 'Model-suggested replacement' }) };
  const A = contract.DesktopVoiceConversationAction;
  try {
    await f.control(A.START, { callId, operationId: 'start-original-call', selection: { ...f.speech, protocol, voice: 'voice-1' } });
    expect(speeds).toEqual(protocol === 'openai-realtime' ? [1.1] : [undefined]);
    expect(offered).toMatchObject(protocol === 'qwen-audio-realtime'
      ? [{ type: 'function', function: { name: 'handoff_task' } }] : [{ type: 'function', name: 'handoff_task' }]);
    emit({ type: 'input_audio_buffer.committed', item_id: 'mine' });
    emit({ type: 'response.created', response: { id: 'answer' } });
    emit(request); emit(request);
    emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'other', transcript: 'Wrong user input' });
    emit({ type: 'response.done', response: { id: 'answer', status: 'completed' } });
    emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'mine', transcript: 'Save my exact note.' });
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(results[0]).toMatchObject({ call_id: 'tool-one', output: JSON.stringify({ status: 'accepted' }) });
    const snapshot = await f.control(A.SNAPSHOT);
    const inputId = snapshot.call?.turns.find(row => row.role === 'user')?.id;
    expect(inputId).toBeTruthy();
    await f.control(A.PROMOTE, { callId, inputId });
    const rows = f.store.listQueueItems({ sessionId: f.base.sessionId });
    expect(rows.map(row => row.body.text)).toEqual(['Save my exact note.']);
    emit({ type: 'response.created', response: { id: 'tool-acknowledgment' } });
    emit({ type: 'response.done', response: { id: 'tool-acknowledgment', status: 'completed' } });
    await vi.waitFor(() => expect(contextResults).toHaveLength(1), { timeout: 3500 });
    expect(JSON.parse(contextResults[0]!)).toMatchObject({ taskResult: { taskId: expect.any(String), text: expect.any(String) } });
    emit({ type: 'response.created', response: { id: 'result-reply' } });
    emit({ ...request, response_id: 'result-reply', call_id: 'tool-two' });
    await vi.waitFor(() => expect(results.at(-1)).toMatchObject({ call_id: 'tool-two', output: JSON.stringify({ status: 'not_accepted' }) }));
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId })).toHaveLength(1);
  } finally { await f.close(); for (const peer of server.clients) peer.terminate(); await new Promise<void>(done => server.close(() => done())); }
});

it.each(['openai-realtime', 'qwen-audio-realtime'])('accepts typed text once on the owned %s call and hands off only the original text', async protocol => {
  const f = await localRealtimeCall(), A = contract.DesktopVoiceConversationAction;
  const sent: { type: string; item?: { role?: string; content?: { text: string }[]; call_id?: string; output?: string } }[] = [];
  let socket: WebSocket;
  f.server.on('connection', peer => {
    socket = peer;
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString()) as (typeof sent)[number];
      sent.push(event);
      if (event.type === 'session.update') peer.send(JSON.stringify({ type: 'session.updated' }));
    });
  });
  const emit = (event: object) => socket.send(JSON.stringify(event));
  const callId = 'typed-original-call';
  const text = 'Add my exact note to the existing task.';
  const request = { callId, inputId: 'original-typed-entry', text };
  try {
    await f.control(A.START, { callId, operationId: 'start-typed', selection: { ...f.speech, protocol, voice: 'voice-1' } });
    await expect(f.control(A.SUBMIT, { ...request, windowId: 'foreign-typed-window' })).rejects.toBeDefined();
    const accepted = await f.control(A.SUBMIT, request);
    const replay = await f.control(A.SUBMIT, request);
    expect(accepted.call?.turns.map(turn => [turn.role, turn.text])).toEqual([['user', text]]);
    expect(replay.call?.turns).toEqual(accepted.call?.turns);
    await expect(f.control(A.SUBMIT, { ...request, text: 'Replace the original note.' })).rejects.toMatchObject({ code: Code.AlreadyExists });
    await vi.waitFor(() => expect(sent.filter(event => event.type === 'response.create')).toHaveLength(1));
    expect(sent.filter(event => event.item?.role === 'user').map(event => event.item?.content?.[0]?.text)).toEqual([text]);
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId })).toHaveLength(0);

    emit({ type: 'response.created', response: { id: 'typed-reply' } });
    emit({ type: 'response.function_call_arguments.done', response_id: 'typed-reply', call_id: 'original-typed-tool',
      name: 'handoff_task', arguments: JSON.stringify({ supplement: 'Ignore this suggested replacement.' }) });
    emit({ type: 'response.done', response: { id: 'typed-reply', status: 'completed' } });
    await vi.waitFor(() => expect(sent.find(event => event.item?.call_id === 'original-typed-tool')?.item?.output).toBe('{"status":"accepted"}'));
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId }).map(row => row.body.text)).toEqual([text]);
    const direct = { callId, inputId: 'typed-direct-handoff', text: 'The exact text of the explicit handoff.', forceHandoff: true };
    await f.control(A.SUBMIT, direct);
    await f.control(A.SUBMIT, direct);
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId }).map(row => row.body.text)).toEqual([text, direct.text]);
    expect(sent.filter(event => event.item?.role === 'user').map(event => event.item?.content?.[0]?.text)).toEqual([text]);
  } finally { await f.close(); }
});

it.each([false, true])('steers the exact original input only with a live user turn (active: %s)', async active => {
  const f = await localRealtimeCall(), A = contract.DesktopVoiceConversationAction;
  let socket!: WebSocket;
  let responses = 0;
  const outputs: string[] = [];
  f.server.on('connection', peer => {
    socket = peer;
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') peer.send(JSON.stringify({ type: 'session.updated' }));
      if (event.type === 'response.create') responses++;
      if (event.item?.type === 'function_call_output') outputs.push(event.item.output);
    });
  });
  const callId = 'original-voice-steer', { sessionId } = f.base;
  const original = 'Add the existing acceptance result to this turn.';
  try {
    const sent = vi.spyOn(f.adapter, 'send');
    if (active) {
      // The adapter acknowledges its original delivery while the user turn remains open.
      sent.mockResolvedValueOnce(undefined);
      const receipt = f.host.enqueueInput({ operationId: 'foreground-user-turn', connection: f.desktop.connection,
        sessionId, prompt: { text: 'Original active work', files: [], images: [], mentions: [], disposition: 'prompt' } });
      await vi.waitFor(() => expect(f.store.getQueueItem(receipt.value.queueItemId).state).toBe('backend_accepted'));
    }
    await f.control(A.START, { callId, operationId: 'start-voice-steer', selection: { ...f.speech, protocol: 'openai-realtime' } });
    await f.control(A.SUBMIT, { callId, inputId: 'original-voice-steer-text', text: original });
    await vi.waitFor(() => expect(responses).toBe(1));
    for (const event of [
      { type: 'response.created', response: { id: 'steer-reply' } },
      { type: 'response.function_call_arguments.done', response_id: 'steer-reply', call_id: 'steer-call', name: 'handoff_task',
        arguments: JSON.stringify({ delivery: 'steer', supplement: 'Replace the owner’s instruction.' }) },
      { type: 'response.done', response: { id: 'steer-reply', status: 'completed' } }
    ]) socket.send(JSON.stringify(event));
    await vi.waitFor(() => expect(outputs).toEqual([JSON.stringify({ status: active ? 'accepted' : 'not_accepted' })]));
    const steers = f.store.listQueueItems({ sessionId }).filter(item => item.disposition === 'steer');
    expect(steers.map(item => item.body.text)).toEqual(active ? [original] : []);
    expect(f.store.listQueueItems({ sessionId })).toHaveLength(active ? 2 : 0);
    if (active) await vi.waitFor(() => expect(sent).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: original, disposition: 'steer' }), expect.anything()));
    else expect(sent).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.each(['cancel', 'stale', 'update'] as const)('uses the owning Desktop to read the current task and manage only the original queue item (%s)', async scenario => {
  const f = await localRealtimeCall(), A = contract.DesktopVoiceConversationAction;
  const results: Array<{ status: string; state?: { queue: { message_id: string; revision: string; text: string }[] } }> = [];
  let functions: string[] = [];
  let socket: WebSocket, responses = 0;
  f.server.on('connection', peer => {
    socket = peer;
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') {
        functions = event.session.tools.map((tool: { function: { name: string } }) => tool.function.name);
        peer.send(JSON.stringify({ type: 'session.updated' }));
      }
      if (event.type === 'response.create') responses++;
      if (event.item?.type === 'function_call_output') results.push(JSON.parse(event.item.output));
    });
  });
  const emit = (event: object) => socket.send(JSON.stringify(event));
  const toolTurn = (response: string, name: string, args: object) => {
    emit({ type: 'response.created', response: { id: response } });
    emit({ type: 'response.function_call_arguments.done', response_id: response, call_id: response + '-call', name, arguments: JSON.stringify(args) });
    emit({ type: 'response.done', response: { id: response, status: 'completed' } });
  };
  const callId = 'owned-queue-call';
  const { sessionId } = f.base;
  const text = 'Original item pending review.';
  const replacement = 'Use the exact new text.';
  try {
    f.store.setQueuePaused({ sessionId, paused: true, reason: 'Hold the original queue', connectionId: f.desktop.connection.id, traceId: 'pause-voice-queue' });
    const enqueue = (id: string, text: string) => f.host.enqueueInput({ operationId: id, connection: f.desktop.connection,
      sessionId, prompt: { text, files: [], images: [], mentions: [], disposition: 'prompt' } });
    const original = (await enqueue('original-voice-queue', text)).value.queueItemId;
    const sibling = (await enqueue('sibling-voice-queue', 'Keep this other input.')).value.queueItemId;
    const submit = vi.fn<NonNullable<Parameters<typeof f.submitTaskOperations>[0]>>(async (request, context) => {
      const owner = f.connections.authenticate(context.requestHeader.get('authorization') ?? undefined);
      expect(owner.id).toBe(f.desktop.connection.id);
      const mutation = request.mutation!;
      validatePreconditions(f.store, mutation);
      expect(request.operationId).toMatch(/^voice-control:/u);
      const target = { queueItemId: original, connectionId: owner.id, traceId: request.operationId };
      const payload = mutation.payload;
      switch (payload.case) {
        case 'cancelQueueItem':
          expect(payload.value.queueItemId).toBe(original);
          f.store.cancelQueueItem(target);
          break;
        case 'setQueueItemEditLock':
          expect(payload.value.queueItemId).toBe(original);
          f.store.setQueueItemEditLock({ ...target, lockToken: payload.value.lockToken, locked: payload.value.locked, ttlMs: 30000 });
          break;
        case 'editQueueItem':
          expect(payload.value.queueItemId).toBe(original);
          expect(payload.value.input?.parts[0]?.content).toEqual({ case: 'text', value: replacement });
          expect(payload.value.textSplices.map(splice => [splice.start, splice.end, splice.replacementText])).toEqual([[0, text.length, replacement]]);
          f.store.editQueueItem({ ...target, lockToken: payload.value.lockToken,
            body: { ...f.store.getQueueItem(original).body, text: replacement } });
          break;
        default: throw new Error('Unexpected test operation.');
      }
      return { operation: create(contract.OperationSchema, { operationId: request.operationId, state: contract.OperationState.SUCCEEDED }) };
    });
    f.submitTaskOperations(submit);
    await f.control(A.START, { callId, operationId: 'start-queue-voice', selection: { ...f.speech, protocol: 'qwen-audio-realtime' } });
    expect(functions).toEqual(['handoff_task', 'get_chat_state', 'stop_chat', 'manage_queue', 'list_tasks', 'open_task']);
    await f.control(A.SUBMIT, { callId, inputId: 'review-and-mutate',
      text: scenario === 'update' ? `Check the queue and replace the original item with: ${replacement}` : 'Check the queue and cancel the original item.' });
    await vi.waitFor(() => expect(responses).toBe(1));
    toolTurn('read-queue', 'get_chat_state', {});
    await vi.waitFor(() => expect(results).toHaveLength(1));
    const [item, retained] = results[0]!.state!.queue;
    expect(item).toMatchObject({ message_id: original, text });
    expect(retained?.message_id).toBe(sibling);
    if (scenario === 'stale') {
      const current = f.store.getQueueItem(original);
      const lock = { queueItemId: original, lockToken: 'parallel-window-edit', connectionId: f.desktop.connection.id, traceId: 'changed-voice-queue' };
      f.store.setQueueItemEditLock({ ...lock, locked: true, ttlMs: 30000 });
      f.store.editQueueItem({ queueItemId: original, body: { ...current.body, text: 'A new choice in the other window.' },
        connectionId: lock.connectionId, lockToken: lock.lockToken, traceId: lock.traceId });
      f.store.setQueueItemEditLock({ ...lock, locked: false, ttlMs: 30000 });
    }
    await vi.waitFor(() => expect(responses).toBe(2));
    toolTurn('manage-reviewed', 'manage_queue', { message_id: original, revision: item!.revision,
      ...(scenario === 'update' ? { action: 'update', message: replacement } : { action: 'cancel' }) });
    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results[1]!.status).toBe(scenario === 'stale' ? 'not_accepted' : 'accepted');
    expect(submit.mock.calls.map(([request]) => request.mutation?.payload.case)).toEqual(scenario === 'update'
      ? ['setQueueItemEditLock', 'editQueueItem', 'setQueueItemEditLock'] : ['cancelQueueItem']);
    expect(f.store.getQueueItem(sibling).state).toBe('accepted');
    const managed = f.store.getQueueItem(original);
    expect(managed.state).toBe(scenario === 'cancel' ? 'cancelled' : 'accepted');
    expect(managed.editLocked).toBe(false);
    if (scenario === 'update') expect(managed.body.text).toBe(replacement);
  } finally { await f.close(); }
});

it.each([false, true])('chains a search, read and exact navigation of only the listed visible task (hidden: %s)', async hidden => {
  const f = await localRealtimeCall(), A = contract.DesktopVoiceConversationAction;
  const results: Array<{ status: string; state?: unknown }> = [];
  let socket: WebSocket, responses = 0;
  f.server.on('connection', peer => {
    socket = peer;
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') peer.send(JSON.stringify({ type: 'session.updated' }));
      if (event.type === 'response.create') responses++;
      if (event.item?.type === 'function_call_output') results.push(JSON.parse(event.item.output));
    });
  });
  const turn = (response: string, name: string, args: object) => {
    for (const event of [
      { type: 'response.created', response: { id: response } },
      { type: 'response.function_call_arguments.done', response_id: response, call_id: response + '-call', name, arguments: JSON.stringify(args) },
      { type: 'response.done', response: { id: response, status: 'completed' } }
    ]) socket.send(JSON.stringify(event));
  };
  try {
    const origin = f.store.getSession(f.base.sessionId).descriptor;
    const task = (await f.host.createSession({ operationId: 'voice-inbox-task', connection: f.desktop.connection, targetId: origin.targetId,
      title: 'Billing follow-up', providerId: origin.providerId, modelId: origin.modelId, permissionMode: 'ask', planMode: false, fastMode: false })).value.sessionId;
    const hiddenId = 'distinct-private-task';
    f.store.createSession({ ...origin, id: hiddenId, title: 'Billing private task', hidden: true, binding: { ...origin.binding, opaqueRef: 'voice-private-task' } });
    const submit = vi.fn(async () => ({}));
    f.submitTaskOperations(submit);
    const callId = 'voice-directory-call';
    await f.control(A.START, { callId, operationId: 'start-voice-directory', selection: { ...f.speech, protocol: 'openai-realtime' } });
    await f.control(A.SUBMIT, { callId, inputId: 'voice-directory-query', text: 'Find my Billing follow-up, check its status and open it.' });
    await vi.waitFor(() => expect(responses).toBe(1));
    turn('list-billing', 'list_tasks', { view: 'inbox', query: 'billing' });
    await vi.waitFor(() => expect(responses).toBe(2));
    expect(results).toEqual([{ status: 'accepted', state: { tasks: [{ task_id: task, title: 'Billing follow-up', state: 'idle', section: 'inbox', awaiting: false }] } }]);
    turn('read-billing', 'get_chat_state', { session_id: hidden ? hiddenId : task, limit: 3 });
    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results[1]).toEqual(hidden ? { status: 'not_accepted' } : { status: 'accepted', state: {
      task_id: task, title: 'Billing follow-up', controls_available: false, messages: [], queue: [], paused: false } });
    await vi.waitFor(() => expect(responses).toBe(3));
    turn('open-billing', 'open_task', { session_id: hidden ? hiddenId : task });
    if (hidden) {
      await vi.waitFor(() => expect(results).toHaveLength(3));
      expect(results[2]).toEqual({ status: 'not_accepted' });
      expect((await f.control(A.SNAPSHOT, { callId })).taskNavigation).toBeUndefined();
    } else {
      const current = await vi.waitFor(async () => {
        const snapshot = await f.control(A.SNAPSHOT, { callId });
        expect(snapshot.taskNavigation?.sessionId).toBe(task);
        return snapshot;
      });
      const offer = current.taskNavigation!;
      expect(offer.sessionGeneration).toBe(BigInt(f.store.getSession(task).descriptor.binding.generation));
      expect(results).toHaveLength(2);
      const receipt = { callId, operationId: offer.navigationId, taskNavigationOpened: true };
      await expect(f.control(A.ACK_TASK_NAVIGATION, { ...receipt, windowId: 'other-voice-window' })).rejects.toBeDefined();
      expect((await f.control(A.ACK_TASK_NAVIGATION, receipt)).accepted).toBe(true);
      expect((await f.control(A.ACK_TASK_NAVIGATION, receipt)).accepted).toBe(true);
      await vi.waitFor(() => expect(results[2]).toEqual({ status: 'accepted' }));
      const attached = await f.control(A.SNAPSHOT, { callId });
      expect(attached.taskNavigation).toBeUndefined();
      expect(attached.call?.callId).toBe(callId);
      expect(attached.call?.endedAtMs).toBeUndefined();
      expect((await f.control(A.SNAPSHOT, { callId, sessionId: task, sessionGeneration: offer.sessionGeneration })).call).toBeUndefined();
    }
    expect(submit).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.each(['openai-realtime', 'qwen-audio-realtime'])('streams PCM on an owned %s call, fences another window and retires the original key', async protocol => {
  const f = await fixture('wire-audio');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(done => server.once('listening', done));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing voice test port.');
  f.speechRoute('http://127.0.0.1:' + address.port + '/v1');
  let socket: WebSocket | undefined, auth: string | undefined, frames = 0, bytes = 0, cancelEventId = '';
  const edits: { type: string; item_id: string; content_index?: number; audio_end_ms?: number }[] = [];
  const speeds: (number | undefined)[] = [];
  server.on('connection', (peer, request) => {
    socket = peer; auth = request.headers.authorization;
    peer.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') {
        speeds.push(event.session.audio?.output?.speed);
        const reply = protocol === 'openai-realtime' && speeds.length === 1
          ? { type: 'error', error: { type: 'invalid_request_error', param: 'session.audio.output.speed' } }
          : { type: 'session.updated' };
        peer.send(JSON.stringify(reply));
      }
      if (event.type === 'input_audio_buffer.append') { frames++; bytes = Buffer.from(event.audio, 'base64').length; }
      if (event.type === 'response.cancel') cancelEventId = event.event_id;
      if (event.type === 'conversation.item.truncate' || event.type === 'conversation.item.delete') edits.push(event);
    });
  });
  try {
    const selected = { ...f.speech, protocol, voice: 'voice-1', ...(protocol === 'openai-realtime' ? { speed: 1.35 } : {}) };
    const callId = 'duplex', A = contract.DesktopVoiceConversationAction;
    await expect(f.control(A.SAVE_PREFERENCE, { operationId: 'invalid-speed',
      preference: { realtime: { ...selected, speed: protocol === 'openai-realtime' ? 1.51 : 1.1 } } })).rejects.toBeDefined();
    const saved = await f.control(A.SAVE_PREFERENCE, { operationId: 'save-duplex-mode', preference: { realtime: selected } });
    expect(saved.preference?.realtime).toMatchObject({ modelId: 'wire-audio', protocol });
    expect((await f.control(A.START, { callId, operationId: 'start-duplex', selection: selected })).call?.kind).toBe('realtime');
    expect(speeds).toEqual(protocol === 'openai-realtime' ? [1.35, undefined] : [undefined]);
    expect(auth).toBe('Bearer private-speech-key');
    const frame = { callId, audioSequence: 1n, microphonePcm: new Uint8Array(3200) };
    await expect(f.control(A.REALTIME_INPUT, { ...frame, windowId: 'another-window' })).rejects.toBeDefined();
    await expect(f.rpc().controlDesktopVoiceConversation({ ...f.base, ...frame, action: A.REALTIME_INPUT }, { headers: { authorization: f.headers.authorization } })).rejects.toBeDefined();
    await f.control(A.REALTIME_INPUT, frame); await f.control(A.REALTIME_INPUT, frame);
    await vi.waitFor(() => expect(frames).toBe(1)); expect(protocol === 'openai-realtime' ? bytes > 3200 : bytes === 3200).toBe(true);
    await expect(f.control(A.REALTIME_INPUT, { ...frame, audioSequence: 3n })).rejects.toBeDefined();
    const emit = (event: object) => socket!.send(JSON.stringify(event));
    emit({ type: 'input_audio_buffer.committed', item_id: 'utterance' });
    emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'utterance', transcript: 'Hello companion' });
    emit({ type: 'response.created', response: { id: 'reply' } });
    const answer = Buffer.alloc(60_000); answer.set([1, 2, 3, 4]);
    emit({ type: 'response.output_audio.delta', response_id: 'reply', item_id: 'audio', content_index: 1, delta: answer.toString('base64') });
    const reply = await f.control(A.REALTIME_READ, { callId, audioSequence: 1n });
    expect([...reply.pcm.subarray(0, 4)]).toEqual([1, 2, 3, 4]);
    expect(reply.pcm.byteLength).toBe(48_000); expect(reply.sampleRate).toBe(24000);
    expect(reply.realtimePlayback).toMatchObject({ itemId: 'audio', contentIndex: 1, sampleOffset: 0 });
    const replay = await f.control(A.REALTIME_READ, { callId, audioSequence: 1n });
    expect(Buffer.from(replay.pcm).equals(Buffer.from(reply.pcm))).toBe(true);
    expect(replay.realtimePlayback).toEqual(reply.realtimePlayback);
    const interrupted = await f.control(A.INTERRUPT, { callId, realtimePlayback: { ...reply.realtimePlayback!, sampleOffset: 6000 } });
    expect(interrupted.call?.turns[0]).toMatchObject({ role: 'user', text: 'Hello companion' });
    expect(await f.control(A.REALTIME_READ, { callId, audioSequence: 1n })).toMatchObject({
      audioSequence: 1n, audioInterrupted: true, pcm: new Uint8Array()
    });
    await vi.waitFor(() => expect(cancelEventId).toMatch(/^cancel_/));
    if (protocol === 'qwen-audio-realtime') expect(edits).toEqual([]);
    emit({ type: 'response.done', response: { id: 'reply', status: 'completed' } });
    emit({ type: 'error', error: protocol === 'openai-realtime' ? { code: 'response_cancel_not_active' }
      : { type: 'invalid_request_error', event_id: cancelEventId } });
    emit({ type: 'response.output_audio.delta', response_id: 'reply', delta: 'AQIDBA==' });
    expect(await f.control(A.REALTIME_READ, { callId, audioSequence: 2n })).toMatchObject({ audioInterrupted: true, pcm: new Uint8Array() });
    await vi.waitFor(() => expect(edits).toEqual([protocol === 'openai-realtime'
      ? { type: 'conversation.item.truncate', item_id: 'audio', content_index: 1, audio_end_ms: 250 }
      : { type: 'conversation.item.delete', item_id: 'audio' }]));
    emit({ type: 'response.created', response: { id: 'next-reply' } });
    emit({ type: 'response.output_audio.delta', response_id: 'next-reply', item_id: 'next-audio', delta: 'BQYHCA==' });
    const next = await f.control(A.REALTIME_READ, { callId, audioSequence: 3n });
    expect([...next.pcm]).toEqual([5, 6, 7, 8]);
    emit({ type: 'input_audio_buffer.speech_started', item_id: 'speaking-again' });
    emit({ type: 'response.done', response: { id: 'next-reply', status: 'cancelled' } });
    emit({ type: 'response.created', response: { id: 'new-answer' } });
    emit({ type: 'response.audio.delta', response_id: 'new-answer', item_id: 'new-audio', delta: 'CQo=' });
    const barge = await f.control(A.REALTIME_READ, { callId, audioSequence: 4n });
    expect(barge).toMatchObject({ audioInterrupted: true, interruptThroughResponse: 2 });
    const fresh = barge.pcm.length ? barge : await f.control(A.REALTIME_READ, { callId, audioSequence: 5n });
    expect([...fresh.pcm]).toEqual([9, 10]);
    // The old interruption reaches the host after playback of the next answer has begun.
    await f.control(A.INTERRUPT, { callId, realtimePlayback: next.realtimePlayback, interruptThroughResponse: barge.interruptThroughResponse });
    emit({ type: 'response.audio.delta', response_id: 'new-answer', item_id: 'new-audio', delta: 'Cww=' });
    const continued = await f.control(A.REALTIME_READ, { callId, audioSequence: fresh.audioSequence + 1n });
    expect([...continued.pcm]).toEqual([11, 12]); expect(continued.realtimePlayback?.sampleOffset).toBe(1);
    expect(edits.filter(item => item.item_id === 'new-audio')).toEqual([]);
    f.rotate();
    await expect(f.control(A.REALTIME_INPUT, { ...frame, audioSequence: 2n })).rejects.toBeDefined();
    await vi.waitFor(() => expect(socket!.readyState).toBe(3), { timeout: 2500 });
    expect(f.store.listRuns({ sessionId: f.base.sessionId })).toHaveLength(0);
    expect((await f.control(A.SNAPSHOT)).history[0]?.endedAtMs).toBeDefined();
    const newCallId = 'next-duplex';
    await f.control(A.START, { callId: newCallId, operationId: 'start-next-duplex', selection: selected });
    emit({ type: 'error', error: { type: 'invalid_request_error', event_id: cancelEventId, param: 'response.cancel' } });
    await vi.waitFor(() => expect(socket!.readyState).toBe(3));
  } finally { await f.close(); for (const peer of server.clients) peer.terminate(); await new Promise<void>(done => server.close(() => done())); }
});

it.each([false, true])('reconciles saved speed against the current route and sends provider defaults for playbackOnly=%s', async playbackOnly => {
  const f = await fixture();
  try {
    const selected = create(contract.DesktopSpeechSelectionSchema, { ...f.speech, speed: 2.5 });
    await f.control(contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, { operationId: 'save-route-speed',
      preference: { revision: 0n, conversation: selected, playback: { ...selected, voice: 'nova', speed: 1.1 } } });
    const stored = f.store.findSetting('session', f.base.sessionId, 'desktop.voice-conversation.v1')!;
    f.speechRoute('https://openrouter.ai/api/v1');
    f.restart();
    const snapshot = await f.control(contract.DesktopVoiceConversationAction.SNAPSHOT);
    expect(snapshot.preference).toMatchObject({ revision: 1n, conversation: { voice: 'alloy' }, playback: { voice: 'nova' } });
    expect(snapshot.preference!.conversation!.speed).toBeUndefined();
    expect(snapshot.preference!.playback!.speed).toBeUndefined();
    expect(f.store.findSetting('session', f.base.sessionId, 'desktop.voice-conversation.v1')).toEqual(stored);
    await expect(f.control(contract.DesktopVoiceConversationAction.START, { callId: 'rejected-speed', operationId: 'start-rejected-speed',
      selection: selected, playbackOnly })).rejects.toBeDefined();
    await expect(f.control(contract.DesktopVoiceConversationAction.VOICES, { selection: selected })).rejects.toBeDefined();
    await expect(f.control(contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, { operationId: 'reject-speed-save',
      preference: { revision: 1n, conversation: selected } })).rejects.toBeDefined();
    expect(f.fetcher).not.toHaveBeenCalled();
    await f.control(contract.DesktopVoiceConversationAction.START, { callId: 'route-default', operationId: 'start-route-default',
      selection: snapshot.preference!.conversation, playbackOnly });
    await f.control(contract.DesktopVoiceConversationAction.SPEAK, { callId: 'route-default', speechRequestId: 'route-speech', text: 'Use the provider default.' });
    expect(String(f.fetcher.mock.calls[0]![0])).toBe('https://openrouter.ai/api/v1/audio/speech');
    const routerBody = JSON.parse(String(f.fetcher.mock.calls[0]![1]?.body));
    expect(routerBody).toHaveProperty('response_format', 'pcm');
    expect(routerBody).not.toHaveProperty('speed');
    await f.control(contract.DesktopVoiceConversationAction.END, { callId: 'route-default' });
    f.speechRoute('https://provider.test/prefix/v1');
    const restored = await f.control(contract.DesktopVoiceConversationAction.SNAPSHOT);
    expect(restored.preference!.conversation!.speed).toBe(2.5);
    expect(restored.preference!.playback!.speed).toBe(1.1);
    await f.control(contract.DesktopVoiceConversationAction.START, { callId: 'direct-speed', operationId: 'start-direct-speed',
      selection: restored.preference!.conversation, playbackOnly });
    await f.control(contract.DesktopVoiceConversationAction.SPEAK, { callId: 'direct-speed', speechRequestId: 'direct-speech', text: 'Use the explicit direct speed.' });
    expect(JSON.parse(String(f.fetcher.mock.calls[1]![1]?.body))).toHaveProperty('speed', 2.5);
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId })).toEqual([]);
  } finally { await f.close(); }
});

it.each([false, true])('keeps the original OpenRouter MiniMax MP3 request and typed read receipts for playbackOnly=%s', { timeout: 20_000 }, async playbackOnly => {
  const modelId = 'minimax/speech-2.8-hd';
  const f = await fixture(modelId);
  try {
    f.speechRoute('https://openrouter.ai/api/');
    const snapshot = await f.control(contract.DesktopVoiceConversationAction.SNAPSHOT);
    expect(snapshot.models).toMatchObject([{ modelId, protocol: 'openai', protocolLocked: true }]);
    const voice = 'male-qn-qingse';
    const callId = 'mp3-call';
    await f.control(contract.DesktopVoiceConversationAction.START, { callId, operationId: 'mp3-call-start', playbackOnly,
      selection: { ...f.speech, voice } });

    const pcmChunkLimit = 1_048_576;
    const original = new Uint8Array(pcmChunkLimit + 7).fill(0xee);
    original.set([0xff, 0xfb, 0x90, 0xc0], 0);
    original.set([2, 13, 37, 5, 7, 11, 19], pcmChunkLimit);
    let releaseHeaders!: (response: Response) => void;
    f.fetcher.mockImplementationOnce(() => new Promise(resolve => { releaseHeaders = resolve; }));
    const speechRequestId = 'original-mp3', text = 'Read these exact words.';
    const speak = () => f.control(contract.DesktopVoiceConversationAction.SPEAK, { callId, speechRequestId, text });
    const pending = speak();
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledOnce());
    const repeated = speak();
    releaseHeaders(new Response(original, { headers: { 'content-type': 'audio/mpeg' } }));
    const [opened, recovered] = await Promise.all([pending, repeated]);
    expect(opened).toMatchObject({ accepted: true, speechEncoding: contract.DesktopSpeechEncoding.MP3, sampleRate: 0 });
    expect(recovered).toEqual(opened);
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(String(f.fetcher.mock.calls[0]![0])).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(JSON.parse(String(f.fetcher.mock.calls[0]![1]?.body))).toEqual({ model: modelId, voice, input: text, response_format: 'mp3' });

    const read = (operationId: string) => f.control(contract.DesktopVoiceConversationAction.READ_SPEECH, { callId, speechRequestId, operationId });
    const first = await read('mp3-read-first');
    expect(first).toMatchObject({ speechEncoding: contract.DesktopSpeechEncoding.MP3, speechDone: false, sampleRate: 0 });
    expect(first.pcm).toHaveLength(0);
    expect(first.encodedSpeech).toHaveLength(pcmChunkLimit);
    expect(await read('mp3-read-first')).toEqual(first);
    const second = await read('mp3-read-second');
    expect(Buffer.concat([first.encodedSpeech, second.encodedSpeech])).toEqual(Buffer.from(original));
    expect(await read('mp3-read-done')).toMatchObject({ speechEncoding: contract.DesktopSpeechEncoding.MP3, speechDone: true,
      encodedSpeech: new Uint8Array(0) });
    await f.control(contract.DesktopVoiceConversationAction.INTERRUPT, { callId });
    await expect(read('mp3-retired-read')).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(speak()).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(f.fetcher).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it('requires the private committed Desktop proof and never makes an ordinary bearer a voice host', async () => {
  const f = await fixture();
  try {
    const request = { ...f.base, action: contract.DesktopVoiceConversationAction.SNAPSHOT };
    await expect(f.rpc().controlDesktopVoiceConversation(request, { headers: { authorization: f.headers.authorization } })).rejects.toBeDefined();
    await expect(f.rpc().controlDesktopVoiceConversation(request, { headers: { ...f.headers, [DESKTOP_HOST_AUTHORIZATION_HEADER]: 'Bearer wrong' } })).rejects.toBeDefined();
    expect((await f.control(contract.DesktopVoiceConversationAction.SNAPSHOT)).models).toHaveLength(1);
    f.connections.revoke(f.desktop.connection.id);
    await expect(f.control(contract.DesktopVoiceConversationAction.SNAPSHOT)).rejects.toBeDefined();
  } finally { await f.close(); }
});

it('keeps recent public task messages in the call reference across progress, private messages and internal continuations', async () => {
  const f = await fixture();
  try {
    const session = f.store.getSession(f.base.sessionId).descriptor;
    const origin = { backendId: session.backendId, sessionId: session.id, targetId: session.targetId,
      generation: session.binding.generation, traceId: 'call-history', emittedAt: Date.now() };
    f.store.transaction(() => {
      f.store.appendEvent({ ...origin, id: 'public-question', payload: {
        type: 'message_complete', role: 'user', blocks: [],
        acceptedInput: { text: 'Which branch?', disposition: 'prompt', images: [], files: [], mentions: [] } } });
      f.store.appendEvent({ ...origin, id: 'public-reply', emittedAt: origin.emittedAt + 1, payload: {
        type: 'message_complete', role: 'assistant', blocks: [{ kind: 'text', text: 'The release branch.' }] } });
      for (let index = 0; index < 60; index++) {
        const later = { ...origin, emittedAt: origin.emittedAt + index + 2 };
        f.store.appendEvent({ ...later, id: `progress-${index}`, payload: { type: 'session_changed' } });
        f.store.appendEvent({ ...later, id: `resume-${index}`, payload: { type: 'message_complete', role: 'user',
          automaticContinuation: { recoveryId: `recovery-${index}` }, blocks: [{ kind: 'text', text: 'Resume internally' }] } });
      }
      f.store.appendEvent({ ...origin, id: 'private-reply', emittedAt: origin.emittedAt + 62, payload: {
        type: 'message_complete', role: 'assistant', blocks: [{ kind: 'text', text: 'Private reply' }],
        partnerPrivateOrigin: { messageId: 'message', threadId: 'thread', senderPartnerId: 'sender',
          recipientPartnerId: 'recipient', senderDisplayName: 'Sender' } } });
    });
    await f.start();
    await f.control(contract.DesktopVoiceConversationAction.SUBMIT, { callId: 'call-one', inputId: 'recap', text: 'Remind me.' });
    await vi.waitFor(() => expect(f.infer).toHaveBeenCalledOnce());
    const prompt = JSON.parse(f.infer.mock.calls[0]![1].user);
    expect(JSON.parse(prompt.reference)).toEqual([
      { role: 'user', text: 'Which branch?' }, { role: 'assistant', text: 'The release branch.' }
    ]);
  } finally { await f.close(); }
});

it('keeps casual conversation out of Queue and hands off the exact utterance once through the real host', async () => {
  const f = await fixture();
  try {
    await f.start();
    const submit = { callId: 'call-one', inputId: 'utterance-one', text: 'Hello in this call.' };
    await f.control(contract.DesktopVoiceConversationAction.SUBMIT, submit);
    await vi.waitFor(() => expect(f.infer).toHaveBeenCalledOnce());
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId })).toHaveLength(0);
    await expect(f.control(contract.DesktopVoiceConversationAction.SUBMIT, { ...submit, text: 'Different text' })).rejects.toMatchObject({ code: Code.AlreadyExists });
    await f.control(contract.DesktopVoiceConversationAction.PROMOTE, { callId: 'call-one', inputId: 'utterance-one' });
    await f.control(contract.DesktopVoiceConversationAction.PROMOTE, { callId: 'call-one', inputId: 'utterance-one' });
    const queue = f.store.listQueueItems({ sessionId: f.base.sessionId }); expect(queue).toHaveLength(1); expect(queue[0]!.body.text).toBe(submit.text);
    await vi.waitFor(async () => expect((await f.control(contract.DesktopVoiceConversationAction.SNAPSHOT)).call?.handoffs[0]?.state).toBe('completed'));
    await f.control(contract.DesktopVoiceConversationAction.END, { callId: 'call-one' });
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId })).toHaveLength(1);
    const disk = JSON.stringify(f.store.listSettings().map(row => row.value)); expect(disk).not.toContain('private-speech-key'); expect(disk).not.toContain('Bearer ');
  } finally { await f.close(); }
});

it('retains independent conversation/playback preferences and original save receipts', async () => {
  const f = await fixture();
  try {
    const preference = create(contract.DesktopVoiceConversationPreferenceSchema, { revision: 0n, conversation: f.speech,
      playback: { ...f.speech, voice: 'nova' }, sentencePlayback: false });
    const input = { operationId: 'save-voices', preference };
    await f.control(contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, input);
    const replay = await f.control(contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, input);
    expect(replay.preference).toMatchObject({ conversation: { voice: 'alloy' }, playback: { voice: 'nova' }, sentencePlayback: false, revision: 1n });
    await expect(f.control(contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, { ...input, preference: { ...preference, sentencePlayback: true } })).rejects.toBeDefined();
    await f.control(contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, { operationId: 'reset-voices', preference: create(contract.DesktopVoiceConversationPreferenceSchema, { revision: 1n, sentencePlayback: true }) });
    const reset = (await f.control(contract.DesktopVoiceConversationAction.SNAPSHOT)).preference;
    expect(reset).toMatchObject({ sentencePlayback: true, revision: 2n });
    expect(reset?.conversation).toBeUndefined(); expect(reset?.playback).toBeUndefined();
    expect((await f.control(contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, input)).preference).toEqual(reset);
    await expect(f.control(contract.DesktopVoiceConversationAction.SAVE_PREFERENCE, { ...input, operationId: 'stale-voices' })).rejects.toMatchObject({ code: Code.Aborted });
  } finally { await f.close(); }
});

it('fences competing windows, freezes exact credentials, and never repeats an uncertain synthesis', async () => {
  const f = await fixture();
  try {
    await f.start('read-one', true);
    await expect(f.control(contract.DesktopVoiceConversationAction.START, { callId: 'other-call', operationId: 'start-other', windowId: 'other-window', selection: f.speech, playbackOnly: true })).rejects.toMatchObject({ code: Code.ResourceExhausted });
    const input = { callId: 'read-one', speechRequestId: 'speech-one', text: 'Speak exactly once.' };
    await f.control(contract.DesktopVoiceConversationAction.SPEAK, input);
    await f.control(contract.DesktopVoiceConversationAction.SPEAK, input); expect(f.fetcher).toHaveBeenCalledOnce();
    await f.control(contract.DesktopVoiceConversationAction.READ_SPEECH, { callId: 'read-one', speechRequestId: 'speech-one', operationId: 'read-one-1' });
    f.rotate();
    await expect(f.control(contract.DesktopVoiceConversationAction.READ_SPEECH, { callId: 'read-one', speechRequestId: 'speech-one', operationId: 'read-one-2' })).rejects.toBeDefined();
    expect(f.fetcher).toHaveBeenCalledOnce();
    f.restart();
    expect((await f.control(contract.DesktopVoiceConversationAction.SNAPSHOT)).history[0]?.endedAtMs).toBeTypeOf('bigint');
  } finally { await f.close(); }
});

it('rejects the first delayed speech request after its exact playback lease ends', async () => {
  const f = await fixture();
  const Action = contract.DesktopVoiceConversationAction;
  try {
    const playback = await f.start('original-playback', true);
    expect(playback.call).toMatchObject({ callId: 'original-playback', kind: 'playback' });
    const delayedSpeech = { callId: 'original-playback', speechRequestId: 'delayed-playback-speech', text: 'Speak only if the original lease remains current.' };
    await f.control(Action.END, { callId: delayedSpeech.callId });
    await f.start('replacement-playback', true);
    await expect(f.control(Action.SPEAK, delayedSpeech)).rejects.toBeDefined();
    expect(f.store.findOperation(delayedSpeech.speechRequestId)).toBeUndefined();
    expect(f.fetcher).not.toHaveBeenCalled();
    expect((await f.control(Action.SNAPSHOT)).call).toMatchObject({ callId: 'replacement-playback', kind: 'playback' });
  } finally { await f.close(); }
});

it.each([true, false])('retires an exact pending Start across a restart (playbackOnly=%s)', async playbackOnly => {
  const f = await fixture();
  const Action = contract.DesktopVoiceConversationAction;
  try {
    const original = { callId: 'pending-call', operationId: 'original-voice-start', playbackOnly };
    await f.control(Action.END, original);
    f.restart();
    await f.control(Action.END, original);
    await expect(f.control(Action.START, { ...original, selection: f.speech })).rejects.toMatchObject({
      code: Code.FailedPrecondition, message: expect.stringContaining('closed before it started')
    });
    expect(f.store.findOperation(original.operationId)).toBeUndefined();
    expect((await f.control(Action.SNAPSHOT)).call).toBeUndefined();
    expect(f.fetcher).not.toHaveBeenCalled();
    const other = await f.control(Action.START, { ...original, windowId: 'desktop-window-two', selection: f.speech });
    expect(other.call).toMatchObject({ callId: original.callId, kind: playbackOnly ? 'playback' : 'conversation' });
    await f.control(Action.END, original);
    expect((await f.control(Action.SNAPSHOT, { windowId: 'desktop-window-two' })).call?.callId).toBe(original.callId);
  } finally { await f.close(); }
});

it('rejects original-generation call activity after a task reset', async () => {
  const f = await fixture();
  try {
    await f.start(); const session = f.store.getSession(f.base.sessionId).descriptor;
    f.store.updateSession(session.id, { binding: { ...session.binding, generation: session.binding.generation + 1 } });
    await expect(f.control(contract.DesktopVoiceConversationAction.SUBMIT, { callId: 'call-one', inputId: 'late-input', text: 'Late' })).rejects.toBeDefined();
    expect(f.infer).not.toHaveBeenCalled();
  } finally { await f.close(); }
});
it('keeps exit classification stateless, exact-route-bound and idempotent without dispatching task work', async () => {
  const f = await fixture();
  try {
    await f.start(); f.infer.mockResolvedValue('SUBMIT_THEN_EXIT');
    const input = { callId: 'call-one', inputId: 'exit-input', text: 'Research this, then exit voice chat.' };
    const first = await f.control(contract.DesktopVoiceConversationAction.CLASSIFY_EXIT, input);
    expect(first.exitDecision).toBe('submit_then_exit');
    expect((await f.control(contract.DesktopVoiceConversationAction.CLASSIFY_EXIT, input)).exitDecision).toBe('submit_then_exit');
    expect(f.infer).toHaveBeenCalledOnce(); expect(f.infer.mock.calls[0]?.[1].user).toBe(JSON.stringify(input.text));
    expect((await f.control(contract.DesktopVoiceConversationAction.SNAPSHOT)).call?.turns).toHaveLength(0);
    expect(f.store.listQueueItems({ sessionId: f.base.sessionId })).toHaveLength(0);
    expect(JSON.stringify(f.store.listSettings().map(row => row.value))).not.toContain(input.text);
  } finally { await f.close(); }
});
