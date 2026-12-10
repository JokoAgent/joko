import { expect, it } from 'vitest';
import type { OperationalStore } from '@joko/store';
import type { ModelRouteCatalog } from '../personalization-inference.js';
import { SpeechModelCatalog } from './models.js';
import { realtimeModelAllowed } from './realtime-protocol.js';

it('locks native calls to supported model and origin pairs while retaining the credential owner', () => {
  const selection = { backendId: 'pi', providerId: 'byok', modelId: 'qwen-audio-3.0-realtime-plus', protocol: 'qwen-audio-realtime', voice: 'longanqian' };
  const origin = 'https://token-plan.cn-beijing.maas.aliyuncs.com';
  const baseUrl = origin + '/compatible-mode/v1';
  const routes: ModelRouteCatalog = { list: () => [], resolve: row => ({
    ...selection, modelId: row.modelId, baseUrl, api: 'openai-completions', supportsImages: false, generationId: 'original',
    headers: { 'X-Goog-Api-Key': 'foreign-key', 'X-Region': 'cn' }, authorization: 'Bearer voice-key'
  }) };
  const catalog = new SpeechModelCatalog({} as OperationalStore, routes);
  expect(catalog.resolveRealtime(selection).connection).toEqual({
    protocol: 'qwen-audio-realtime', headers: { authorization: 'Bearer voice-key', 'X-Region': 'cn' },
    url: 'wss://token-plan.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=' + selection.modelId
  });
  for (const modelId of ['qwen-audio-3.1-realtime-plus', 'qwen-audio-3.0-realtime-flash', 'qwen3-tts-flash-realtime'])
    expect(() => catalog.resolveRealtime({ ...selection, modelId })).toThrow('model_unavailable');
  expect(() => catalog.resolveRealtime({ ...selection, speed: 1.5 })).toThrow('model_unavailable');
  const model = { id: selection.modelId, mode: 'realtime', baseUrl };
  expect(realtimeModelAllowed(model, baseUrl, origin)).toBe(true);
  expect(realtimeModelAllowed(model, baseUrl + '?account=test', origin)).toBe(false);
  expect(realtimeModelAllowed(model, 'https://dashscope.aliyuncs.com/v1', origin)).toBe(false);
});

it.each(['/api', '/api/', '/api/v1', '/api/v1/'])('uses the official speech root for an OpenRouter %s chat route', path => {
  const selection = { backendId: 'pi', providerId: 'openrouter', modelId: 'openai/tts-1', protocol: 'openai', voice: 'alloy' };
  let generationId = 'original';
  const route = { ...selection, generationId, api: 'anthropic-messages' as const, baseUrl: `https://openrouter.ai${path}`,
    authorization: 'Bearer speech-secret', headers: { 'anthropic-version': '2023-06-01', 'Anthropic-Beta': 'messages', 'HTTP-Referer': 'https://joko.test' }, supportsImages: false };
  const routes: ModelRouteCatalog = { list: () => [{ ...selection, credentialRoute: true, supportsImages: false }],
    resolve: () => ({ ...route, generationId }) };
  const store = { getBackend: () => ({ descriptor: { models: [], providers: [] } }) } as unknown as OperationalStore;
  const catalog = new SpeechModelCatalog(store, routes);
  expect(catalog.list()[0]).toMatchObject({ protocol: 'openai', protocolLocked: true, speedSupport: { case: 'speedUnsupported', value: true } });
  const resolved = catalog.resolve(selection);
  expect(resolved.connection).toMatchObject({ baseUrl: 'https://openrouter.ai/api/v1', protocol: 'openai', speedRange: null,
    headers: { authorization: 'Bearer speech-secret', 'HTTP-Referer': 'https://joko.test' } });
  expect(Object.keys(resolved.connection.headers).some(key => key.toLowerCase().startsWith('anthropic-'))).toBe(false);
  expect(route.baseUrl).toBe(`https://openrouter.ai${path}`);
  expect(() => catalog.resolve({ ...selection, speed: 2 })).toThrow('model_unavailable');
  generationId = 'replacement';
  expect(resolved.assertCurrent).toThrow('connection_changed');
});

it.each(['https://openrouter.ai/custom/api', 'https://proxy.test/api', 'https://openrouter.ai:8443/api'])('preserves an explicitly selected custom speech root %s', baseUrl => {
  const selection = { backendId: 'pi', providerId: 'custom', modelId: 'tts', protocol: 'openai', voice: 'alloy' };
  const routes: ModelRouteCatalog = { list: () => [{ ...selection, credentialRoute: true, supportsImages: false }],
    resolve: () => ({ ...selection, baseUrl, generationId: 'original', api: 'openai-completions', headers: {}, supportsImages: false }) };
  const store = { getBackend: () => ({ descriptor: { models: [], providers: [] } }) } as unknown as OperationalStore;
  const catalog = new SpeechModelCatalog(store, routes);
  expect(catalog.list()[0]?.protocolLocked).toBe(false);
  expect(catalog.resolve(selection).connection.baseUrl).toBe(baseUrl);
  expect(catalog.list()[0]?.speedSupport.case).toBeUndefined();
  expect(catalog.resolve({ ...selection, speed: 3 }).connection.speedRange).toBeUndefined();
});
