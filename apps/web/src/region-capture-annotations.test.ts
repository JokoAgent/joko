import { expect, it, vi } from "vitest";
import { hitMark, markBounds, markHistory, markSize, nextStep, offsetMark, snapEnd, type RegionMark } from "./region-capture-annotations.js";

const canvas = { width: 800, height: 400 };
const start = { x: 0.25, y: 0.25 }, end = { x: 0.75, y: 0.75 };
const box: RegionMark = { tool: "outline", size: 1, scale: 2, color: "#b33a32", points: [start, end], label: "" };
const measure = (line: string, size: number) => line.length * size / 2;

it("hits the stroke of each hollow shape and the interior of a redaction on a scaled display", () => {
  const hit = (tool: RegionMark["tool"], x: number, y: number) => hitMark({ ...box, tool }, { x, y }, canvas, 2, measure);
  for (const shape of ["outline", "ellipse"] as const) {
    expect(hit(shape, 0.5, 0.27)).toBe(true);
    expect(hit(shape, 0.5, 0.5)).toBe(false);
  }
  expect(hit("ellipse", 0.25, 0.25)).toBe(false);
  for (const line of ["line", "arrow", "pen", "highlight"] as const) {
    expect(hit(line, 0.52, 0.5)).toBe(true);
    expect(hit(line, 0.25, 0.75)).toBe(false);
  }
  for (const effect of ["mosaic", "blur"] as const) {
    expect(hit(effect, 0.5, 0.5)).toBe(true);
    expect(hit(effect, 0.5, 0.8)).toBe(false);
  }
});

it("measures multiline text, respects step size and avoids reusing a remaining number", () => {
  const text: RegionMark = { ...box, tool: "text", points: [start], label: "y\nzoom" };
  expect(markBounds(text, canvas, measure)).toEqual({ left: 200, top: 100, right: 288, bottom: 210 });
  expect(hitMark(text, { x: 0.35, y: 0.5 }, canvas, 2, measure)).toBe(true);
  const step: RegionMark = { ...text, tool: "step", label: "4" };
  expect(markSize(step)).toBe(28);
  expect(nextStep([text, step, { ...step, label: "1" }])).toBe(5);
});

it("constrains shapes and arrows in pixels across landscape and portrait crops", () => {
  expect(snapEnd("outline", start, { x: 0.15, y: 0.5 }, canvas)).toEqual({ x: 0.125, y: 0.5 });
  expect(snapEnd("line", start, { x: 0.7, y: 0.3 }, canvas).y).toBeCloseTo(start.y);
  const corner = snapEnd("arrow", start, { x: 0.65, y: 0.5 }, { width: 400, height: 800 });
  expect((corner.x - start.x) * 400).toBeCloseTo((corner.y - start.y) * 800);
});

it("remaps shared marks once across edit history, discards branches and resets on reselect", () => {
  const history = markHistory();
  history.commit([box]);
  const moved = offsetMark(box, -0.5, 0.25);
  history.commit([box, moved]);
  history.commit([moved]);
  history.undo();
  const remap = vi.fn(({ x, y }: { x: number; y: number }) => ({ x: x + 0.25, y }));
  history.remap(remap);
  expect(remap).toHaveBeenCalledTimes(4);
  expect(history.marks.map(mark => mark.points[0]?.x)).toEqual([0.5, 0]);
  history.redo();
  expect(history.marks[0]?.points[0]).toEqual({ x: 0, y: 0.5 });
  history.undo();
  history.commit([]);
  expect(history.canRedo).toBe(false);
  for (let i = 0; i < 120; i++) history.commit([box]);
  for (let i = 0; i < 100; i++) history.undo();
  expect(history.canUndo).toBe(false);
  history.clear();
  expect(history.marks).toEqual([]);
  expect(history.canRedo).toBe(false);
});
