import { createRegionFrame } from "./region-capture-frame.js";
import { mountImageViewport } from "./region-capture-viewport.js";
import { mountScrollPreview } from "./region-capture-preview.js";
import { CaptureAutoScroll } from "./region-capture-automatic.js";
import { WindowSelection } from "./region-capture-window.js";
import { createCaptureInk } from "./region-capture-ink.js";
import { markSize } from "./region-capture-annotations.js";
import { createPixelSampler } from "./region-capture-sampler.js";
import { mountCapturePin } from "./region-capture-pin.js";
import { RecordingAudioError } from "./region-capture-inputs.js";
import { beginRegionRecording, mp4RecordingType } from "./region-capture-live.js";
import { mountRecordingControls } from "./region-recording-controls.js";

const bridge = window.jokoRegionCapture;
const element = (id) => document.getElementById(id);
const view = element("view");
const canvas = element("capture");
const context = canvas.getContext("2d");
const effectSample = document.createElement("canvas");
const effectContext = effectSample.getContext("2d");
const controls = element("controls");
const status = element("status");
let picture;
let mode;
let start;
let current;
let heldPointer;
let dragged = false;
let hover = new WindowSelection();
let busy = false;
let frozen = false;
let scrollingResult = false;
let releaseViewport;
let pendingPaint = 0;
let activeRecording;
let recordedBlob;
let playbackUrl;
let pageHidden = false;
let canRecord = false;
let lastRegion, noticeTimer;
const stage = element("stage");
const ink = createCaptureInk({ canvas, position, paint,
  enabled: () => mode === "edit" && !busy && !region.adjusting && heldPointer === undefined });
const region = createRegionFrame({
  view, stage, canvas, controls, bridge,
  active: () => mode === "edit" && canRecord && !busy && !ink.editing,
  movable: ink.movable,
  onAdjust: ink.deselect,
  drawing: () => heldPointer !== undefined,
  onCrop: async (image, remap) => {
    await showImage(image);
    ink.remap(remap);
    sampler.clear();
    paint();
  },
  onClear: image => {
    picture = image;
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canRecord = false;
    ink.clear();
    notice("");
    changeMode("screen");
  },
  fail: () => notice(copy.unavailable)
});
const sampler = createPixelSampler({ bridge, canvas, image: () => picture, mode: () => mode,
  canCopy: () => !busy && !pageHidden && typeof bridge?.copyColor === "function" && (mode === "screen" || mode === "edit" && canRecord),
  notify: ok => {
    notice(ok ? document.documentElement.lang === "zh-CN" ? "已复制颜色" : "Color copied" : copy.unavailable);
    noticeTimer = setTimeout(() => notice(""), 1_500);
  }
});

const chinese = {
  annotate: "标注", noRoom: "选区外空间不足，无法展开标注。请缩小选区或更换屏幕。",
  reselect: "重新选区", lastRegion: "上次选区 (R)", choose: "拖动以选择区域", full: "整个屏幕", windows: "选择窗口", pen: "画笔", outline: "矩形", mosaic: "马赛克", blur: "模糊",
  ellipse: "椭圆", line: "直线", arrow: "箭头", highlight: "荧光笔", text: "文字", annotationText: "标注文字", step: "步骤编号",
  ink: "颜色", red: "红色", yellow: "黄色", green: "绿色", blue: "蓝色", orange: "橙色", black: "黑色", white: "白色",
  markSize: "大小", small: "小", medium: "中", large: "大", deleteMark: "删除标注",
  undo: "撤销", redo: "重做", copy: "复制", save: "保存", pin: "置顶", attach: "附加到草稿", cancel: "关闭",
  languageFailed: "无法保存截图翻译语言，请重试。", languageUnavailable: "无法读取截图翻译语言。", taskActions: "分析截图", ask: "在新任务中提问", translationLanguage: "翻译语言", translate: "翻译", explain: "解释", extract: "提取文字",
  unavailable: "无法完成截图操作。", noWindows: "没有可截取的窗口。", select: "选择窗口", closed: "操作未完成。",
  scroll: "滚动截图", video: "录制视频", audio: "音频", microphone: "麦克风", systemAudio: "电脑声音",
  videoFormat: "视频格式", replay: "重新播放", minimize: "最小化", saved: "已保存", copied: "已复制",
  fitWidth: "适应宽度", fit: "适应窗口", actual: "原始大小",
  automatic: "自动滚动", manual: "停止滚动", manualHint: "请手动滚动", autoFailed: "无法自动滚动，请手动滚动或检查辅助功能权限。",
  playbackFailed: "无法预览录制内容，仍可保存文件。", videoFailed: "无法录制 MP4，请检查权限或尝试 WebM。",
  systemAudioFailed: "无法录制电脑声音。请检查权限，或关闭电脑声音。", microphoneFailed: "无法使用麦克风。请检查权限和输入设备，或关闭麦克风。",
  audioInterrupted: "录音已中断。点击完成保留片段。", systemRetry: "请检查电脑录音权限。", microphoneRetry: "请检查麦克风和输入权限。",
  interrupted: "录制中断，请检查屏幕或音频权限后继续或完成录制。", countdown: "即将录制",
  pause: "暂停", resume: "继续", finish: "完成", scrolling: "滚动选区内的窗口", joining: "请减小滚动距离以对齐画面",
  recording: "录制中", recordingFailed: "无法录制选中的屏幕或音频。"
};
const english = {
  noRoom: "No space for annotations outside the capture. Try a smaller region or another display.",
  automatic: "Auto-scroll", manual: "Stop scrolling", manualHint: "Scroll manually",
  autoFailed: "Auto-scroll unavailable. Scroll manually or check Accessibility access.",
  languageFailed: "Could not save the translation language. Try again.", languageUnavailable: "Screenshot translation language unavailable.",
  unavailable: "Screen capture could not complete.", noWindows: "No capturable windows are available.",
  select: "Choose a window", closed: "The action did not complete.",
  saved: "Saved", copied: "Copied", playbackFailed: "Preview unavailable. You can still save the recording.",
  videoFailed: "Could not record MP4. Check permissions or try WebM.",
  systemAudioFailed: "Computer audio unavailable. Check access or turn off computer audio.",
  microphoneFailed: "Microphone unavailable. Check access and the input device, or turn off the microphone.",
  audioInterrupted: "Audio lost. Finish this clip.", systemRetry: "Check computer audio access.", microphoneRetry: "Check microphone access.",
  interrupted: "Capture interrupted. Check screen or audio access, then resume or finish.", countdown: "Starting in",
  pause: "Pause", resume: "Resume", scrolling: "Scroll within the selected area", joining: "Scroll a shorter distance to align the frames",
  recording: "Recording", recordingFailed: "The selected screen or audio could not be recorded."
};
let copy = english;

function notice(message) {
  clearTimeout(noticeTimer);
  status.textContent = message;
  status.hidden = message === "";
}

async function showImage(payload) {
  const url = URL.createObjectURL(new Blob([payload.png], { type: "image/png" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (image.naturalWidth !== payload.width || image.naturalHeight !== payload.height) throw new Error();
    picture = image;
    canvas.width = payload.width;
    canvas.height = payload.height;
    paint();
  } finally {
    URL.revokeObjectURL(url);
  }
}

function paint() {
  if (!picture) return;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.drawImage(picture, 0, 0);
  if (mode === "screen") {
    context.fillStyle = "rgb(13 13 13 / 44%)";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const bounds = dragged && start && current ? rectangle(start, current) : hover.current;
    if (bounds) {
      const x = bounds.left * canvas.width, y = bounds.top * canvas.height;
      const width = bounds.right * canvas.width - x, height = bounds.bottom * canvas.height - y;
      if (width > 0 && height > 0) {
        context.drawImage(picture, x, y, width, height, x, y, width, height);
        context.strokeStyle = "#ff9800";
        context.lineWidth = Math.max(2, canvas.width / 900);
        context.strokeRect(x, y, width, height);
      }
    }
  }
  if (mode === "edit") ink.draw(paintMark);
}

function paintOnFrame() {
  if (pageHidden || pendingPaint) return;
  pendingPaint = requestAnimationFrame(() => {
    pendingPaint = 0;
    paint();
  });
}

function paintMark(mark) {
  const sample = mark.points[0];
  if (mark.tool === "mosaic" || mark.tool === "blur") {
    paintRedaction(rectangle(sample, mark.points.at(-1)), mark.tool, markSize(mark));
    return;
  }
  paintShape(mark, context);
}

function paintShape(mark, context) {
  const canvas = context.canvas;
  const sample = mark.points[0];
  const x = (point) => point.x * canvas.width;
  const y = (point) => point.y * canvas.height;
  const width = markSize(mark);
  const end = mark.points.at(-1);
  context.save();
  context.lineWidth = width;
  if (mark.tool === "highlight") context.globalAlpha = 0.35;
  context.strokeStyle = context.fillStyle = mark.color;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.beginPath();
  if (mark.tool === "outline") {
    context.strokeRect(x(sample), y(sample), x(end) - x(sample), y(end) - y(sample));
  } else if (mark.tool === "ellipse") {
    context.ellipse((x(sample) + x(end)) / 2, (y(sample) + y(end)) / 2,
      Math.abs(x(end) - x(sample)) / 2, Math.abs(y(end) - y(sample)) / 2, 0, 0, 2 * Math.PI);
    context.stroke();
  } else if (mark.tool === "line" || mark.tool === "arrow") {
    context.moveTo(x(sample), y(sample));
    context.lineTo(x(end), y(end));
    if (mark.tool === "arrow") {
      const angle = Math.atan2(y(end) - y(sample), x(end) - x(sample));
      const size = Math.min(width * 5, Math.hypot(x(end) - x(sample), y(end) - y(sample)) * 0.6);
      for (const side of [-1, 1]) {
        context.moveTo(x(end), y(end));
        context.lineTo(x(end) - size * Math.cos(angle + side * Math.PI / 6), y(end) - size * Math.sin(angle + side * Math.PI / 6));
      }
    }
    context.stroke();
  } else if (mark.tool === "text" || mark.tool === "step") {
    context.textBaseline = "middle";
    if (mark.tool === "step") {
      context.arc(x(sample), y(sample), width, 0, 2 * Math.PI);
      context.fill();
      context.fillStyle = ["#ffffff", "#ff9800", "#f4b84f"].includes(mark.color) ? "#0d0d0d" : "#ffffff";
      context.textAlign = "center";
      context.font = "700 " + width + "px system-ui";
      context.fillText(mark.label, x(sample), y(sample), width * 1.65);
    } else {
      context.font = "700 " + width + "px system-ui";
      mark.label.split("\n").forEach((line, i) => context.fillText(line, x(sample), y(sample) + (i + 0.5) * 1.25 * width));
    }
  } else if (mark.points.length === 1) {
    context.arc(x(sample), y(sample), context.lineWidth / 2, 0, 2 * Math.PI);
    context.fill();
  } else {
    context.moveTo(x(sample), y(sample));
    for (const point of mark.points.slice(1)) context.lineTo(x(point), y(point));
    context.stroke();
  }
  context.restore();
}

function paintRedaction(bounds, effect, size) {
  const left = Math.max(0, Math.floor(bounds.left * canvas.width));
  const top = Math.max(0, Math.floor(bounds.top * canvas.height));
  const width = Math.min(canvas.width, Math.ceil(bounds.right * canvas.width)) - left;
  const height = Math.min(canvas.height, Math.ceil(bounds.bottom * canvas.height)) - top;
  if (width < 2 || height < 2) return;
  // Sample only inside the selected rectangle. Blow the low-resolution image
  // back up with discrete blocks for mosaic or interpolation for blur.
  const step = effect === "mosaic" ? size : size * 2;
  effectSample.width = Math.max(1, Math.round(width / step));
  effectSample.height = Math.max(1, Math.round(height / step));
  effectContext.imageSmoothingQuality = "high";
  effectContext.drawImage(canvas, left, top, width, height, 0, 0, effectSample.width, effectSample.height);
  context.save();
  context.imageSmoothingEnabled = effect === "blur";
  context.clearRect(left, top, width, height);
  context.drawImage(effectSample, left, top, width, height);
  context.restore();
}

function position(event) {
  const bounds = canvas.getBoundingClientRect();
  const clamp = (coordinate) => Math.max(0, Math.min(1, coordinate));
  return { x: clamp((event.clientX - bounds.left) / bounds.width), y: clamp((event.clientY - bounds.top) / bounds.height) };
}

function rectangle(a, b) {
  return { left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) };
}

function changeMode(next) {
  sampler.clear();
  hover.clear();
  mode = next;
  view.dataset.mode = mode;
  element("controls").hidden = mode === "pin";
  element("select-actions").hidden = mode !== "screen";
  element("edit-actions").hidden = mode !== "edit";
  element("reselect").hidden = !frozen || scrollingResult || !bridge.clear;
  region.show(mode === "edit" && canRecord);
  element("live-actions").hidden = mode !== "live";
  element("recording-actions").hidden = mode !== "recording";
  canvas.hidden = mode === "recording";
  for (const id of ["scroll", "gif", "video", "video-format-field", "audio"]) element(id).hidden = !canRecord;
  paint();
}

async function choose(load, bounds) {
  if (busy || mode !== "screen") return;
  busy = true;
  notice("");
  try {
    const image = await load();
    await showImage(image);
    region.set(bounds);
    canRecord = !!bounds;
    changeMode("edit");
    element("copy").focus();
  } catch {
    paint();
    notice(copy.unavailable);
  } finally { busy = false; }
}

function moved(point) {
  return Math.hypot((point.x - start.x) * canvas.clientWidth, (point.y - start.y) * canvas.clientHeight) > 3;
}

function chooseHover() {
  const bounds = hover.current;
  if (bounds) void choose(() => bridge.select(bounds), bounds);
}

canvas.addEventListener("wheel", event => {
  if (mode !== "screen" || busy || heldPointer !== undefined || !picture) return;
  event.preventDefault();
  hover.move(position(event));
  hover.wheel(event);
  paintOnFrame();
}, { passive: false });
canvas.addEventListener("pointerleave", () => {
  if (mode !== "screen" || heldPointer !== undefined) return;
  hover.clear();
  paintOnFrame();
});
canvas.addEventListener("pointerdown", (event) => {
  if (region.adjusting || busy || heldPointer !== undefined || event.button !== 0 || !picture) return;
  if (mode === "screen") {
    start = current = position(event);
    dragged = false;
    hover.move(start, false);
    hover.hold();
  }
  else if (mode !== "edit" || !ink.begin(event)) return;
  heldPointer = event.pointerId;
  canvas.setPointerCapture(heldPointer);
  paint();
});
canvas.addEventListener("pointermove", (event) => {
  if (mode === "screen" && !busy && heldPointer === undefined && picture) {
    if (hover.move(position(event))) paintOnFrame();
    return;
  }
  if (heldPointer !== event.pointerId) return;
  if (mode === "screen") {
    current = position(event);
    dragged ||= moved(current);
  }
  else if (mode === "edit") ink.move(event);
  paintOnFrame();
});
canvas.addEventListener("pointerup", (event) => {
  if (heldPointer !== event.pointerId) return;
  heldPointer = undefined;
  if (mode === "edit") ink.end(event);
  if (!start) return;
  const end = position(event), bounds = rectangle(start, end);
  const click = !dragged && !moved(end);
  start = current = undefined;
  if (click) chooseHover();
  else if ((bounds.right - bounds.left) * canvas.clientWidth >= 3 && (bounds.bottom - bounds.top) * canvas.clientHeight >= 3) {
    void choose(() => bridge.select(bounds), bounds);
  } else { hover.move(end); paint(); }
});
canvas.addEventListener("lostpointercapture", event => {
  if (heldPointer !== event.pointerId) return;
  heldPointer = start = current = undefined;
  ink.end();
  paint();
});

element("last-region").addEventListener("click", () => {
  if (lastRegion) void choose(() => bridge.select(lastRegion), lastRegion);
});
element("full").addEventListener("click", () => {
  const full = { left: 0, top: 0, right: 1, bottom: 1 };
  void choose(() => bridge.select(full), full);
});
element("reselect").addEventListener("click", () => { if (!busy && !scrollingResult) void region.clear(); });
stage.addEventListener("contextmenu", event => {
  event.preventDefault();
  if (busy || heldPointer !== undefined || region.adjusting || mode === "pin") return;
  if (ink.finishText(true)) return;
  if (element("capture-task-actions").open) element("capture-task-actions").open = false;
  else if (mode === "edit" && frozen && !scrollingResult) void region.clear();
  else if (mode === "screen" || mode === "edit") void bridge.cancel().catch(() => undefined);
});
stage.addEventListener("dblclick", event => {
  if (mode !== "edit" || region.adjusting || event.target !== canvas || ink.doubleClick(event)) return;
  const target = canvas.getBoundingClientRect();
  if (event.clientX >= target.left && event.clientX <= target.right
    && event.clientY >= target.top && event.clientY <= target.bottom) element("copy").click();
});
element("windows").addEventListener("click", async () => {
  if (busy) return;
  busy = true;
  try {
    const choices = await bridge.listWindows();
    const menu = element("window-choices");
    menu.replaceChildren(new Option(copy.select, ""), ...choices.map(({ label, id }) => new Option(label, id)));
    menu.hidden = choices.length === 0;
    notice(menu.hidden ? copy.noWindows : "");
    if (!menu.hidden) menu.focus();
  } catch { notice(copy.unavailable); }
  finally { busy = false; }
});
element("window-choices").addEventListener("change", (event) => {
  if (event.target.value) void choose(() => bridge.selectWindow(event.target.value));
});
const toolbarObserver = new ResizeObserver(() => view.style.setProperty("--editor-toolbar-height", `${controls.offsetHeight}px`));
toolbarObserver.observe(controls);
element("cancel").addEventListener("click", () => { void bridge.cancel().catch(() => undefined); });
const handleEditorKey = (event) => {
  if (ink.key(event)) return;
  if (event.key === "Escape" && !event.isComposing) {
    event.preventDefault();
    if (event.repeat) return;
    const menu = element("capture-task-actions");
    if (menu.open) {
      menu.open = false;
      menu.querySelector("summary").focus();
    } else void bridge.cancel().catch(() => undefined);
    return;
  }
  if (event.isComposing || event.target?.matches?.("input, textarea, select")) return;
  if (region.nudge(event) || region.adjusting || event.altKey) return;
  const key = event.key.toLowerCase();
  const mod = event.metaKey || event.ctrlKey;
  if (!mod && key === "c" && (mode === "screen" || mode === "edit")) {
    if (!event.repeat) sampler.copy(event.shiftKey);
    return;
  }
  if (mode === "screen" && !mod && heldPointer === undefined) {
    if (key === "r" && lastRegion) { event.preventDefault(); element("last-region").click(); }
    else if (key === "enter" && hover.current && !event.target?.closest?.("button, summary")) { event.preventDefault(); chooseHover(); }
    else if (key === " " && !event.target?.closest?.("button, summary")) { event.preventDefault(); element("full").click(); }
    return;
  }
  if (mode !== "edit") return;
  if (key === "enter" && !event.target?.closest?.("button, summary") || mod && ["c", "s", "t"].includes(key)) {
    event.preventDefault();
    if (!event.repeat) element(key === "s" ? "save" : key === "t" ? "pin" : "copy").click();
    return;
  }
};
window.addEventListener("keydown", handleEditorKey);

const languagePicker = element("translation-language");
const translate = element("translate");
let translation, savingLanguage = false;
function showTranslation(menu) {
  if (pageHidden || !menu || !Number.isSafeInteger(menu.revision) || menu.revision <= (translation?.revision ?? -1)) return;
  translation = menu;
  languagePicker.replaceChildren(...menu.choices.map(({ id, label }) => new Option(label, id)));
  languagePicker.value = menu.preference;
  languagePicker.disabled = translate.disabled = savingLanguage;
}
languagePicker.disabled = translate.disabled = true;
languagePicker.addEventListener("change", async () => {
  if (busy || savingLanguage || !translation) {
    languagePicker.value = translation?.preference ?? "";
    return;
  }
  const value = languagePicker.value;
  savingLanguage = languagePicker.disabled = translate.disabled = true;
  notice("");
  try {
    const saved = await bridge.setTranslation(value);
    if (saved?.preference !== value) throw new Error("Unconfirmed language");
    showTranslation(saved);
  } catch {
    if (!pageHidden) notice(copy.languageFailed);
  } finally {
    languagePicker.value = translation.preference;
    savingLanguage = languagePicker.disabled = translate.disabled = false;
  }
});

for (const action of ["copy", "save", "pin", "attach", "ask", "translate", "explain", "extract"]) {
  element(action).addEventListener("click", async () => {
    if (busy || mode !== "edit" || region.adjusting || heldPointer !== undefined) return;
    ink.finishText();
    busy = true;
    notice("");
    try {
      paint();
      const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      const language = action === "translate" ? translation?.language : undefined;
      if (!png || !(await bridge.action(action, new Uint8Array(await png.arrayBuffer()), language))) notice(copy.closed);
    } catch { notice(copy.unavailable); }
    finally { busy = false; }
  });
}

function recordingFailure(error, fallback, compact = false) {
  if (!(error instanceof RecordingAudioError)) return fallback;
  if (compact) return error.source === "microphone" ? copy.microphoneRetry : copy.systemRetry;
  return error.source === "microphone" ? copy.microphoneFailed : copy.systemAudioFailed;
}

async function startRecording(format) {
  if (busy || mode !== "edit" || !canRecord || region.adjusting || heldPointer !== undefined) return;
  ink.finishText();
  ink.deselect();
  busy = true;
  notice("");
  const recording = { format, abort: new AbortController(), runtime: undefined, paused: false, finishing: false };
  activeRecording = recording;
  const video = format === "video" || format === "mp4";
  const microphone = video && element("microphone").checked;
  const systemAudio = video && element("system-audio").checked;
  try {
    const capture = await bridge.startLive(format, microphone, systemAudio);
    if (capture.error === "systemAudioFailed") {
      activeRecording = undefined;
      notice(copy.systemAudioFailed);
      return;
    }
    if (format === "scroll" && capture.scrollPreview) {
      recording.preview = mountScrollPreview(element("scroll-preview"));
      element("copy-scroll").textContent = element("copy").textContent;
    }
    element("copy-scroll").hidden = element("save-scroll").hidden = !recording.preview;
    const local = document.documentElement.lang === "zh-CN";
    element("finish").textContent = recording.preview ? (local ? "编辑" : "Edit") : (local ? "完成" : "Finish");
    recording.dimensions = capture.width + " × " + capture.height;
    const auto = element("auto-scroll");
    auto.hidden = !(format === "scroll" && capture.autoScroll && bridge.autoScroll);
    auto.disabled = false;
    auto.textContent = copy.automatic;
    auto.setAttribute("aria-pressed", "false");
    auto.removeAttribute("title");
    if (!auto.hidden) recording.scroll = new CaptureAutoScroll(command => bridge.autoScroll(command), state => {
      if (activeRecording !== recording) return;
      const active = state === "starting" || state === "automatic";
      auto.textContent = active ? copy.manual : copy.automatic;
      auto.setAttribute("aria-pressed", String(active));
      if (state === "unavailable") {
        auto.title = copy.autoFailed;
        recording.unavailable = true;
        element("live-status").textContent = copy.manualHint;
      } else {
        auto.removeAttribute("title");
        recording.unavailable = false;
      }
    });
    recording.abort.signal.throwIfAborted();
    if (format !== "scroll" && !capture.shortcutStops && bridge.moveLive) {
      recording.markup = mountRecordingControls(capture, bridge.moveLive, paintShape, () => {
        notice(copy.noRoom);
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => notice(""), 3200);
      });
    }
    recording.runtime = await beginRegionRecording(format, capture, {
      microphone, systemAudio, signal: recording.abort.signal, preview: recording.preview, markup: recording.markup,
      readSystemAudio: capture.systemAudioToken ? token => bridge.readSystemAudio(token) : undefined,
      pauseLive: paused => bridge.pauseLive(paused),
      countdown: count => { element("live-status").textContent = copy.countdown + " " + count; },
      interrupted: source => {
        if (recording !== activeRecording || recording.paused || recording.finishing) return;
        if (recording.runtime && source) recording.audioInterrupted = true;
        if (format === "scroll") void finishRecording();
        else void toggleRecordingPause(true);
      },
      showControls: () => {
        element("pause").disabled = element("finish").disabled = true;
        element("live-status").textContent = format === "scroll" ? copy.scrolling : copy.recording;
        element("pause").textContent = copy.pause;
        changeMode("live");
        return bridge.showLive();
      },
      progress: ({ seconds, height }) => {
        element("live-status").textContent = format === "scroll" ? `${recording.unavailable ? copy.manualHint : copy.scrolling} · ${height} px` : `${copy.recording} · ${seconds}s`;
      },
      sample: offset => recording.scroll?.sample(offset),
      unmatched: () => { element("live-status").textContent = copy.joining; },
      finish: () => { setTimeout(() => { if (activeRecording === recording) void finishRecording(); }, 0); }
    });
    element("pause").disabled = element("finish").disabled = false;
  } catch (error) {
    await bridge.endLive(false).catch(() => undefined);
    recording.preview?.dispose();
    recording.markup?.dispose();
    activeRecording = undefined;
    changeMode("edit");
    if (!recording.abort.signal.aborted) notice(recordingFailure(error, format === "mp4" ? copy.videoFailed : copy.recordingFailed));
  } finally { busy = false; }
}

async function finishRecording(action) {
  const recording = activeRecording;
  if (pageHidden || !recording || recording.finishing) return;
  if (recording.runtime === undefined) {
    recording.abort.abort();
    await bridge.endLive(false).catch(() => undefined);
    return;
  }
  if (recording.changing) { recording.finishAfterChange = true; return; }
  recording.finishing = true;
  recording.scroll?.stop();
  recording.preview?.dispose();
  recording.markup?.dispose();
  busy = true;
  try {
    const result = await recording.runtime.finish();
    if (pageHidden) return;
    if (recording.format === "scroll") {
      const png = new Uint8Array(await result.arrayBuffer());
      if (pageHidden) return;
      const head = new DataView(png.buffer);
      const previous = picture;
      try {
        await showImage({ png, width: head.getUint32(16), height: head.getUint32(20) });
        await bridge.endLive(true, png);
      } catch (error) {
        picture = previous;
        canvas.width = previous.naturalWidth;
        canvas.height = previous.naturalHeight;
        throw error;
      }
      if (pageHidden) return;
      canRecord = false;
      frozen = false;
      region.dispose();
      ink.clear();
      hover = new WindowSelection();
      scrollingResult = true;
      view.toggleAttribute("data-long-image", true);
      element("minimize-editor").hidden = !bridge.minimizeEditor;
      changeMode("edit");
      releaseViewport = mountImageViewport(stage, canvas, ink.updatePlacement);
      element("copy").focus({ preventScroll: true });
      // Reuse the validated detached surface and its original draft. A
      // cancelled save or lost focus leaves that same image open for retry.
      if (action === "copy" || action === "save") {
        try {
          if (!(await bridge.action(action, png))) notice(copy.closed);
        } catch { notice(copy.unavailable); }
      }
    } else {
      const bytes = new Uint8Array(await result.arrayBuffer());
      if (pageHidden) return;
      await bridge.endLive(true, bytes);
      if (pageHidden) return;
      picture = undefined;
      region.dispose();
      ink.clear();
      canvas.width = canvas.height = effectSample.width = effectSample.height = 1;
      recordedBlob = result;
      if (playbackUrl) URL.revokeObjectURL(playbackUrl);
      playbackUrl = URL.createObjectURL(result);
      const gif = recording.format === "gif";
      element("replay-recording").hidden = !gif;
      element("minimize-recording").hidden = !bridge.minimizeRecording;
      const format = gif ? "GIF" : recording.format === "mp4" ? "MP4" : "WebM";
      element("clip-info").textContent = format + " · " + recording.dimensions + " · " + (result.size / 1024 / 1024).toFixed(2) + " MiB";
      const target = element(gif ? "animation" : "playback");
      target.onerror = () => notice(copy.playbackFailed);
      target.hidden = false;
      target.src = playbackUrl;
      changeMode("recording");
      element("save-recording").focus();
    }
  } catch {
    if (pageHidden) return;
    await bridge.endLive(false).catch(() => undefined);
    changeMode("edit");
    notice(recording.format === "mp4" ? copy.videoFailed : copy.recordingFailed);
  } finally {
    activeRecording = undefined;
    busy = false;
  }
}

if (!mp4RecordingType(false)) {
  element("video-format").value = "video";
  element("video-format").querySelector('[value="mp4"]').disabled = true;
}
for (const format of ["scroll", "gif", "video"]) {
  element(format).addEventListener("click", () => { void startRecording(format === "video" ? element("video-format").value : format); });
}
element("replay-recording").addEventListener("click", () => {
  if (busy || mode !== "recording" || recordedBlob?.type !== "image/gif") return;
  URL.revokeObjectURL(playbackUrl);
  playbackUrl = URL.createObjectURL(recordedBlob);
  element("animation").src = playbackUrl;
});
element("minimize-editor").addEventListener("click", () => {
  if (mode === "edit" && scrollingResult && !busy) void bridge.minimizeEditor?.().catch(() => notice(copy.unavailable));
});
element("minimize-recording").addEventListener("click", () => {
  if (mode === "recording" && !busy) void bridge.minimizeRecording?.().catch(() => notice(copy.unavailable));
});
element("finish").addEventListener("click", () => { void finishRecording(); });
element("auto-scroll").addEventListener("click", () => {
  const record = activeRecording;
  if (record?.runtime && !record.paused && !record.finishing) void record.scroll?.toggle();
});
async function toggleRecordingPause(interrupted = false) {
  const record = activeRecording;
  if (!record?.runtime || record.finishing || record.changing || record.audioInterrupted && record.paused) return;
  record.changing = true;
  element("pause").disabled = true;
  const pause = interrupted || !record.paused;
  if (pause) record.scroll?.stop();
  try {
    await record.runtime.pause(pause);
    record.paused = pause;
    if (interrupted) element("live-status").textContent = record.audioInterrupted ? copy.audioInterrupted : copy.interrupted;
  } catch (error) {
    record.paused = true;
    element("live-status").textContent = record.audioInterrupted ? copy.audioInterrupted : recordingFailure(error, copy.interrupted, true);
  } finally {
    record.changing = false;
    if (!pageHidden && record === activeRecording) {
      element("pause").disabled = !!record.audioInterrupted;
      element("auto-scroll").disabled = record.paused;
      element("pause").textContent = record.paused ? copy.resume : copy.pause;
      if (record.finishAfterChange) void finishRecording();
    }
  }
}
element("pause").addEventListener("click", () => { void toggleRecordingPause(); });
for (const action of ["copy", "save"]) {
  element(`${action}-scroll`).addEventListener("click", () => {
    if (!busy && activeRecording?.preview) void finishRecording(action);
  });
  element(`${action}-recording`).addEventListener("click", async () => {
    if (busy || recordedBlob === undefined || mode !== "recording") return;
    busy = true;
    try {
      notice("");
      if (!(await bridge.recordingAction(action))) notice(copy.closed);
      else notice(action === "copy" ? copy.copied : copy.saved);
    } catch { notice(copy.unavailable); }
    finally { busy = false; }
  });
}
let clearPin;
const clearTranslation = bridge?.onTranslationChanged?.(showTranslation);
const clearShortcut = bridge?.onShortcutStop(() => { void finishRecording(); });
window.addEventListener("pagehide", () => {
  pageHidden = true;
  hover.clear();
  clearShortcut?.();
  clearTranslation?.();
  clearPin?.();
  releaseViewport?.();
  region.dispose();
  ink.dispose();
  clearTimeout(noticeTimer);
  sampler.clear();
  toolbarObserver.disconnect();
  window.removeEventListener("keydown", handleEditorKey);
  if (pendingPaint) cancelAnimationFrame(pendingPaint);
  pendingPaint = 0;
  activeRecording?.abort.abort();
  activeRecording?.preview?.dispose();
  activeRecording?.markup?.dispose();
  activeRecording?.scroll?.stop();
  if (playbackUrl) URL.revokeObjectURL(playbackUrl);
  playbackUrl = recordedBlob = undefined;
}, { once: true });

try {
  const initial = await bridge.read();
  const local = initial.locale === "zh-CN";
  copy = local ? chinese : english;
  document.documentElement.lang = local ? "zh-CN" : "en";
  document.documentElement.toggleAttribute("data-dark", initial.dark);
  for (const item of document.querySelectorAll("[data-label]")) {
    if (local && chinese[item.dataset.label]) item.textContent = chinese[item.dataset.label];
  }
  if (local) {
    element("scroll-preview").setAttribute("aria-label", "滚动截图预览");
    element("live-markup").setAttribute("aria-label", "录制标注");
    element("live-frame").setAttribute("aria-label", "录制预览");
    element("live-move").setAttribute("aria-label", "移动录制操作栏");
    element("mark-editor").setAttribute("aria-label", "编辑标注");
    element("zoom-in").setAttribute("aria-label", "放大");
    element("zoom-out").setAttribute("aria-label", "缩小");
  }
  element("window-choices").setAttribute("aria-label", copy.select);
  lastRegion = initial.lastRegion;
  hover = new WindowSelection(initial.windows, initial.inspectElements ? bridge.elements : undefined, paintOnFrame);
  if (initial.windows?.length) {
    document.querySelector('[data-label="choose"]').textContent = local
      ? "单击选择窗口，滚轮调整范围，拖动框选" : "Click a window, scroll to change the area, or drag to select";
  }
  element("last-region").hidden = !lastRegion;
  if (initial.copyToDraft) element("copy").textContent = local ? "复制并附加" : "Copy and attach";
  element("attach").hidden = !initial.attachAvailable;
  element("capture-task-actions").hidden = !initial.attachAvailable;
  showTranslation(initial.translation);
  if (!translation && initial.attachAvailable) notice(copy.languageUnavailable);
  await showImage(initial);
  if (initial.mode === "screen") { region.freeze(picture); frozen = true; }
  changeMode(initial.mode);
  if (initial.mode === "pin") clearPin = mountCapturePin(bridge, initial, canvas, notice);
} catch {
  element("controls").hidden = false;
  notice(copy.unavailable);
}
