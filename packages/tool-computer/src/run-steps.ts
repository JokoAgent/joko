type Fields = Record<string, unknown>;

function record(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const RUN_STEPS_ALLOWED_TOOLS = [
  "click",
  "double_click",
  "right_click",
  "drag",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
  "invoke_menu",
  "bring_to_front",
  "set_window_frame"
] as const;

export type RunStepsAllowedToolName = (typeof RUN_STEPS_ALLOWED_TOOLS)[number];
const allowed: ReadonlySet<string> = new Set(RUN_STEPS_ALLOWED_TOOLS);
const locatable = new Set(["click", "double_click", "right_click", "type_text", "set_value", "press_key", "scroll"]);
export const batchClicks = new Set(["click", "double_click", "right_click"]);

// Normalize before the bridge checks output paths so every spelling of a
// step receives the same approval, scope and revalidation.
export function canonicalStep(raw: unknown): { tool: RunStepsAllowedToolName; args: Fields } | undefined {
  if (!record(raw)) return;
  const keys = Object.keys(raw);
  if (!Object.hasOwn(raw, "tool")) {
    const key = keys[0];
    if (keys.length !== 1 || !key || !allowed.has(key) || !record(raw[key])) return;
    return { tool: key as RunStepsAllowedToolName, args: { ...raw[key] } };
  }
  const { tool, ...flat } = raw;
  if (typeof tool !== "string" || !allowed.has(tool)) return;
  if (Object.hasOwn(flat, "args")) {
    if (keys.length !== 2 || !record(flat["args"])) return;
    return { tool: tool as RunStepsAllowedToolName, args: { ...flat["args"] } };
  }
  if (keys.some(key => allowed.has(key))) return;
  return { tool: tool as RunStepsAllowedToolName, args: flat };
}

export interface ElementLocator {
  readonly role?: string;
  readonly name?: string;
  readonly nth?: number;
}

export function splitLocator(tool: RunStepsAllowedToolName, raw: Fields):
  | { args: Fields; locator?: ElementLocator }
  | { message: string } {
  const { role, name, nth, ...args } = raw;
  if (role === undefined && name === undefined && nth === undefined) return { args };
  const label = (value: unknown) => typeof value === "string" && value.trim() !== "" && !value.includes("\0");
  if (!locatable.has(tool) || (role === undefined && name === undefined)
    || (role !== undefined && !label(role)) || (name !== undefined && !label(name))
    || (nth !== undefined && (typeof nth !== "number" || !Number.isSafeInteger(nth) || nth < 0))) {
    return { message: "Use role or name and an optional zero-based nth on an element action." };
  }
  if (["element_token", "element_index", "snapshot_id", "x", "y", "from_zoom"].some(key => args[key] !== undefined)) {
    return { message: "A named element must use a fresh lookup without a token, snapshot, index or coordinates." };
  }
  return {
    args, locator: {
      ...(typeof role === "string" ? { role } : {}),
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof nth === "number" ? { nth } : {})
    }
  };
}

type Selection =
  | { ok: true; target: { pid: number; window_id: number } }
  | { ok: false; message: string; candidates: Fields[] };

export function selectBatchWindow(windows: readonly unknown[], app: string, title?: string): Selection {
  const key = app.trim().toLowerCase();
  const needle = title?.trim().toLowerCase();
  const candidates = windows.filter(record).flatMap(win => {
    const { app_name, process_name, process, title, pid, window_id } = win;
    const names = [app_name, process_name, record(process) ? process["name"] : undefined]
      .filter((name): name is string => typeof name === "string");
    if (!names.some(name => name.trim().toLowerCase() === key)) return [];
    if (needle !== undefined && (typeof title !== "string" || !title.toLowerCase().includes(needle))) return [];
    return [{
      app_name: names[0],
      ...(typeof title === "string" ? { title } : {}),
      ...(typeof pid === "number" ? { pid } : {}),
      ...(typeof window_id === "number" ? { window_id } : {})
    }];
  });
  const selected = candidates[0];
  if (!selected || candidates.length !== 1) {
    return { ok: false, candidates, message: selected
      ? "Multiple windows matched. Specify a narrower title or an exact pid and window_id."
      : "No running window matched this app and title. Check list_windows." };
  }
  const { pid, window_id } = selected;
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0 ||
    window_id === undefined || !Number.isSafeInteger(window_id) || window_id < 0) {
    return { ok: false, candidates, message: "The matching window has no usable process and window identity." };
  }
  return { ok: true, target: { pid, window_id } };
}

export function selectBatchElement(elements: readonly unknown[], locator: ElementLocator):
  | { ok: true; target: Fields }
  | { ok: false; message: string; candidates: Fields[] }
  | undefined {
  const candidates = elements.filter(record).flatMap(element => {
    if (locator.role !== undefined && element["role"] !== locator.role) return [];
    if (locator.name !== undefined && ![element["label"], element["name"], element["title"]].includes(locator.name)) return [];
    const token = element["element_token"];
    const index = element["element_index"];
    const candidate: Fields = {};
    if (typeof token === "string" && token) candidate["element_token"] = token;
    if (typeof index === "number" && Number.isSafeInteger(index) && index >= 0) candidate["element_index"] = index;
    if (Object.keys(candidate).length === 0) return [];
    for (const key of ["role", "label", "name", "title"]) {
      if (typeof element[key] === "string") candidate[key] = element[key];
    }
    return [candidate];
  });
  if (candidates.length === 0) return;
  const selected = candidates[locator.nth ?? 0];
  if (locator.nth === undefined && candidates.length > 1) {
    return { ok: false, message: "Multiple elements matched. Use a zero-based nth to select one.", candidates };
  }
  if (!selected) return { ok: false, message: "nth is outside the matching elements.", candidates };
  const target = selected["element_token"] !== undefined
    ? { element_token: selected["element_token"] }
    : { element_index: selected["element_index"] };
  return { ok: true, target };
}
