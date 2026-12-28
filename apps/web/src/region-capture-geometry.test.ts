import { expect, it, vi } from "vitest";
import { WindowSelection } from "./region-capture-window.js";
import { imageScale } from "./region-capture-viewport.js";
import { CaptureAutoScroll } from "./region-capture-automatic.js";
import { adjustRegion, normalizedRegion, nudgeRegion, pixelRegion, regionHit, remapRegionPoint, type RegionHandle } from "./region-capture-geometry.js";

const display = { width: 5095, height: 2871 }, viewport = { width: 2547.5, height: 1435.5 };
const selection = { left: 200, top: 100, right: 520, bottom: 320 };

it("advances only an active scrolling capture and stops on drift, a moved target or eight still frames", async () => {
  const request = vi.fn(async (_command: string) => true);
  const state = vi.fn();
  const scroll = new CaptureAutoScroll(request, state);
  scroll.sample(0);
  expect(request).not.toHaveBeenCalled();
  await scroll.toggle();
  for (let i = 0; i < 7; i++) { scroll.sample(0); await Promise.resolve(); await Promise.resolve(); }
  expect(request.mock.calls.map(([command]) => command)).toEqual(["start", ...Array(7).fill("step")]);
  scroll.sample(0);
  expect(request).toHaveBeenLastCalledWith("stop");
  await scroll.toggle();
  scroll.sample(undefined);
  expect(state).toHaveBeenLastCalledWith("manual");
  await scroll.toggle();
  request.mockResolvedValueOnce(false);
  scroll.sample(26);
  await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith("unavailable"));
  const count = request.mock.calls.length;
  scroll.sample(26);
  expect(request).toHaveBeenCalledTimes(count);
});

it("ignores an automatic start or wheel receipt after pause and coalesces outstanding samples", async () => {
  let release!: (value: boolean) => void;
  const wait = () => new Promise<boolean>(resolve => { release = resolve; });
  const request = vi.fn(async (_command: string) => true).mockImplementationOnce(wait);
  const state = vi.fn();
  const scroll = new CaptureAutoScroll(request, state);
  const starting = scroll.toggle();
  scroll.stop();
  release(true);
  await starting;
  expect(state).toHaveBeenLastCalledWith("manual");
  await scroll.toggle();
  request.mockImplementationOnce(wait);
  scroll.sample(5);
  scroll.sample(5);
  scroll.stop();
  await scroll.toggle();
  release(false);
  await Promise.resolve();
  await Promise.resolve();
  expect(state).toHaveBeenLastCalledWith("automatic");
  expect(request.mock.calls.map(([command]) => command)).toEqual(["start", "stop", "start", "step", "stop", "start"]);
});

it("fits long screenshots by width or by both axes without enlarging small images", () => {
  const stage = { clientWidth: 832, clientHeight: 512 };
  expect(imageScale("width", 1600, 16000, stage)).toBe(0.5);
  expect(imageScale("fit", 1600, 16000, stage)).toBe(0.03);
  expect(imageScale("fit", 160, 90, stage)).toBe(1);
  expect(imageScale(1, 1600, 16000, stage)).toBe(1);
  expect(imageScale(8, 1600, 16000, stage)).toBe(4);
  expect(imageScale(0, 1600, 16000, stage)).toBe(0.01);
});

it("passes through both X11 holes and limits wheel choices to the topmost accepting subtree", () => {
  const back = { left: 0, top: 0, right: 0.98, bottom: 1 };
  const bounds = { ...back, right: 0.9 };
  const panel = { ...bounds, right: 0.7 };
  const field = { ...panel, bottom: 0.6 };
  const covered = { ...field, right: 0.55, bottom: 0.4 };
  const picker = new WindowSelection([{ bounds, children: [panel, field, covered], regions: [
    { parent: -1, bounding: [{ ...bounds, left: 0.1 }], input: [{ ...bounds, top: 0.1 }] },
    { parent: 0, input: [{ ...panel, left: 0.3 }] }, { parent: 1 }, { parent: 0 }
  ] }, { bounds: back, children: [] }]);
  for (const [x, y, expected] of [[0.05, 0.2, back], [0.2, 0.05, back], [0.2, 0.2, covered],
    [0.3, 0.3, field], [0.35, 0.6, panel], [0.7, 0.7, bounds]] as const) {
    picker.move({ x, y });
    expect(picker.current).toEqual(expected);
  }
  picker.move({ x: 0.4, y: 0.3 });
  picker.wheel({ timeStamp: 500, deltaMode: 1, deltaY: -1 });
  expect(picker.current).toEqual(panel);
  picker.move({ x: 0.05, y: 0.3 });
  expect(picker.current).toEqual(back);
});

it("coalesces hover samples and ignores responses after a different hover or a pointer press", async () => {
  const bounds = { left: 0, top: 0, right: 0.9, bottom: 0.9 };
  const document = { left: 0.2, top: 0.2, right: 0.8, bottom: 0.8 };
  const text = { left: 0.3, top: 0.3, right: 0.5, bottom: 0.5 };
  const result = { index: 0, children: [document, text], preferred: document };
  const queue: ((value: typeof result) => void)[] = [];
  const inspect = vi.fn(() => new Promise<typeof result>(resolve => queue.push(resolve)));
  const paint = vi.fn();
  const picker = new WindowSelection([{ bounds, children: [] }], inspect, paint);
  for (const x of [0.1, 0.2, 0.4]) picker.move({ x, y: 0.4 });
  expect(inspect).toHaveBeenCalledTimes(1);
  queue.shift()!(result);
  await vi.waitFor(() => expect(inspect).toHaveBeenLastCalledWith(0.4, 0.4));
  expect(picker.current).toEqual(bounds);
  queue.shift()!(result);
  await vi.waitFor(() => expect(picker.current).toEqual(document));
  picker.wheel({ timeStamp: 500, deltaMode: 0, deltaY: 120 });
  expect(picker.current).toEqual(text);
  picker.move({ x: 0.35, y: 0.4 });
  picker.hold();
  queue.shift()!({ ...result, children: [document] });
  await Promise.resolve();
  await Promise.resolve();
  expect(picker.current).toEqual(text);
  expect(paint).toHaveBeenCalledOnce();
});

it("keeps the foremost hovered region through wheel gestures and ignores occluded children", () => {
  const front = { left: 0.1, top: 0.1, right: 0.9, bottom: 0.6 };
  const child = { left: 0.3, top: 0.2, right: 0.5, bottom: 0.4 };
  const back = { left: 0, top: 0.1, right: 0.85, bottom: 0.8 };
  const picker = new WindowSelection([{ bounds: front, children: [front, { ...child }, child] },
    { bounds: back, children: [{ ...child, right: 0.45 }] }]);
  picker.move({ x: 0.4, y: 0.3 });
  expect(picker.current).toEqual(child);
  const precise = (timeStamp: number) => picker.wheel({ timeStamp, deltaMode: 0, deltaY: -30, wheelDeltaY: 90 });
  precise(10);
  expect(picker.current).toEqual(child);
  precise(30);
  precise(50);
  precise(70);
  picker.move({ x: 0.41, y: 0.3 });
  expect(picker.current).toEqual(front);
  precise(310);
  precise(330);
  expect(picker.current).toEqual({ left: 0, top: 0, right: 1, bottom: 1 });
  picker.wheel({ timeStamp: 400, deltaMode: 1, deltaY: 1 });
  expect(picker.current).toEqual(front);
  picker.move({ x: 0.4, y: 0.6 });
  expect(picker.current).toEqual(back);
  picker.clear();
  expect(picker.current).toBeUndefined();
});

it("round-trips the native pixel grid without drifting on fractional and mixed-density displays", () => {
  for (const width of [1792, 1920, 2560, 3232, 5095, 7680]) {
    const source = { width, height: 1091 };
    for (let x = 0; x < width; x += 17) {
      const area = { left: x, right: x + 1, top: 229, bottom: 230 };
      expect(pixelRegion(normalizedRegion(area, source), source)).toEqual(area);
    }
  }
  expect(pixelRegion({ left: 0.25, top: 0.5, right: 0.75, bottom: 1 }, display))
    .toEqual({ left: 1273, top: 1435, right: 3822, bottom: 2871 });
});

it.each([
  ["nw", 200, 100], ["n", 351, 98], ["ne", 525, 104], ["e", 516, 221],
  ["se", 519, 320], ["s", 281, 322], ["sw", 197, 315], ["w", 206, 221]
] as const)("moves only the chosen edges for %s", (handle, x, y) => {
  expect(regionHit(selection, { x, y })).toBe(handle);
  const next = adjustRegion(selection, handle as RegionHandle, 24, 29, display);
  expect(next).toEqual({ left: handle.includes("w") ? 224 : 200, top: handle.includes("n") ? 129 : 100,
    right: handle.includes("e") ? 544 : 520, bottom: handle.includes("s") ? 349 : 320 });
});

it("moves within one screen, keeps a nonempty crop and preserves original mark positions after resizing", () => {
  expect(regionHit(selection, { x: 199, y: 62 })).toBeUndefined();
  expect(regionHit(selection, { x: 315, y: 170 })).toBe("move");
  expect(adjustRegion(selection, "move", -5000, 5000, display)).toEqual({ left: 0, right: 320, top: 2651, bottom: 2871 });
  expect(adjustRegion(selection, "nw", 1000, 1000, display)).toMatchObject({ left: 519, top: 319 });
  const shifted = adjustRegion(selection, "nw", 80, 110, display);
  expect(remapRegionPoint({ x: 0.25, y: 0.5 }, selection, shifted)).toEqual({ x: 0, y: 0 });
  expect(remapRegionPoint({ x: 0, y: 0 }, selection, shifted)).toEqual({ x: -1 / 3, y: -1 });
});

it("nudges one native pixel or ten display units and resizes only the trailing edge with Alt", () => {
  expect(nudgeRegion(selection, "ArrowUp", false, false, display, viewport)).toEqual({ ...selection, top: 99, bottom: 319 });
  expect(nudgeRegion(selection, "ArrowDown", true, false, display, viewport)).toEqual({ ...selection, bottom: 321 });
  expect(nudgeRegion(selection, "ArrowLeft", false, true, display, viewport)).toEqual({ ...selection, left: 180, right: 500 });
  expect(nudgeRegion(selection, "ArrowRight", true, true, display, viewport)).toEqual({ ...selection, right: 540 });
});
