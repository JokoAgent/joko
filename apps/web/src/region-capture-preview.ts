import type { ScrollFrame } from "./region-capture-scroll.js";

/** The recorder owns the original strips. Only rasterize rows intersecting the
 * visible preview, and never feed the scaled preview back into an export. */
export function mountScrollPreview(view: HTMLElement) {
  const track = document.createElement("div");
  const canvas = document.createElement("canvas");
  const source = document.createElement("canvas");
  track.append(canvas);
  view.replaceChildren(track);
  view.hidden = false;
  const events = new AbortController();
  const options = { signal: events.signal, passive: true };
  let parts: readonly ScrollFrame[] = [];
  let height = 0, scale = 1, frame = 0;
  let follow: "top" | "bottom" | undefined = "bottom";

  function paint() {
    frame = 0;
    const first = parts[0];
    if (!first || !view.clientWidth || !view.clientHeight) return;
    const start = Math.max(0, Math.floor(view.scrollTop / scale));
    const end = Math.min(height, Math.ceil((view.scrollTop + view.clientHeight) / scale));
    if (end <= start) return;
    source.width = first.width;
    source.height = end - start;
    const rows = source.getContext("2d");
    if (!rows) return;
    let offset = 0;
    for (const strip of parts) {
      if (offset >= end) break;
      if (offset + strip.height > start) rows.putImageData(new ImageData(strip.data, strip.width, strip.height), 0, offset - start);
      offset += strip.height;
    }
    const density = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(view.clientWidth * density));
    canvas.height = Math.max(1, Math.round(source.height * scale * density));
    canvas.style.top = `${start * scale}px`;
    canvas.style.height = `${source.height * scale}px`;
    canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
  }

  const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };
  function layout(prepend = 0) {
    const first = parts[0];
    if (!first || !view.clientWidth) return;
    const anchor = view.scrollTop / scale + prepend;
    scale = view.clientWidth / first.width;
    track.style.height = Math.ceil(height * scale) + "px";
    view.scrollTop = follow === "bottom" ? view.scrollHeight : follow === "top" ? 0 : anchor * scale;
    schedule();
  }

  const inspect = () => { follow = undefined; };
  view.addEventListener("wheel", inspect, options);
  view.addEventListener("pointerdown", inspect, options);
  view.addEventListener("keydown", event => {
    if (["ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", " "].includes(event.key)) inspect();
  }, options);
  view.addEventListener("scroll", schedule, options);
  const resize = new ResizeObserver(() => layout());
  resize.observe(view);
  return {
    update(strips: readonly ScrollFrame[], rows: number, prepend: number) {
      parts = strips;
      height = rows;
      if (follow) follow = prepend ? "top" : "bottom";
      layout(prepend);
    },
    dispose() {
      events.abort();
      resize.disconnect();
      if (frame) cancelAnimationFrame(frame);
      parts = [];
      view.hidden = true;
      view.replaceChildren();
      canvas.width = source.width = 1;
    }
  };
}
