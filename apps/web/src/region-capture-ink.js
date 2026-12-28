import { hitMark, markBounds, markHistory, markSize, nextStep, offsetMark, snapEnd } from "./region-capture-annotations.js";

const element = id => document.getElementById(id);
const withStroke = tool => tool === "pen" || tool === "highlight";
const pointOnly = tool => tool === "text" || tool === "step";
const tools = { r: "outline", e: "ellipse", l: "line", a: "arrow", p: "pen", m: "highlight", t: "text", x: "mosaic", b: "blur", n: "step" };
const measureContext = document.createElement("canvas").getContext("2d");
const measure = (line, size) => {
  measureContext.font = "700 " + size + "px system-ui";
  return measureContext.measureText(line).width;
};

export function createCaptureInk({ canvas, position, paint, enabled }) {
  const history = markHistory();
  const field = element("annotation-text");
  const editor = element("mark-editor");
  const outline = element("mark-bounds");
  const color = element("ink");
  const size = element("mark-size");
  const styles = new Map(Object.values(tools).map(id => [id, {
    color: id === "highlight" ? "#f4b84f" : "#b33a32", size: 1
  }]));
  let tool, selected, editing, original, draft, origin;
  const scale = () => canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
  const targetAt = event => {
    const point = position(event), ratio = scale();
    return history.marks.findLast(mark => hitMark(mark, point, canvas, ratio, measure));
  };

  function updatePlacement() {
    outline.hidden = !selected;
    editor.hidden = !editing;
    if (!selected && !editing) return;
    const rect = canvas.getBoundingClientRect();
    const sx = rect.width / canvas.width, sy = rect.height / canvas.height;
    const mark = editing ? { ...editing, label: editor.value } : draft ?? selected;
    const { left, top, right, bottom } = markBounds(mark, canvas, measure);
    if (editing) {
      const px = markSize(editing) * sy;
      const width = Math.min(innerWidth - 16, Math.max(148, (right - left) * sx + 24));
      const height = Math.min(innerHeight * 0.45, Math.max(48, (bottom - top) * sy + 8));
      Object.assign(editor.style, {
        left: Math.max(8, Math.min(innerWidth - width - 8, rect.left + left * sx)) + "px",
        top: Math.max(8, Math.min(innerHeight - height - 8, rect.top + top * sy)) + "px",
        font: "700 " + px + "px/1.25 system-ui", width: width + "px", height: height + "px",
        color: editing.color, background: ["#ffffff", "#ff9800", "#f4b84f"].includes(editing.color) ? "#0d0d0d" : "#ffffff"
      });
    } else {
      Object.assign(outline.style, {
        left: rect.left + left * sx - 4 + "px", top: rect.top + top * sy - 4 + "px",
        width: (right - left) * sx + 8 + "px", height: (bottom - top) * sy + 8 + "px"
      });
    }
  }

  function refresh() {
    const id = editing?.tool ?? selected?.tool ?? tool;
    const style = editing ?? selected ?? styles.get(tool);
    for (const id of styles.keys()) element(id).setAttribute("aria-pressed", String(id === tool));
    element("annotation-text-field").hidden = tool !== "text" || !!editing;
    element("ink-field").hidden = !id || id === "mosaic" || id === "blur";
    element("mark-size-field").hidden = !id;
    element("delete-mark").hidden = !selected;
    if (style) {
      size.value = String(style.size);
      color.value = style.color;
      color.style.borderLeftColor = style.color;
    }
    element("undo").disabled = !history.canUndo && !editing;
    element("redo").disabled = !history.canRedo;
    canvas.style.cursor = tool ? "crosshair" : "";
    updatePlacement();
    paint();
  }

  function replace(mark, next) {
    history.commit(mark ? history.marks.map(item => item === mark ? next : item) : [...history.marks, next]);
  }

  function finishText(cancel = false) {
    if (!editing) return false;
    const label = editor.value.trimEnd();
    if (!cancel) {
      if (!label && original) history.commit(history.marks.filter(item => item !== original));
      else if (label && (original?.label !== label || original.color !== editing.color || original.size !== editing.size)) {
        replace(original, { ...editing, label });
      }
    }
    editing = original = undefined;
    editor.value = "";
    refresh();
    return true;
  }

  function startText(mark, existing) {
    selected = undefined;
    original = existing;
    editing = mark;
    editor.value = mark.label;
    refresh();
    editor.focus();
    editor.select();
  }

  function styleChanged() {
    if (!enabled() || draft) { refresh(); return; }
    const id = editing?.tool ?? selected?.tool ?? tool;
    if (!id) return;
    const style = { color: color.value, size: Number(size.value) };
    styles.set(id, style);
    if (editing) editing = { ...editing, ...style };
    else if (selected) {
      const next = { ...selected, ...style };
      replace(selected, next);
      selected = next;
    }
    refresh();
    if (editing) editor.focus();
    else document.activeElement?.blur();
  }

  function remove() {
    if (!enabled() || !selected || draft) return;
    history.commit(history.marks.filter(item => item !== selected));
    selected = undefined;
    refresh();
  }

  function restore(redo) {
    if (!enabled() || draft) return;
    finishText();
    if (redo) history.redo();
    else history.undo();
    selected = undefined;
    refresh();
  }

  function begin(event) {
    if (finishText()) return false;
    const start = position(event);
    const hit = withStroke(tool) ? undefined : targetAt(event);
    if (tool === "text" && hit?.tool === "text") {
      startText(hit, hit);
      return false;
    }
    if (hit && tool !== "text") {
      origin = start;
      selected = draft = hit;
      return true;
    }
    selected = undefined;
    if (!tool || history.marks.length >= 100) { refresh(); return false; }
    const mark = { tool, points: [start], scale: scale(), ...styles.get(tool),
      label: tool === "text" ? field.value.trimEnd() : tool === "step" ? String(nextStep(history.marks)) : "" };
    if (tool === "text" && !mark.label) {
      startText(mark);
      return false;
    }
    draft = mark;
    return true;
  }

  function move(event) {
    if (!draft) return;
    const end = position(event);
    if (origin) {
      draft = end.x === origin.x && end.y === origin.y ? selected : offsetMark(selected, end.x - origin.x, end.y - origin.y);
    } else if (withStroke(draft.tool)) {
      if (draft.points.length < 1500) draft.points.push(end);
    } else if (!pointOnly(draft.tool)) {
      draft.points[1] = event.shiftKey ? snapEnd(draft.tool, draft.points[0], end, canvas) : end;
    }
  }

  function end(event) {
    if (!draft) return;
    if (event) {
      if (!withStroke(draft.tool)) move(event);
      if (origin) {
        if (draft !== selected) replace(selected, draft);
        selected = draft;
      } else {
        const first = draft.points[0], last = draft.points.at(-1);
        const length = Math.hypot((last.x - first.x) * canvas.width, (last.y - first.y) * canvas.height);
        if (withStroke(draft.tool) || pointOnly(draft.tool) || length >= 3 * draft.scale) replace(undefined, draft);
        if (draft.tool === "text") field.value = "";
      }
    }
    draft = origin = undefined;
    refresh();
  }

  color.addEventListener("change", styleChanged);
  size.addEventListener("change", styleChanged);
  editor.addEventListener("input", updatePlacement);
  element("delete-mark").addEventListener("click", remove);
  element("undo").addEventListener("click", () => restore(false));
  element("redo").addEventListener("click", () => restore(true));
  for (const [key, id] of Object.entries(tools)) {
    element(id).setAttribute("aria-keyshortcuts", key.toUpperCase());
    element(id).addEventListener("click", () => {
      if (!enabled() || draft) return;
      finishText();
      tool = tool === id ? undefined : id;
      selected = undefined;
      field.value = "";
      refresh();
      if (tool === "text") field.focus();
    });
  }
  const observer = new ResizeObserver(updatePlacement);
  observer.observe(canvas);
  window.addEventListener("resize", updatePlacement);

  return {
    begin, move, end, finishText, updatePlacement,
    get editing() { return !!editing; },
    dispose() { observer.disconnect(); window.removeEventListener("resize", updatePlacement); },
    movable(event) { return !editing && !tool && !(event.target === canvas && targetAt(event)); },
    deselect() { if (selected) { selected = undefined; refresh(); } },
    clear() {
      tool = draft = origin = selected = editing = original = undefined;
      field.value = editor.value = "";
      history.clear();
      refresh();
    },
    remap(transform) {
      selected = undefined;
      history.remap(transform);
      refresh();
    },
    draw(paintMark) {
      for (const mark of history.marks) {
        if (mark !== original) paintMark(origin && mark === selected ? draft : mark);
      }
      if (draft && !origin) paintMark(draft);
      updatePlacement();
    },
    doubleClick(event) {
      if (editing || !enabled() || draft) return true;
      const hit = targetAt(event);
      if (hit?.tool === "text") { startText(hit, hit); return true; }
      return !!tool;
    },
    key(event) {
      if (!enabled() || draft || event.isComposing) return false;
      const mod = event.ctrlKey || event.metaKey, key = event.key.toLowerCase();
      if (editing) {
        if (key === "escape" || key === "enter" && mod) {
          event.preventDefault();
          if (!event.repeat) finishText();
        }
        return true;
      }
      if (event.target?.matches?.("input, textarea, select")) return false;
      if (mod && (key === "z" || key === "y")) {
        event.preventDefault();
        restore(key === "y" || event.shiftKey);
        return true;
      }
      if (selected && (key === "delete" || key === "backspace")) {
        event.preventDefault();
        remove();
        return true;
      }
      if (selected && ["arrowup", "arrowdown", "arrowleft", "arrowright"].includes(key)) {
        event.preventDefault();
        const step = event.shiftKey ? 10 * scale() : 1;
        const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0;
        const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0;
        const next = offsetMark(selected, dx / canvas.width, dy / canvas.height);
        replace(selected, next);
        selected = next;
        refresh();
        return true;
      }
      if (!mod && !event.altKey && !event.repeat && Object.hasOwn(tools, key)) {
        event.preventDefault();
        element(tools[key]).click();
        return true;
      }
      return false;
    }
  };
}
