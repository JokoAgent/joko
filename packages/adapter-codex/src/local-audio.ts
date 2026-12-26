export const WEBM_PREFIX_LIMIT = 64 * 1024;

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;

interface ElementRange {
  readonly tag: number;
  readonly start: number;
  readonly end: number;
}

// Read only complete elements in the authenticated prefix. A live Segment may
// have unknown length. A bounded Segment can extend beyond the prefix only if
// those bytes are actually present in the authenticated file.
function* elements(bytes: Buffer, offset: number, limit: number, fileSize = limit): Generator<ElementRange> {
  const integer = (size: boolean) => {
    const first = bytes[offset] ?? 0;
    const width = Math.clz32(first) - 23;
    if (width > (size ? 8 : 4) || offset + width > limit) throw new RangeError();
    const mask = 0xff >>> width;
    let value = size ? first & mask : first;
    let indefinite = size && value === mask;
    for (let i = 1; i < width; i++) {
      const next = bytes[offset + i]!;
      indefinite = indefinite && next === 0xff;
      value = value * 256 + next;
    }
    offset += width;
    return indefinite ? Infinity : value;
  };
  while (offset < limit) {
    const tag = integer(false);
    const length = integer(true);
    const remaining = limit - offset;
    if (length > remaining && (tag !== SEGMENT || (length !== Infinity && length > fileSize - offset))) {
      throw new RangeError();
    }
    const start = offset;
    offset += Math.min(length, remaining);
    yield { tag, start, end: offset };
  }
}

function onlyAudioTracks(bytes: Buffer, tracks: ElementRange): boolean {
  let count = 0;
  for (const entry of elements(bytes, tracks.start, tracks.end)) {
    if (entry.tag !== 0xae) continue;
    let audio = false;
    for (const field of elements(bytes, entry.start, entry.end)) {
      if (field.tag !== 0x83) continue;
      if (audio || field.end !== field.start + 1 || bytes[field.start] !== 2) return false;
      audio = true;
    }
    if (!audio) return false;
    count++;
  }
  return count > 0;
}

export function hasAudioWebmTracks(prefix: Buffer, fileSize: number): boolean {
  try {
    let webm = false;
    for (const top of elements(prefix, 0, prefix.length, fileSize)) {
      if (!webm) {
        if (top.tag !== EBML) return false;
        for (const field of elements(prefix, top.start, top.end)) {
          if (field.tag !== 0x4282) continue;
          if (webm || field.end - field.start < 4 || prefix.toString("latin1", field.start, field.start + 4) !== "webm"
            || !prefix.subarray(field.start + 4, field.end).every(byte => byte === 0)) return false;
          webm = true;
        }
        if (!webm) return false;
      } else if (top.tag !== 0xec) {
        if (top.tag !== SEGMENT) return false;
        for (const child of elements(prefix, top.start, top.end)) {
          if (child.tag === CLUSTER) return false;
          if (child.tag === TRACKS) return onlyAudioTracks(prefix, child);
        }
        return false;
      }
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  return false;
}
