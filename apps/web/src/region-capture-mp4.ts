import { REGION_RECORDING_MAX_BYTES } from "@joko/contracts";

/** Flatten the fragmented MP4 from Chromium's MediaRecorder into a seekable file.
 * Keep encoded samples and codec parameters intact, including a separate audio clock. */
type Bytes = Uint8Array<ArrayBuffer>;

interface Box {
  type: string;
  start: number;
  data: number;
  end: number;
}
interface Sample {
  offset: number;
  size: number;
  duration: number;
  composition: number;
  keyFrame: boolean;
}
interface Track {
  id: number;
  scale: number;
  video: boolean;
  header: Box;
  mediaHeader: Box;
  handler: Box;
  info: Box[];
  description: Box;
  start: number;
  clock: number;
  samples: Sample[];
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid MP4 recording.");
}

function words(values: number[]) {
  const view = new DataView(new ArrayBuffer(values.length * 4));
  values.forEach((value, i) => {
    check(Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff);
    view.setUint32(i * 4, value);
  });
  return new Uint8Array(view.buffer);
}

function join(parts: Bytes[]) {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function pack(type: string, ...parts: Bytes[]) {
  const header = words([8 + parts.reduce((n, part) => n + part.length, 0), 0]);
  header.set(new TextEncoder().encode(type), 4);
  return join([header, ...parts]);
}

function times(samples: Sample[], composition: boolean) {
  const runs: number[] = [];
  for (const sample of samples) {
    const value = composition ? sample.composition : sample.duration;
    if (runs.at(-1) === value) runs[runs.length - 2]!++;
    else runs.push(1, value);
  }
  return pack(composition ? "ctts" : "stts", words([composition ? 0x01000000 : 0, runs.length / 2, ...runs]));
}

export function finalizeRecordedMp4(bytes: Bytes): Bytes {
  check(bytes.length > 16 && bytes.length <= REGION_RECORDING_MAX_BYTES);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = (offset: number, wide = false) => {
    const value = wide ? Number(view.getBigUint64(offset)) : view.getUint32(offset);
    check(Number.isSafeInteger(value));
    return value;
  };
  const fourCC = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const raw = (box: Box) => bytes.subarray(box.start, box.end);
  const boxes = ({ data, end }: Pick<Box, "data" | "end">) => {
    const result: Box[] = [];
    while (data < end) {
      check(data + 8 <= end && result.length < 4096);
      const size = read(data), type = fourCC(data + 4);
      check(size >= 8 && data + size <= end);
      result.push({ type, start: data, data: data + 8, end: data + size });
      data += size;
    }
    return result;
  };
  const find = (list: Box[], type: string) => {
    const box = list.find(entry => entry.type === type);
    check(box);
    return box;
  };
  const versionOne = (box: Box) => {
    check(bytes[box.data] === 0 || bytes[box.data] === 1);
    return bytes[box.data] === 1;
  };
  const afterDates = (box: Box) => box.data + (versionOne(box) ? 20 : 12);
  const durationHeader = (box: Box, duration: number) => {
    const result = raw(box).slice();
    const offset = afterDates(box) - box.start + (box.type === "tkhd" ? 8 : 4);
    check(duration > 0 && duration <= 0xffffffff);
    if (versionOne(box)) new DataView(result.buffer).setBigUint64(offset, BigInt(duration));
    else new DataView(result.buffer).setUint32(offset, duration);
    return result;
  };

  const top = boxes({ data: 0, end: bytes.length });
  const ftyp = raw(find(top, "ftyp"));
  const movie = boxes(find(top, "moov"));
  const mvhd = find(movie, "mvhd"), movieScale = read(afterDates(mvhd));
  const tracks = new Map<number, Track>();
  for (const trak of movie.filter(entry => entry.type === "trak")) {
    const entries = boxes(trak);
    const header = find(entries, "tkhd"), id = read(afterDates(header));
    const media = boxes(find(entries, "mdia"));
    const mediaHeader = find(media, "mdhd"), scale = read(afterDates(mediaHeader));
    const handler = find(media, "hdlr"), kind = fourCC(handler.data + 8);
    const info = boxes(find(media, "minf"));
    const description = find(boxes(find(info, "stbl")), "stsd");
    check(id && scale && !tracks.has(id) && (kind === "vide" || kind === "soun") && read(description.data + 4) === 1);
    tracks.set(id, { id, scale, header, mediaHeader, handler, video: kind === "vide", info, description,
      start: 0, clock: 0, samples: [] });
  }
  const streams = [...tracks.values()];
  check(movieScale && tracks.size <= 2 && streams.filter(track => track.video).length === 1);
  const defaults = boxes(find(movie, "mvex")).filter(entry => entry.type === "trex");
  const payloads = top.filter(entry => entry.type === "mdat");
  const chunks: Bytes[] = [];
  let length = 0;
  for (const fragment of top.filter(entry => entry.type === "moof")) {
    const payload = payloads.find(entry => entry.start >= fragment.end);
    check(payload);
    for (const traf of boxes(fragment).filter(entry => entry.type === "traf")) {
      const entries = boxes(traf);
      const header = find(entries, "tfhd"), flags = read(header.data) & 0xffffff;
      const id = read(header.data + 4), track = tracks.get(id);
      const fallback = defaults.find(entry => read(entry.data + 4) === id);
      check(track && fallback && fallback.end >= fallback.data + 24);
      let cursor = header.data + 8;
      const take = (wide = false) => {
        const value = read(cursor, wide);
        cursor += wide ? 8 : 4;
        return value;
      };
      const base = flags & 1 ? take(true) : fragment.start;
      const description = flags & 2 ? take() : read(fallback.data + 8);
      const duration = flags & 8 ? take() : read(fallback.data + 12);
      const size = flags & 16 ? take() : read(fallback.data + 16);
      const sampleFlags = flags & 32 ? take() : read(fallback.data + 20);
      check(cursor === header.end && description === 1);
      const tfdt = find(entries, "tfdt");
      const time = read(tfdt.data + 4, versionOne(tfdt));
      if (!track.samples.length) track.start = time;
      else if (time > track.clock) track.samples.at(-1)!.duration += time - track.clock;
      track.clock = time;
      let offset = payload.data;
      for (const run of entries.filter(entry => entry.type === "trun")) {
        cursor = run.data;
        const fields = take() & 0xffffff, count = take();
        check(count + track.samples.length <= 64_000);
        if (fields & 1) offset = base + (take() | 0);
        const firstFlags = fields & 4 ? take() : sampleFlags;
        for (let i = 0; i < count; i++) {
          const delta = fields & 0x100 ? take() : duration;
          const n = fields & 0x200 ? take() : size;
          const attributes = fields & 0x400 ? take() : i === 0 ? firstFlags : sampleFlags;
          const composition = fields & 0x800 ? take() : 0;
          check(cursor <= run.end && offset >= payload.data && n > 0 && offset + n <= payload.end && length + n <= bytes.length);
          track.samples.push({ duration: Math.max(1, delta), size: n, offset: length,
            keyFrame: !(attributes & 0x10000), composition: versionOne(run) ? composition | 0 : composition });
          chunks.push(bytes.subarray(offset, offset + n));
          track.clock += Math.max(1, delta);
          length += n;
          offset += n;
        }
        check(cursor === run.end);
      }
    }
  }

  // One sample per chunk keeps offsets explicit across interleaved audio/video fragments.
  const earliest = Math.min(...streams.map(track => track.start / track.scale));
  const rendered = streams.map(track => {
    const { samples } = track;
    check(samples.length && (!track.video || samples[0]!.keyFrame));
    const duration = samples.reduce((sum, sample) => sum + sample.duration, 0);
    const delay = Math.round((track.start / track.scale - earliest) * movieScale);
    const mediaTime = Math.max(1, Math.round(duration * movieScale / track.scale));
    const header = durationHeader(track.header, mediaTime + delay);
    const edits = delay > 0 ? [pack("edts", pack("elst", words([0, 2, delay, -1, 65536, mediaTime, 0, 65536])))] : [];
    const keyframes = samples.flatMap((sample, index) => sample.keyFrame ? [index + 1] : []);
    const tables = [
      raw(track.description), times(samples, false),
      ...(samples.some(sample => sample.composition) ? [times(samples, true)] : []),
      ...(track.video ? [pack("stss", words([0, keyframes.length, ...keyframes]))] : []),
      pack("stsc", words([0, 1, 1, 1, 1])),
      pack("stsz", words([0, 0, samples.length, ...samples.map(sample => sample.size)]))
    ];
    const info = track.info.filter(box => box.type !== "stbl").map(raw);
    return {
      duration: mediaTime + delay,
      write(base: number) {
        const offsets = pack("stco", words([0, samples.length, ...samples.map(sample => base + sample.offset)]));
        const container = pack("minf", ...info, pack("stbl", ...tables, offsets));
        return pack("trak", header, ...edits, pack("mdia", durationHeader(track.mediaHeader, duration), raw(track.handler), container));
      }
    };
  });
  const header = durationHeader(mvhd, Math.max(...rendered.map(track => track.duration)));
  const index = (base: number) => pack("moov", header, ...rendered.map(track => track.write(base)));
  const offset = ftyp.length + index(0).length + 8;
  return join([ftyp, index(offset), words([length + 8, 0x6d646174]), ...chunks]);
}
