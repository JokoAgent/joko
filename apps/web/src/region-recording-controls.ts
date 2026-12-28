import type { RegionMark } from "./region-capture-annotations.js";

type Tool = "pen" | "outline" | "arrow";
interface Point { x: number; y: number }
type RecordingMark = RegionMark & { tool: Tool; points: Point[] };

/** Keep the last clean frame separate from the transparent drawing layer.
 * Redrawing a paused preview never requests a frame from the encoder. */
export function mountRecordingControls(
  size: { width: number; height: number },
  move: (expanded: boolean, x: number, y: number) => Promise<boolean>,
  drawMark: (mark: RegionMark, target: CanvasRenderingContext2D) => void,
  noRoom: () => void
) {
  const grip = document.querySelector<HTMLButtonElement>("#live-move")!;
  const toggle = document.querySelector<HTMLButtonElement>("#live-annotate")!;
  const panel = document.querySelector<HTMLElement>("#live-markup")!;
  const preview = panel.querySelector("canvas")!;
  const tools = panel.querySelectorAll<HTMLButtonElement>("[data-tool]");
  const undo = panel.querySelector<HTMLButtonElement>("#live-undo")!;
  const clean = document.createElement("canvas"), ink = document.createElement("canvas");
  for (const canvas of [preview, clean, ink]) {
    canvas.width = size.width;
    canvas.height = size.height;
  }
  const visible = preview.getContext("2d")!, source = clean.getContext("2d")!, layer = ink.getContext("2d")!;
  const events = new AbortController();
  const { signal } = events;
  const marks: RecordingMark[] = [];
  let tool: Tool | undefined;
  let stroke: { id: number; mark: RecordingMark } | undefined;
  let drag: { id: number; x: number; y: number } | undefined;
  let pending = 0;
  let expanded = false;

  function paint() {
    if (!expanded) return;
    visible.drawImage(clean, 0, 0);
    visible.drawImage(ink, 0, 0);
  }

  function redraw() {
    undo.disabled = !marks.length;
    layer.clearRect(0, 0, size.width, size.height);
    for (const mark of marks) drawMark(mark, layer);
    if (stroke) drawMark(stroke.mark, layer);
    paint();
  }

  function choose(next: Tool | undefined) {
    tool = next;
    for (const button of tools) button.setAttribute("aria-pressed", String(button.dataset.tool === tool));
    preview.style.cursor = tool ? "crosshair" : "default";
  }
  for (const button of tools) {
    const kind = button.dataset.tool as Tool;
    button.addEventListener("click", () => choose(kind === tool ? undefined : kind), { signal });
  }
  choose(undefined);
  undo.disabled = true;
  undo.addEventListener("click", () => { marks.pop(); redraw(); }, { signal });

  function point(event: PointerEvent) {
    const rect = preview.getBoundingClientRect();
    const unit = (value: number) => Math.min(1, Math.max(0, value));
    return { x: unit((event.clientX - rect.left) / rect.width), y: unit((event.clientY - rect.top) / rect.height) };
  }
  preview.addEventListener("pointerdown", event => {
    if (!tool || stroke || event.button !== 0 || marks.length >= 100) return;
    preview.setPointerCapture(event.pointerId);
    // Use the editor's medium pen as the minimum. Thin chroma-only strokes
    // can disappear while encoding subsampled video, especially over text.
    stroke = { id: event.pointerId, mark: { tool, points: [point(event)], size: 1,
      color: "#b33a32", scale: Math.max(1, size.width / 1400), label: "" } };
    redraw();
  }, { signal });
  function extend(event: PointerEvent) {
    if (event.pointerId !== stroke?.id) return;
    const points = stroke.mark.points;
    const next = point(event), previous = points[points.length - 1]!;
    if (next.x === previous.x && next.y === previous.y) return;
    if (stroke.mark.tool !== "pen") points.length = 1;
    if (points.length < 4000) points.push(next);
    redraw();
  }
  preview.addEventListener("pointermove", extend, { signal });
  preview.addEventListener("pointerup", event => {
    if (event.pointerId !== stroke?.id) return;
    extend(event);
    marks.push(stroke.mark);
    stroke = undefined;
    redraw();
  }, { signal });
  function abandon(event: PointerEvent) {
    if (event.pointerId !== stroke?.id) return;
    stroke = undefined;
    redraw();
  }
  preview.addEventListener("pointercancel", abandon, { signal });
  preview.addEventListener("lostpointercapture", abandon, { signal });

  async function place(next: boolean, x: number, y: number) {
    const request = ++pending;
    const accepted = await move(next, Math.round(x), Math.round(y)).catch(() => false);
    if (signal.aborted || pending !== request) return;
    if (!accepted) { noRoom(); return; }
    expanded = next;
    panel.hidden = !expanded;
    toggle.setAttribute("aria-expanded", String(expanded));
    paint();
  }
  grip.hidden = toggle.hidden = false;
  toggle.setAttribute("aria-expanded", "false");
  toggle.addEventListener("click", () => { void place(!expanded, window.screenX, window.screenY); }, { signal });
  grip.addEventListener("keydown", event => {
    const dx = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const dy = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    void place(expanded, window.screenX + dx * 16, window.screenY + dy * 16);
  }, { signal });
  grip.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    grip.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.screenX - window.screenX, y: event.screenY - window.screenY };
  }, { signal });
  function follow(event: PointerEvent) {
    if (drag?.id === event.pointerId) void place(expanded, event.screenX - drag.x, event.screenY - drag.y);
  }
  grip.addEventListener("pointermove", follow, { signal });
  grip.addEventListener("pointerup", follow, { signal });
  grip.addEventListener("lostpointercapture", event => { if (drag?.id === event.pointerId) drag = undefined; }, { signal });

  return {
    composite(output: CanvasRenderingContext2D) {
      source.drawImage(output.canvas, 0, 0);
      if (marks.length || stroke) output.drawImage(ink, 0, 0);
      paint();
    },
    dispose() {
      events.abort();
      panel.hidden = grip.hidden = toggle.hidden = true;
      for (const canvas of [preview, clean, ink]) canvas.width = canvas.height = 1;
      marks.length = 0;
      drag = stroke = undefined;
    }
  };
}
