import { adjustRegion, normalizedRegion, nudgeRegion, pixelRegion, regionHit, remapRegionPoint } from "./region-capture-geometry.js";

const viewport = () => ({ width: innerWidth, height: innerHeight });
const same = (a, b) => ["left", "top", "right", "bottom"].every(key => a[key] === b[key]);

export function createRegionFrame({ view, canvas, stage, controls, bridge, active, movable, drawing, onAdjust, onCrop, onClear, fail }) {
  const box = document.getElementById("region-bounds");
  const size = document.getElementById("region-size");
  let original, pixels, rect, drag, pending, applying = false;
  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true };

  const screenRect = bounds => {
    const unit = normalizedRegion(bounds, pixels);
    return { top: unit.top * innerHeight, left: unit.left * innerWidth, bottom: unit.bottom * innerHeight, right: unit.right * innerWidth };
  };
  const display = bounds => {
    const { top, left, bottom, right } = screenRect(bounds);
    size.textContent = (bounds.right - bounds.left) + " × " + (bounds.bottom - bounds.top);
    size.style.left = Math.max(0, Math.min(innerWidth - 116, left)) + "px";
    size.style.top = (top < 26 ? top + 5 : top - 26) + "px";
    view.style.setProperty("--region-top", top + "px");
    view.style.setProperty("--region-left", left + "px");
    view.style.setProperty("--region-width", (right - left) + "px");
    view.style.setProperty("--region-height", (bottom - top) + "px");
    view.toggleAttribute("data-adjusting", !!drag || applying);
    const toolbar = controls.offsetHeight;
    const toolbarY = bottom + 12 + toolbar <= innerHeight - 8 ? bottom + 12 : top >= toolbar + 20 ? top - 12 - toolbar : 8;
    controls.style.top = Math.round(toolbarY) + "px";
  };

  function show(visible) {
    const enabled = !!(visible && rect);
    box.hidden = size.hidden = !enabled;
    if (original) original.hidden = !enabled;
    view.toggleAttribute("data-region", enabled);
    if (enabled) display(rect);
    else {
      view.removeAttribute("data-adjusting");
      controls.style.removeProperty("top");
      stage.style.removeProperty("cursor");
    }
  }

  const apply = async next => {
    if (applying) { pending = next; return; }
    if (!rect || same(next, rect)) { show(true); return; }
    applying = true;
    try {
      while (next !== undefined && !controller.signal.aborted) {
        pending = next;
        display(next);
        const image = await bridge.select(normalizedRegion(next, pixels));
        if (controller.signal.aborted) return;
        const previous = rect;
        await onCrop(image, point => remapRegionPoint(point, previous, next));
        rect = next;
        next = same(pending, next) ? undefined : pending;
      }
    } catch { fail(); }
    finally { applying = false; pending = undefined; if (!controller.signal.aborted) show(true); }
  };

  const hit = event => {
    if (!rect || !active() || applying || drawing() || !stage.contains(event.target) || event.target.matches("textarea")) return;
    const handle = regionHit(screenRect(rect), { x: event.clientX, y: event.clientY });
    return handle === "move" && !movable(event) ? undefined : handle;
  };
  const updateDrag = event => adjustRegion(rect, drag.handle, (event.clientX - drag.x) * pixels.width / innerWidth,
    (event.clientY - drag.y) * pixels.height / innerHeight, pixels);
  stage.addEventListener("pointerdown", event => {
    if (drag || event.button !== 0) return;
    const handle = hit(event);
    if (!handle) return;
    event.preventDefault();
    event.stopPropagation();
    onAdjust();
    stage.setPointerCapture(event.pointerId);
    drag = { handle, id: event.pointerId, x: event.clientX, y: event.clientY };
  }, options);
  stage.addEventListener("pointermove", event => {
    if (drag) {
      if (drag.id === event.pointerId) display(updateDrag(event));
      return;
    }
    const handle = hit(event);
    stage.style.cursor = handle ? (handle === "move" ? "move" : handle + "-resize") : "";
    canvas.style.cursor = handle ? "inherit" : "";
  }, options);
  stage.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId) return;
    const next = updateDrag(event);
    drag = undefined;
    void apply(next);
  }, options);
  for (const type of ["pointercancel", "lostpointercapture"]) stage.addEventListener(type, event => {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    show(true);
  }, options);

  const observer = new ResizeObserver(() => {
    if (rect && !box.hidden && !drag && !applying) display(rect);
  });
  observer.observe(controls);
  window.addEventListener("resize", () => { if (!box.hidden && !drag && !applying) display(rect); }, options);
  return {
    freeze(image) {
      pixels = { width: image.naturalWidth, height: image.naturalHeight };
      original = image;
      original.id = "region-original";
      original.alt = "";
      original.draggable = false;
      original.hidden = true;
      stage.prepend(image);
    },
    set(unit) { rect = unit && pixels ? pixelRegion(unit, pixels) : undefined; },
    show,
    get adjusting() { return !!drag || applying; },
    nudge(event) {
      if (!rect || !active() || drawing() || drag || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return false;
      event.preventDefault();
      void apply(nudgeRegion(pending ?? rect, event.key, event.altKey, event.shiftKey, pixels, viewport()));
      return true;
    },
    async clear() {
      if (!original || drag || applying || drawing() || !bridge.clear) return;
      applying = true;
      try {
        if (await bridge.clear() && !controller.signal.aborted) {
          rect = undefined;
          show(false);
          onClear(original);
        }
      } catch { fail(); }
      finally { applying = false; }
    },
    dispose() {
      controller.abort();
      observer.disconnect();
      original?.remove();
      original = rect = pixels = pending = undefined;
    }
  };
}
