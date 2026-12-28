export function mountCapturePin(bridge, initial, canvas, notice) {
  const mac = initial.platform === "darwin";
  const local = initial.locale === "zh-CN";
  const unlock = document.getElementById("pin-unlock"), badge = document.getElementById("pin-zoom");
  const help = local ? "拖动贴图，滚轮缩放，右键查看更多操作" : "Drag to move, scroll to zoom, or right-click for more actions";
  canvas.title = help;
  canvas.setAttribute("aria-label", help);
  unlock.title = local ? "关闭鼠标穿透" : "Turn off click through";
  unlock.setAttribute("aria-label", unlock.title);
  const failed = local ? "贴图操作失败，请重试。" : "Could not complete the pin action. Try again.";
  const events = new AbortController(), options = { signal: events.signal };
  const handle = (action, ...args) => { void bridge.pin(action, ...args).catch(() => notice(failed)); };
  let locked = false, pointer, frame, wheel = 0, pinch = 0, pinchFrame, timer, zoom = 1;
  const endDrag = () => {
    if (pointer === undefined) return;
    if (canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
    pointer = undefined;
    if (frame !== undefined && !locked) handle("dragMove");
    cancelAnimationFrame(frame);
    frame = undefined;
    handle("dragEnd");
  };
  const render = state => {
    locked = state.passThrough;
    unlock.hidden = !locked;
    if (locked) endDrag();
    if (initial.platform === "linux") {
      document.documentElement.dataset.pinWindow = "";
      canvas.style.opacity = String(state.opacity);
    }
    if (zoom !== state.zoom) {
      zoom = state.zoom;
      badge.hidden = false;
      badge.textContent = Math.round(zoom * 100) + "%";
      clearTimeout(timer);
      timer = setTimeout(() => { badge.hidden = true; }, 900);
    }
    notice(state.failed ? failed : "");
  };
  const off = bridge.onPinChanged(render);
  render(initial.pin);
  unlock.addEventListener("pointerenter", () => handle("unlockHover", true), options);
  unlock.addEventListener("pointerleave", () => handle("unlockHover", false), options);
  unlock.addEventListener("click", () => handle("unlock"), options);
  canvas.addEventListener("pointerdown", event => {
    if (locked || event.button !== 0 || pointer !== undefined) return;
    pointer = event.pointerId;
    canvas.setPointerCapture(pointer);
    handle("dragStart");
  }, options);
  canvas.addEventListener("pointermove", event => {
    if (pointer !== event.pointerId) return;
    frame ??= requestAnimationFrame(() => { frame = undefined; if (pointer !== undefined) handle("dragMove"); });
  }, options);
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    canvas.addEventListener(type, event => { if (pointer === event.pointerId) endDrag(); }, options);
  }
  canvas.addEventListener("dblclick", () => { if (!locked) void bridge.cancel().catch(() => notice(failed)); }, options);
  canvas.addEventListener("contextmenu", event => { event.preventDefault(); if (!locked) handle("menu"); }, options);
  canvas.addEventListener("wheel", event => {
    event.preventDefault();
    if (locked) return;
    const { deltaY, clientX, clientY } = event;
    if (mac && event.ctrlKey) {
      pinch -= Math.max(-50, Math.min(50, deltaY)) / (100 * Math.log(1.1));
      pinchFrame ??= requestAnimationFrame(() => {
        if (pinch && !locked) handle("zoom", pinch, clientX, clientY);
        pinchFrame = undefined; pinch = 0;
      });
      return;
    }
    const precise = event.wheelDeltaY ? event.wheelDeltaY === -3 * deltaY : event.deltaMode === 0 && !Number.isInteger(deltaY);
    if (mac && !event.metaKey && precise) return;
    wheel += deltaY;
    if (Math.abs(wheel) < 40) return;
    const step = Math.sign(-wheel);
    wheel = 0;
    if (mac ? event.metaKey : event.ctrlKey) handle("opacity", step);
    else handle("zoom", step, clientX, clientY);
  }, { ...options, passive: false });
  window.addEventListener("keydown", event => {
    if (locked || event.altKey || event.isComposing || event.repeat) return;
    const key = event.key.toLowerCase(), mod = mac ? event.metaKey : event.ctrlKey;
    if (mod && (key === "s" || key === "c")) {
      event.preventDefault();
      handle(key === "s" ? "save" : "copy");
    } else if (!mod && key === "0") { event.preventDefault(); handle("reset"); }
    else if (key === "contextmenu" || event.shiftKey && key === "f10") { event.preventDefault(); handle("menu"); }
  }, options);
  return () => {
    off();
    events.abort();
    cancelAnimationFrame(frame);
    cancelAnimationFrame(pinchFrame);
    clearTimeout(timer);
  };
}
