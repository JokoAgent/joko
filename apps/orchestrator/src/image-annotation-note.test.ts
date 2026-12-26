import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { InputContentSchema, describeImageMarks, readMarkedImage, type ImageMark } from "@joko/contracts";
import { expect, it } from "vitest";
import { imageAnnotationNote } from "./image-annotation-note.js";
import { fromProtoInputContent, toProtoInputContent } from "./proto-mapper.js";

const blob = { id: "original-rendered", sha256: "a".repeat(64), byteLength: 1123, mimeType: "image/png" };
const crop: ImageMark = { kind: "crop", points: [{ x: 0.25, y: 0.25 }, { x: 0.75, y: 0.75 }] };

it("preserves user text and crop metadata on queue replay, numbering the real image positions at dispatch", () => {
  const annotation = describeImageMarks([
    { points: [{ x: 0.2, y: 0.3 }, { x: 0.375, y: 0.4 }] },
    { kind: "text", text: '  导出  \n "file"\t ', points: [{ x: 0.5, y: 0.5 }] },
    { kind: "step", step: 7, points: [{ x: 0.52, y: 0.51 }] },
    { kind: "text", text: "outside", points: [{ x: 0.02, y: 0.02 }] }, crop
  ], { width: 1000, height: 800 });
  expect(annotation.crop).toMatchObject({ x0: 0.25, y0: 0.25, x1: 0.75, y1: 0.75 });
  expect(annotation.regions[0]).toEqual({ x0: 0, x1: 0.25, y0: 0.1, y1: 0.3, labels: [] });
  expect(annotation.regions).toHaveLength(3);
  const input = { text: "Read this", images: [{ blob: { ...blob, id: "unmarked" } }, { blob, annotation }], files: [],
    mentions: [], disposition: "prompt" as const };
  const wire = fromBinary(InputContentSchema, toBinary(InputContentSchema, toProtoInputContent(input)));
  const replay = fromProtoInputContent(wire);
  expect(replay).toEqual(input);
  const note = imageAnnotationNote(replay.images);
  expect(note).toContain("image 2: x 0.25–0.75, y 0.25–0.75");
  expect(note).toContain("image 2: x 0.00–0.25, y 0.10–0.30");
  expect(note).toContain('(labeled "导出 file")');
  expect(note).toContain('(labeled "7")');
  expect(note).not.toMatch(/outside|image 1|original-rendered/u);
  expect(note?.split("\n")).toHaveLength(3);
  expect(imageAnnotationNote([{ blob }])).toBeUndefined();
  expect(imageAnnotationNote([{ blob, annotation: { regions: [] } }])).toMatch(/user added/u);
  const part = wire.parts[2]!.content;
  if (part.case !== "image") throw new Error("Missing image.");
  part.value.annotation!.regions[0]!.x1 = Number.NaN;
  expect(() => fromProtoInputContent(wire)).toThrow(/marked image regions/u);
});

it("merges touching marks transitively, retains separate labels and bounds untrusted data", () => {
  const pen = (x0: number, x1: number): ImageMark => ({ points: [{ x: x0, y: 0.2 }, { x: x1, y: 0.4 }] });
  expect(describeImageMarks([pen(0, 0.2), pen(0.4, 0.6), pen(0.2, 0.4)]).regions)
    .toEqual([{ x0: 0, x1: 0.6, y0: 0.2, y1: 0.4, labels: [] }]);
  const areas = describeImageMarks(Array.from({ length: 10 }, (_, i) => pen(i / 10, i / 10 + 0.05)));
  expect(areas.regions).toHaveLength(6);
  const many = describeImageMarks(Array.from({ length: 25 }, (_, i) => ({
    kind: "step", step: i + 1, points: [{ x: 0, y: 0 }]
  })));
  expect(many.regions).toHaveLength(20);
  expect(readMarkedImage(many)).toEqual(many);
  const first = many.regions[0]!;
  expect(readMarkedImage({ regions: [...many.regions, first] })).toBeUndefined();
  expect(readMarkedImage({ regions: [...areas.regions, areas.regions[0]] })).toBeUndefined();
  expect(readMarkedImage({ regions: [], crop: first })).toBeUndefined();
  expect(readMarkedImage({ regions: [{ ...first, y0: 0.7, y1: 0.2 }] })).toBeUndefined();
  expect(readMarkedImage({ regions: [{ ...first, labels: ["a", "b", "c", "d", "e"] }] })).toBeUndefined();
  const cleaned = readMarkedImage({ regions: [{ ...first, labels: ['"\u0000\n标\u202e注', "🍊".repeat(80)] }] });
  expect(cleaned?.regions[0]?.labels).toEqual(["标 注", "🍊".repeat(59) + "…"]);
});
