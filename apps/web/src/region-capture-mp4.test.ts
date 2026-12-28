import { expect, it } from "vitest";
import { finalizeRecordedMp4 } from "./region-capture-mp4.js";

function word(value: number) {
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, value);
  return [...new Uint8Array(view.buffer)];
}
const text = (value: string) => [...new TextEncoder().encode(value)];
function box(name: string, ...parts: number[][]) {
  const body = parts.flat();
  return [...word(body.length + 8), ...text(name), ...body];
}
const full = (name: string, ...fields: number[]) => box(name, ...fields.map(word));

function fixture() {
  const file = box("ftyp", text("isom"), word(0), text("isom"));
  const track = (id: number, kind: string, scale: number) => box("trak", full("tkhd", 3, 0, 0, id, 0, 0),
    box("mdia", full("mdhd", 0, 0, 0, scale, 0), box("hdlr", word(0), word(0), text(kind)),
      box("minf", box("stbl", full("stsd", 0, 1)))));
  const movie = box("moov", full("mvhd", 0, 0, 0, 1000, 0), track(1, "vide", 30000), track(2, "soun", 48000),
    box("mvex", full("trex", 0, 1, 1, 1500, 4, 65536), full("trex", 0, 2, 1, 2400, 4, 0)));
  const part = (first: number) => {
    const fragment = (offset: number) => box("moof",
      box("traf", full("tfhd", 0x20000, 1), full("tfdt", 0, first * 3000),
        full("trun", 0x01000005, 2, offset, 0)),
      box("traf", full("tfhd", 0x20000, 2), full("tfdt", 0x01000000, 0, first * 4800 + 960),
        full("trun", 1, 2, offset + 8)));
    return [...fragment(fragment(0).length + 8), ...full("mdat", 100 + first, 200 + first, 300 + first, 400 + first)];
  };
  return new Uint8Array([...file, ...movie, ...part(0), ...part(1)]);
}

it("turns fragments into a seekable index with native audio/video clocks, relative starts, offsets and key frames", () => {
  const bytes = finalizeRecordedMp4(fixture());
  const view = new DataView(bytes.buffer);
  const ascii = new TextDecoder().decode(bytes);
  const fields = (tag: string, offset: number, count: number, last = false) => {
    const at = last ? ascii.lastIndexOf(tag) : ascii.indexOf(tag);
    expect(at).toBeGreaterThan(0);
    return Array.from({ length: count }, (_, i) => view.getUint32(at + 4 + offset + i * 4));
  };
  expect(ascii).not.toContain("moof");
  expect(ascii).not.toContain("mvex");
  expect(fields("mvhd", 16, 1)).toEqual([220]);
  expect(fields("mdhd", 16, 1)).toEqual([6000]);
  expect(fields("mdhd", 16, 1, true)).toEqual([9600]);
  expect(fields("elst", 8, 2)).toEqual([20, 0xffffffff]);
  expect(fields("stss", 4, 3)).toEqual([2, 1, 3]);
  expect(fields("stco", 8, 4).map(n => view.getUint32(n))).toEqual([100, 200, 101, 201]);
  expect(fields("stco", 8, 4, true).map(n => view.getUint32(n))).toEqual([300, 400, 301, 401]);
});

it("rejects partial, oversized and out-of-payload sample runs before publishing a preview", () => {
  const sample = fixture();
  expect(() => finalizeRecordedMp4(sample.slice(0, -1))).toThrow();
  for (const [field, value] of [[4, 0xffffffff], [8, 0], [8, 0xffffffff]] as const) {
    const damaged = sample.slice();
    const run = new TextDecoder().decode(damaged).indexOf("trun");
    new DataView(damaged.buffer).setUint32(run + 4 + field, value);
    expect(() => finalizeRecordedMp4(damaged)).toThrow();
  }
});
