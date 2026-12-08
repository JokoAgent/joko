import { openRouterSpeechBaseUrl } from '../models.js';
import type { SpeechAdapter } from './types.js';

const SAMPLE_RATE_KEYS = new Set(['rate', 'sample_rate', 'sample-rate']);
const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 48_000;

function declaredSampleRate(contentType: string): number | undefined {
  for (const parameter of contentType.split(';').slice(1)) {
    const separator = parameter.indexOf('=');
    if (separator < 0) continue;
    if (!SAMPLE_RATE_KEYS.has(parameter.slice(0, separator).trim().toLowerCase())) continue;
    const raw = parameter.slice(separator + 1).trim();
    const unquoted = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
    const rate = Number(unquoted);
    if (Number.isInteger(rate) && rate >= MIN_SAMPLE_RATE && rate <= MAX_SAMPLE_RATE) return rate;
    return undefined;
  }
  return undefined;
}

export const openaiSpeechAdapter: SpeechAdapter = {
  contentTypes: ['audio/pcm', 'audio/x-pcm', 'application/octet-stream'],
  declaredSampleRate,
  request(prefix, input) {
    const official = openRouterSpeechBaseUrl(prefix);
    const encoded = official !== undefined && input.modelId.startsWith('minimax/speech-');
    return {
      url: new URL(`${official ?? prefix}/audio/speech`),
      ...(encoded ? { encoding: 'mp3' as const } : {}),
      body: JSON.stringify({
        model: input.modelId,
        voice: input.voice,
        input: input.text,
        response_format: encoded ? 'mp3' : 'pcm',
        ...(input.speed !== undefined ? { speed: input.speed } : {}),
      }),
    };
  },
  pcm: (body) => body,
};
