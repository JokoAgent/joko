type Zoom = number | "width" | "fit";

export function imageScale(zoom: Zoom, width: number, height: number, viewport: { clientWidth: number; clientHeight: number }) {
  if (typeof zoom === "number") return Math.max(0.01, Math.min(4, zoom));
  return Math.max(0.01, Math.min(1, (viewport.clientWidth - 32) / width,
    zoom === "fit" ? (viewport.clientHeight - 32) / height : Infinity));
}

/** The scrolling image is always drawn and exported in source pixels.
 * Zoom only changes the canvas's CSS rectangle and the visible scroll offset. */
export function mountImageViewport(stage: HTMLElement, canvas: HTMLCanvasElement, align: () => void) {
  const element = (id: string) => document.getElementById(id)!;
  const controller = new AbortController();
  const { signal } = controller;
  const tools = element("viewport-actions");
  tools.hidden = false;
  element("editor-dimensions").textContent = canvas.width + " × " + canvas.height;
  let mode: Zoom = "width";
  let scale = 1;
  function paint() {
    scale = imageScale(mode, canvas.width, canvas.height, stage);
    canvas.style.width = canvas.width * scale + "px";
    canvas.style.height = canvas.height * scale + "px";
    element("editor-scale").textContent = Math.round(100 * scale) + "%";
    element("fit-width").setAttribute("aria-pressed", String(mode === "width"));
    element("fit-image").setAttribute("aria-pressed", String(mode === "fit"));
    element("actual-size").setAttribute("aria-pressed", String(mode === 1));
    element("zoom-in").toggleAttribute("disabled", scale >= 4);
    element("zoom-out").toggleAttribute("disabled", scale <= 0.01);
    align();
  }
  function change(next: Zoom, anchor?: MouseEvent) {
    const viewport = stage.getBoundingClientRect();
    const x = anchor?.clientX ?? viewport.left + stage.clientWidth / 2;
    const y = anchor?.clientY ?? viewport.top + stage.clientHeight / 2;
    const before = canvas.getBoundingClientRect();
    const u = (x - before.left) / before.width, v = (y - before.top) / before.height;
    mode = next;
    paint();
    const after = canvas.getBoundingClientRect();
    stage.scrollLeft += after.left + u * after.width - x;
    stage.scrollTop += after.top + v * after.height - y;
    align();
  }
  element("fit-width").addEventListener("click", () => change("width"), { signal });
  element("fit-image").addEventListener("click", () => change("fit"), { signal });
  element("actual-size").addEventListener("click", () => change(1), { signal });
  element("zoom-in").addEventListener("click", () => change(scale * 1.2), { signal });
  element("zoom-out").addEventListener("click", () => change(scale / 1.2), { signal });
  stage.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    if (!event.deltaY) return;
    const factor = !event.deltaMode && Math.abs(event.deltaY) < 60
      ? Math.exp(-event.deltaY * 0.01) : event.deltaY < 0 ? 1.1 : 1 / 1.1;
    change(scale * factor, event);
  }, { passive: false, signal });
  stage.addEventListener("scroll", align, { passive: true, signal });
  const observer = new ResizeObserver(paint);
  observer.observe(stage);
  paint();
  return () => { controller.abort(); observer.disconnect(); };
}
