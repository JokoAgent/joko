/** Sample the frozen source, never the dimming layer or the annotations. */
export function createPixelSampler({ bridge, canvas, image, mode, canCopy, notify }) {
  const panel = document.getElementById("pixel-sampler");
  const area = document.getElementById("pixel-sample");
  const context = area.getContext("2d", { willReadFrequently: true, colorSpace: "srgb" });
  const coordinates = document.getElementById("pixel-coordinates");
  const swatch = document.getElementById("pixel-color");
  const value = document.getElementById("pixel-value");
  let pending, frame, last;
  const clear = () => {
    panel.hidden = true;
    cancelAnimationFrame(frame);
    frame = pending = last = undefined;
  };
  const display = () => {
    frame = undefined;
    const source = image(), pointer = pending;
    if (!source || !pointer || !canCopy()) { clear(); return; }
    const bounds = canvas.getBoundingClientRect();
    const cx = pointer.x - bounds.left, cy = pointer.y - bounds.top;
    if (cx < 0 || cy < 0 || cx >= bounds.width || cy >= bounds.height) { clear(); return; }
    const x = Math.floor(cx * source.naturalWidth / bounds.width);
    const y = Math.floor(cy * source.naturalHeight / bounds.height);
    last = { x, y };
    if (mode() !== "screen") { panel.hidden = true; return; }
    context.clearRect(0, 0, 15, 15);
    context.drawImage(source, 7 - x, 7 - y);
    const pixel = context.getImageData(7, 7, 1, 1).data;
    const color = "#" + Array.from(pixel.subarray(0, 3), channel => channel.toString(16).padStart(2, "0")).join("").toUpperCase();
    swatch.style.backgroundColor = color;
    value.textContent = color;
    coordinates.textContent = x + ", " + y;
    panel.hidden = false;
    const place = (p, size, limit) => Math.round(Math.max(0, Math.min(limit - size,
      p + 20 + size <= limit ? p + 20 : p - 20 - size)));
    panel.style.left = place(pointer.x, panel.offsetWidth, innerWidth) + "px";
    panel.style.top = place(pointer.y, panel.offsetHeight, innerHeight) + "px";
  };
  canvas.addEventListener("pointermove", event => {
    if (!canCopy()) return;
    pending = { x: event.clientX, y: event.clientY };
    frame ??= requestAnimationFrame(display);
  });
  canvas.addEventListener("pointerleave", clear);
  return {
    clear,
    copy: rgb => {
      if (!canCopy()) return;
      if (frame !== undefined) { cancelAnimationFrame(frame); display(); }
      if (!last) return;
      const { x, y } = last;
      void bridge.copyColor(x, y, rgb ? "rgb" : "hex").then(() => notify(true), () => notify(false));
    }
  };
}
