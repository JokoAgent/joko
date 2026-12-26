// @vitest-environment jsdom
import { fitImageMarks, imageMarkCrop, layoutImageMark, normalizeImageMarks, type ImageMark } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { ImageMarkEditor } from "./image-mark-editor.js";

afterEach(() => { localStorage.removeItem("joko.image.mark-tool.v1"); vi.restoreAllMocks(); });
const a = { x: 0.3, y: 0.35 }, b = { x: 0.55, y: 0.7 };
function createEditor(initial: ImageMark[] = []) {
  const editor = new ImageMarkEditor(initial, window, () => undefined);
  editor.size = editor.screen = { width: 1000, height: 800 };
  return editor;
}

it("keeps shape constraints, recoloring, hit selection and grouped movement independently undoable", () => {
  const e = createEditor();
  e.choose("rect");
  e.begin(a, false); e.move(b, false); e.shift(true); e.finish();
  const box = layoutImageMark(e.target!, 1000, 800).bounds;
  expect(box.width).toBeCloseTo(box.height);
  e.restyle({ filled: true, ink: "yellow", size: 2 });
  const marked = e.marks;
  expect(marked[0]).toMatchObject({ kind: "rect", filled: true, ink: "yellow", size: 2 });
  e.choose("select");
  expect(e.begin({ x: 0.4, y: 0.5 }, false)).toBe(true);
  e.move({ x: 0.5, y: 0.6 }, false); e.finish();
  expect(e.target!.points[0]!.x).toBeCloseTo(0.4);
  e.undo(); expect(e.marks).toEqual(marked); e.redo();
  const moved = e.marks;
  e.begin({ x: 0.5, y: 0.6 }, false); e.finish();
  for (let i = 0; i < 4; i++) e.key(new KeyboardEvent("keydown", { key: "ArrowRight" }));
  expect(e.target!.points[0]!.x).toBeCloseTo(0.404);
  e.undo(); expect(e.marks).toEqual(moved);
  e.clear(); expect(e.marks).toEqual([]); e.undo(); expect(e.marks).toEqual(moved);
});

it("fits around marks until a corner is moved and drops the crop with the last drawing", () => {
  const e = createEditor([{ kind: "arrow", points: [a, b] }]);
  e.toggleCrop();
  const crop = imageMarkCrop(e.marks, 1000, 800)!;
  expect(crop).toEqual({ x: 240, y: 220, width: 370, height: 400 });
  e.begin({ x: 0.24, y: 0.275 }, false);
  e.move({ x: 0.12, y: 0.125 }, false); e.finish();
  expect(e.marks.find(m => m.kind === "crop")?.fitted).toBeUndefined();
  const manual = imageMarkCrop(e.marks, 1000, 800)!;
  expect(manual.x).toBe(120);
  e.choose("step"); e.begin({ x: 0.9, y: 0.9 }, false); e.finish();
  expect(imageMarkCrop(e.marks, 1000, 800)).toEqual(manual);
  e.remove(); e.choose("select"); e.begin(a, false); e.finish(); e.remove();
  expect(e.marks).toEqual([]);
  expect(fitImageMarks([], 200, 300)).toBeUndefined();
});

it("finishes polygons, edits text, persists only styles, and distinguishes holding H from toggling it", () => {
  const e = createEditor([{ kind: "step", step: 7, points: [a] }]);
  e.choose("step"); e.begin(b, false); e.finish();
  expect(e.target?.step).toBe(8);
  e.choose("polygon");
  for (const point of [a, b, { x: 0.8, y: 0.9 }]) e.begin(point, false);
  e.undo(); expect(e.polygon).toHaveLength(2);
  e.begin({ x: 0.7, y: 0.2 }, false); e.begin(a, false);
  expect(e.target?.kind).toBe("polygon");
  e.choose("text"); e.restyle({ ink: "blue", size: 0 }); e.begin(b, false); e.finish();
  expect(e.pending).toBe(true);
  e.typeText("Only local"); e.applyText(); expect(e.target?.text).toBe("Only local");
  expect(e.editText()).toBe(true); e.typeText(""); e.applyText(); expect(e.marks).toHaveLength(3);
  const reopened = createEditor();
  expect(reopened.tool).toBe("text"); expect(reopened.style.ink).toBe("blue"); expect(reopened.marks).toEqual([]);
  expect(localStorage.getItem("joko.image.mark-tool.v1")).not.toContain("Only local");
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  e.peek(); expect(e.display).toEqual([]); now.mockReturnValue(400); e.unpeek(); expect(e.display).toEqual(e.marks);
  e.peek(); e.unpeek(); expect(e.display).toEqual([]); e.undo(); expect(e.display).toHaveLength(4);
});

it("rejects malformed or ambiguous marks before any editor can drop them", () => {
  const crop = { kind: "crop", points: [a, b] };
  expect(normalizeImageMarks([crop, crop])).toBeNull();
  for (const invalid of [{ kind: "linked" }, { kind: "step", step: 1000 }, { kind: "polygon" },
    { kind: "text", text: " " }, { kind: "crop" }, { ink: "url(example)" }, { size: 3 }, { fitted: true }]) {
    expect(normalizeImageMarks([{ points: [a], ...invalid }])).toBeNull();
  }
});
