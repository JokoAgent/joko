export const WATCH_VOICE_PROTOCOL_VERSION = 1;
export const WATCH_FRAME_HEADER_BYTES = 24;
export const WATCH_MAX_ITEM_ID_BYTES = 128;
export const WATCH_MAX_PAYLOAD_BYTES = 16_000;
export const WATCH_MAX_PACKET_BYTES = 16_384;
// ASCII "JW" (Joko Watch)
export const WATCH_FRAME_MAGIC_0 = 0x4a;
export const WATCH_FRAME_MAGIC_1 = 0x57;

export const WATCH_AUDIO_DIRECTION_UPLINK = 0;
export const WATCH_AUDIO_DIRECTION_DOWNLINK = 1;
export type WatchAudioDirection = typeof WATCH_AUDIO_DIRECTION_UPLINK | typeof WATCH_AUDIO_DIRECTION_DOWNLINK;

export const WATCH_AUDIO_CODEC_PCM16 = 0;
export const WATCH_AUDIO_CODEC_IMA_ADPCM = 1;
export type WatchAudioCodec = typeof WATCH_AUDIO_CODEC_PCM16 | typeof WATCH_AUDIO_CODEC_IMA_ADPCM;

export const WATCH_FLAG_SPEECH_ACTIVE = 0x01;
export const WATCH_FLAG_DONE = 0x02;
export const WATCH_FLAG_BARGE_IN = 0x04;
export const WATCH_FLAG_SILENCE_DTX = 0x08;

export interface WatchAudioFrame {
  readonly version: number;
  readonly direction: WatchAudioDirection;
  readonly codec: WatchAudioCodec;
  readonly flags: number;
  readonly sampleRate: number;
  readonly seq: number;
  readonly generation: number;
  readonly timestampMs: number;
  readonly itemId: string;
  readonly payload: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function encodeWatchAudioFrame(frame: Omit<WatchAudioFrame, "version"> & { readonly version?: number }): Uint8Array {
  const version = frame.version ?? WATCH_VOICE_PROTOCOL_VERSION;
  if (version !== WATCH_VOICE_PROTOCOL_VERSION) throw new Error("Unsupported Watch frame version.");
  if (!Number.isInteger(frame.sampleRate) || frame.sampleRate < 8_000 || frame.sampleRate > 48_000) {
    throw new Error("Invalid Watch sample rate.");
  }
  const itemIdBytes = textEncoder.encode(frame.itemId);
  if (itemIdBytes.length > WATCH_MAX_ITEM_ID_BYTES) throw new Error("Watch itemId exceeds 128 bytes.");
  if (frame.payload.length > WATCH_MAX_PAYLOAD_BYTES) throw new Error("Watch payload exceeds 16000 bytes.");
  const isDtx = (frame.flags & WATCH_FLAG_SILENCE_DTX) !== 0;
  if (frame.codec === WATCH_AUDIO_CODEC_PCM16 && frame.payload.length % 2 !== 0) {
    throw new Error("PCM16 payload must be 2-byte aligned.");
  }
  if (frame.codec === WATCH_AUDIO_CODEC_IMA_ADPCM && !isDtx && frame.payload.length > 0 && frame.payload.length < 4) {
    throw new Error("IMA-ADPCM payload must include 4-byte header.");
  }
  const total = WATCH_FRAME_HEADER_BYTES + itemIdBytes.length + frame.payload.length;
  if (total > WATCH_MAX_PACKET_BYTES) throw new Error("Watch packet exceeds 16384 bytes.");

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = WATCH_FRAME_MAGIC_0;
  out[1] = WATCH_FRAME_MAGIC_1;
  out[2] = version;
  out[3] = frame.direction;
  out[4] = frame.codec;
  out[5] = frame.flags & 0xff;
  view.setUint16(6, frame.sampleRate, false);
  view.setUint32(8, frame.seq >>> 0, false);
  view.setUint32(12, frame.generation >>> 0, false);
  view.setUint32(16, frame.timestampMs >>> 0, false);
  view.setUint16(20, itemIdBytes.length, false);
  view.setUint16(22, frame.payload.length, false);
  out.set(itemIdBytes, WATCH_FRAME_HEADER_BYTES);
  out.set(frame.payload, WATCH_FRAME_HEADER_BYTES + itemIdBytes.length);
  return out;
}

export function decodeWatchAudioFrame(bytes: Uint8Array): WatchAudioFrame | null {
  if (bytes.length < WATCH_FRAME_HEADER_BYTES || bytes.length > WATCH_MAX_PACKET_BYTES) return null;
  if (bytes[0] !== WATCH_FRAME_MAGIC_0 || bytes[1] !== WATCH_FRAME_MAGIC_1 || bytes[2] !== WATCH_VOICE_PROTOCOL_VERSION) {
    return null;
  }
  const direction = bytes[3];
  const codec = bytes[4];
  if (direction !== WATCH_AUDIO_DIRECTION_UPLINK && direction !== WATCH_AUDIO_DIRECTION_DOWNLINK) return null;
  if (codec !== WATCH_AUDIO_CODEC_PCM16 && codec !== WATCH_AUDIO_CODEC_IMA_ADPCM) return null;
  const flags = bytes[5]!;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sampleRate = view.getUint16(6, false);
  if (sampleRate < 8_000 || sampleRate > 48_000) return null;
  const seq = view.getUint32(8, false);
  const generation = view.getUint32(12, false);
  const timestampMs = view.getUint32(16, false);
  const itemIdLen = view.getUint16(20, false);
  const payloadLen = view.getUint16(22, false);
  if (itemIdLen > WATCH_MAX_ITEM_ID_BYTES || payloadLen > WATCH_MAX_PAYLOAD_BYTES
    || WATCH_FRAME_HEADER_BYTES + itemIdLen + payloadLen !== bytes.length) {
    return null;
  }
  const isDtx = (flags & WATCH_FLAG_SILENCE_DTX) !== 0;
  if (codec === WATCH_AUDIO_CODEC_PCM16 && payloadLen % 2 !== 0) return null;
  if (codec === WATCH_AUDIO_CODEC_IMA_ADPCM && !isDtx && payloadLen > 0 && payloadLen < 4) return null;

  let itemId = "";
  const itemStart = WATCH_FRAME_HEADER_BYTES;
  const payloadStart = itemStart + itemIdLen;
  if (itemIdLen > 0) {
    try { itemId = textDecoder.decode(bytes.subarray(itemStart, payloadStart)); }
    catch { return null; }
  }
  return {
    version: bytes[2]!,
    direction,
    codec,
    flags,
    sampleRate,
    seq,
    generation,
    timestampMs,
    itemId,
    payload: bytes.slice(payloadStart, payloadStart + payloadLen),
  };
}

const IMA_INDEX_TABLE = [
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8,
] as const;

const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
] as const;

function clampInt16(value: number): number {
  return value > 32_767 ? 32_767 : value < -32_768 ? -32_768 : value;
}

function clampStepIndex(index: number): number {
  return index > 88 ? 88 : index < 0 ? 0 : index;
}

export function encodeImaAdpcm(pcm16: Uint8Array, initialStepIndex = 0): Uint8Array {
  const sampleCount = Math.floor(pcm16.length / 2);
  if (sampleCount === 0) return new Uint8Array(0);
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  let predictor = view.getInt16(0, true);
  let stepIndex = clampStepIndex(initialStepIndex);
  const remaining = sampleCount - 1;
  const nibbleBytes = Math.ceil(remaining / 2);
  const trailingUnused = remaining % 2 === 1 ? 1 : 0;

  const out = new Uint8Array(4 + nibbleBytes);
  const outView = new DataView(out.buffer);
  outView.setInt16(0, predictor, true);
  out[2] = stepIndex;
  out[3] = trailingUnused;

  let writeIdx = 4;
  let lowNibble = 0;
  let hasLow = false;

  for (let i = 1; i < sampleCount; i++) {
    const sample = view.getInt16(i * 2, true);
    const step = IMA_STEP_TABLE[stepIndex]!;
    let diff = sample - predictor;
    let nibble = 0;
    if (diff < 0) {
      nibble = 8;
      diff = -diff;
    }
    let delta = step >> 3;
    if (diff >= step) {
      nibble |= 4;
      diff -= step;
      delta += step;
    }
    if (diff >= (step >> 1)) {
      nibble |= 2;
      diff -= step >> 1;
      delta += step >> 1;
    }
    if (diff >= (step >> 2)) {
      nibble |= 1;
      delta += step >> 2;
    }
    predictor = clampInt16((nibble & 8) !== 0 ? predictor - delta : predictor + delta);
    stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[nibble]!);

    if (!hasLow) {
      lowNibble = nibble & 0x0f;
      hasLow = true;
    } else {
      out[writeIdx++] = lowNibble | ((nibble & 0x0f) << 4);
      hasLow = false;
    }
  }
  if (hasLow) out[writeIdx] = lowNibble;
  return out;
}

export function decodeImaAdpcm(packet: Uint8Array): Uint8Array | null {
  if (packet.length === 0) return new Uint8Array(0);
  if (packet.length < 4) return null;
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  let predictor = view.getInt16(0, true);
  let stepIndex = packet[2]!;
  const trailingUnused = packet[3]!;
  if (stepIndex > 88 || (trailingUnused !== 0 && trailingUnused !== 1)) return null;
  const nibbleBytes = packet.length - 4;
  if (nibbleBytes === 0 && trailingUnused === 1) return null;
  const sampleCount = 1 + nibbleBytes * 2 - trailingUnused;

  const out = new Uint8Array(sampleCount * 2);
  const outView = new DataView(out.buffer);
  let outSample = 0;
  outView.setInt16(outSample++ * 2, clampInt16(predictor), true);

  for (let byteIdx = 4; byteIdx < packet.length; byteIdx++) {
    const packed = packet[byteIdx]!;
    const low = packed & 0x0f;
    const high = (packed >> 4) & 0x0f;
    const isLast = byteIdx === packet.length - 1;
    const count = isLast && trailingUnused === 1 ? 1 : 2;
    for (let n = 0; n < count; n++) {
      const nibble = n === 0 ? low : high;
      const step = IMA_STEP_TABLE[stepIndex]!;
      let delta = step >> 3;
      if ((nibble & 4) !== 0) delta += step;
      if ((nibble & 2) !== 0) delta += step >> 1;
      if ((nibble & 1) !== 0) delta += step >> 2;
      predictor = clampInt16((nibble & 8) !== 0 ? predictor - delta : predictor + delta);
      stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[nibble]!);
      outView.setInt16(outSample++ * 2, predictor, true);
    }
  }
  return out;
}

export function resamplePcm16Linear(pcm16: Uint8Array, sourceRate: number, targetRate: number): Uint8Array {
  if (sourceRate <= 0 || targetRate <= 0) return new Uint8Array(0);
  const sampleCount = Math.floor(pcm16.length / 2);
  if (sampleCount === 0) return new Uint8Array(0);
  if (sourceRate === targetRate) return pcm16.slice(0, sampleCount * 2);

  const inView = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  const outputCount = Math.max(1, Math.round((sampleCount * targetRate) / sourceRate));
  const out = new Uint8Array(outputCount * 2);
  const outView = new DataView(out.buffer);
  const ratio = sourceRate / targetRate;
  for (let i = 0; i < outputCount; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = inView.getInt16(Math.min(idx, sampleCount - 1) * 2, true);
    const s1 = inView.getInt16(Math.min(idx + 1, sampleCount - 1) * 2, true);
    const value = Math.round(s0 * (1 - frac) + s1 * frac);
    outView.setInt16(i * 2, clampInt16(value), true);
  }
  return out;
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    result += BASE64_CHARS[(triple >> 18) & 0x3f]!;
    result += BASE64_CHARS[(triple >> 12) & 0x3f]!;
    result += i + 1 < bytes.length ? BASE64_CHARS[(triple >> 6) & 0x3f]! : "=";
    result += i + 2 < bytes.length ? BASE64_CHARS[triple & 0x3f]! : "=";
  }
  return result;
}

export function base64ToBytes(encoded: string): Uint8Array | null {
  const clean = encoded.replace(/\s+/gu, "");
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(clean)) return null;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let writeIdx = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const v0 = BASE64_CHARS.indexOf(clean[i]!);
    const v1 = BASE64_CHARS.indexOf(clean[i + 1]!);
    const v2 = clean[i + 2] === "=" ? 0 : BASE64_CHARS.indexOf(clean[i + 2]!);
    const v3 = clean[i + 3] === "=" ? 0 : BASE64_CHARS.indexOf(clean[i + 3]!);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[writeIdx++] = (triple >> 16) & 0xff;
    if (writeIdx < out.length) out[writeIdx++] = (triple >> 8) & 0xff;
    if (writeIdx < out.length) out[writeIdx++] = triple & 0xff;
  }
  return out;
}
