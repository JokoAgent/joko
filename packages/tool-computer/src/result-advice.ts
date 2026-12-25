type Payload = Record<string, unknown>;

function record(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function compactWindowTree(state: Payload): Payload {
  if (typeof state["tree_markdown"] !== "string" || !state["tree_markdown"].trim() || !("elements" in state)) return state;
  const { elements, ...compact } = state;
  if (!Array.isArray(elements)) return compact;
  const links = elements.flatMap(element =>
    record(element) && Number.isInteger(element["element_index"]) && typeof element["url"] === "string" && element["url"].length > 0
      ? [{ element_index: element["element_index"], url: element["url"] }] : []);
  return links.length === 0 ? compact : { ...compact, links };
}

export function isSelectionOnlyClick(name: string, value?: Readonly<Payload>): boolean {
  const summary = value?.["summary"];
  return name === "click" && typeof summary === "string" && summary.includes("Selected nearest ")
    && /confirmed AXSelected=true\.?$/u.test(summary.trimEnd());
}

function appendHint(value: Payload, text: string): void {
  const hint = typeof value["hint"] === "string" ? value["hint"].trim() : "";
  value["hint"] = hint ? hint + " " + text : text;
}

export function adviseAttachedRead(value: Payload, kind: "observation" | "postcheck" | "screenshot"): Payload {
  const next = value["next_call"];
  const asksForWindow = record(next) && next["tool"] === "get_window_state";
  if (!asksForWindow && kind !== "screenshot") return value;
  const copy = { ...value };
  if (asksForWindow) delete copy["next_call"];
  appendHint(copy, kind === "screenshot"
    ? "Use the attached screenshot for the next visual decision. If it is unclear or stale, read the window again. Never reuse old coordinates."
    : "The " + kind + " already contains that read. Use its snapshot_id for the next eligible action.");
  return copy;
}

const POINTER = new Set(["click", "double_click", "right_click", "drag"]);
const FOREGROUND_RETRY = 'retry with delivery_mode:"foreground" if nothing changed';
const BATCH_PROMPT = "Send known next actions in one run_steps call";

export function adviseAction(
  name: string,
  value: Payload,
  args: Readonly<Payload>,
  inBatch: boolean
): Payload {
  let updated = value;
  const hint = value["hint"];
  if (typeof hint === "string" && hint.includes(BATCH_PROMPT)) {
    updated = { ...value };
    const prefix = hint.slice(0, hint.indexOf(BATCH_PROMPT)).trimEnd();
    if (prefix) updated["hint"] = prefix;
    else delete updated["hint"];
    if (!inBatch) {
      const pid = args["pid"];
      const window = args["window_id"];
      const example = Number.isInteger(pid) && Number.isInteger(window)
        ? " Use run_steps({pid:" + String(pid) + ",window_id:" + String(window)
          + ',steps:[{tool:"click",args:{element_token:"…"}},{tool:"press_key",args:{key:"return"}}],observe:{}}).'
        : "";
      appendHint(updated, "Group known actions on this window in run_steps with a final observe:{}. Steps run in order. An unverified delivery can continue the batch. The first refusal or error stops it." + example);
    }
  }
  if (!POINTER.has(name)) return updated;
  const pointer = { ...updated };
  let stripped = false;
  for (const key of ["summary", "hint"]) {
    const field = pointer[key];
    if (typeof field !== "string") continue;
    const parts = field.split(FOREGROUND_RETRY);
    if (parts.length === 1) continue;
    const cleaned = parts.map((part, index) =>
      index === parts.length - 1 ? part : part.trimEnd().replace(/ (?:and|or)$/u, "")).join("");
    pointer[key] = cleaned;
    stripped = true;
  }
  if (isSelectionOnlyClick(name, pointer)) {
    pointer["outcome"] = { status: "unknown", next_step: "verify_state" };
    appendHint(pointer, "Only the accessibility selection changed. Check whether the app acted. If needed, use window-local row coordinates or double_click in the background.");
  } else if (name === "drag" && pointer["effect"] !== "confirmed"
    && typeof pointer["summary"] === "string" && /\bsynthetic-pen injection\b/u.test(pointer["summary"])) {
    appendHint(pointer, 'The driver delivered this drag as touch. It may leave text unselected or miss mouse-only controls. Check the result, then try set_value or keyboard selection if needed. If neither works, observe again before using delivery_mode:"foreground". It moves the user’s pointer and is refused during user activity.');
  } else if (stripped) {
    appendHint(pointer, "Check the result first. Prefer background window coordinates, double_click, a menu, a shortcut or set_value. Foreground input moves the user’s pointer and is refused during user activity. Use it only when background options are exhausted.");
  } else return updated;
  return pointer;
}
