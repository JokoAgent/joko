import type { ComputerToolDescriptor } from "./provider.js";
import { RUN_STEPS_ALLOWED_TOOLS, canonicalStep } from "./run-steps.js";
export { RUN_STEPS_ALLOWED_TOOLS, type RunStepsAllowedToolName } from "./run-steps.js";

export const COMPUTER_TOOL_NAMES = [
  "status",
  "check_permissions",
  "get_accessibility_tree",
  "launch_app",
  "list_apps",
  "list_windows",
  "get_window_state",
  "get_desktop_state",
  "verify_state",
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
  "set_window_frame",
  "run_steps",
  "zoom",
  "get_screen_size",
  "get_cursor_position",
  "move_cursor",
  "get_agent_cursor_state",
  "start_recording",
  "stop_recording",
  "replay_trajectory"
] as const;

export type ComputerPublicToolName = (typeof COMPUTER_TOOL_NAMES)[number];

export const CLICK_ACTIONS = [
  "press",
  "show_menu",
  "pick",
  "confirm",
  "cancel",
  "open",
  "show_alternate_ui",
  "show_default_ui"
] as const;

export type ComputerClickAction = (typeof CLICK_ACTIONS)[number];

export const BROWSER_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  " ": "space",
  spacebar: "space",
  arrowdown: "down",
  arrowup: "up",
  arrowleft: "left",
  arrowright: "right"
});

export function normalizeComputerKeyName(key: string): string {
  if (key === " ") return "space";
  const trimmed = key.trim();
  if (trimmed === "") return key;
  return BROWSER_KEY_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

type JsonSchema = Readonly<Record<string, unknown>>;

const stringValue = (description?: string): JsonSchema => ({
  type: "string",
  ...(description === undefined ? {} : { description })
});
const numberValue = (options: {
  integer?: boolean;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  description?: string;
} = {}): JsonSchema => ({
  type: options.integer === true ? "integer" : "number",
  ...(options.minimum === undefined ? {} : { minimum: options.minimum }),
  ...(options.maximum === undefined ? {} : { maximum: options.maximum }),
  ...(options.exclusiveMinimum === undefined ? {} : { exclusiveMinimum: options.exclusiveMinimum }),
  ...(options.description === undefined ? {} : { description: options.description })
});
const booleanValue = (description?: string): JsonSchema => ({
  type: "boolean",
  ...(description === undefined ? {} : { description })
});
const stringArray = (minimumItems?: number): JsonSchema => ({
  type: "array",
  items: { type: "string" },
  ...(minimumItems === undefined ? {} : { minItems: minimumItems })
});
const choice = (...values: readonly string[]): JsonSchema => ({ type: "string", enum: values });
const objectSchema = (
  properties: Readonly<Record<string, JsonSchema>>,
  required: readonly string[] = []
): JsonSchema => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties,
  additionalProperties: false,
  ...(required.length === 0 ? {} : { required })
});

export const DESKTOP_TARGET_SCHEMA: JsonSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["kind", "display_id"],
  description:
    'Explicit full-display pointer target for menu-bar or status items outside windows. Requires delivery_mode:"foreground" and a fresh get_desktop_state capture_id.',
  properties: {
    kind: { type: "string", enum: ["desktop"] },
    display_id: { type: "string", enum: ["primary"] }
  }
});

export function isDesktopComputerTarget(arguments_: Readonly<Record<string, unknown>>): boolean {
  const target = arguments_["target"];
  return isRecord(target) && target["kind"] === "desktop";
}

export function computerPointerTargetError(
  name: string,
  arguments_: Readonly<Record<string, unknown>>
): string | undefined {
  if (name !== "click" && name !== "drag") return undefined;
  if (!isDesktopComputerTarget(arguments_)) {
    const targetPid = arguments_["pid"];
    if (typeof targetPid !== "number" || !Number.isInteger(targetPid) || targetPid < 1) {
      return "Window input requires pid; use an explicit desktop target for menu-bar items.";
    }
    if (arguments_["capture_id"] !== undefined) {
      return 'capture_id is only valid when target.kind is "desktop"; use snapshot_id for window actions.';
    }
    if (
      name === "click"
      && arguments_["element_index"] === undefined
      && arguments_["element_token"] === undefined
      && (typeof arguments_["x"] !== "number" || typeof arguments_["y"] !== "number")
    ) {
      return "Window click requires element_token, element_index, or both x and y coordinates.";
    }
    return undefined;
  }
  const target = arguments_["target"] as Readonly<Record<string, unknown>>;
  if (target["display_id"] !== "primary") {
    return 'Desktop input requires display_id:"primary".';
  }
  const windowFields = [
    "pid",
    "window_id",
    "element_index",
    "element_token",
    "snapshot_id",
    "from_zoom",
    "action",
    "debug_image_out",
    "observe",
    "postcondition"
  ];
  if (windowFields.some((field) => arguments_[field] !== undefined)) {
    return "Desktop input cannot mix window/element targets or window observations. Call get_desktop_state afterwards.";
  }
  if (arguments_["delivery_mode"] !== "foreground") {
    return 'Desktop input requires explicit delivery_mode:"foreground" and a fresh capture_id from get_desktop_state.';
  }
  const coordinates = name === "drag" ? ["from_x", "from_y", "to_x", "to_y"] : ["x", "y"];
  if (coordinates.some((field) => typeof arguments_[field] !== "number" || !Number.isFinite(arguments_[field]))) {
    return "Desktop pointer coordinates must be finite pixel coordinates from the matching desktop screenshot.";
  }
  return undefined;
}

const pid = numberValue({ integer: true, minimum: 1 });
const windowId = numberValue({ integer: true, minimum: 0 });
const elementIndex = numberValue({ integer: true, minimum: 0 });
const session = stringValue();
const snapshotId = stringValue(
  "snapshot_id returned by the get_window_state call this element_index comes from. Recommended whenever element_index is used: if the window has been observed again since, the action is rejected with STALE_SNAPSHOT so you can re-observe instead of acting on the wrong element."
);
const elementToken = stringValue("Exact element_token from the latest window observation. Re-observe after verification or a failed observation.");
const desktopCaptureId = stringValue(
  'Desktop capture_id from get_desktop_state. Only valid when target.kind is "desktop"; do not pass snapshot_id as capture_id.'
);
const deliveryMode = choice("background", "foreground");
const windowReadScope = {
  query: stringValue(),
  max_elements: numberValue({
    integer: true,
    minimum: 1,
    maximum: 2_000,
    description: "Maximum number of accessibility tree elements to return."
  }),
  max_depth: numberValue({
    integer: true,
    minimum: 1,
    description: "Maximum depth of the accessibility tree to traverse."
  })
};
const windowCapture = {
  include_screenshot: booleanValue(),
  include_accessibility_tree: booleanValue("Set false for a screenshot only. This requires an image and retires earlier element references for this window.")
};
const observe = {
  ...objectSchema({ ...windowReadScope, ...windowCapture }),
  description:
    "Read the same window once after input. With include_accessibility_tree:false, use the attached image for the next visual decision. Otherwise this provides a fresh snapshot. Omitted query, max_elements and max_depth inherit the last successful explicit observation. Use include_screenshot:true for visual evidence. Mutually exclusive with postcondition. The observation does not confirm the action's effect."
};
const postcondition = {
  type: "array",
  minItems: 1,
  maxItems: 8,
  items: objectSchema({
    element: objectSchema({
      selector: objectSchema({
        role: { type: "string", minLength: 1 },
        label_contains: { type: "string", minLength: 1 }
      }),
      exists: { type: "boolean", const: true },
      enabled: booleanValue(),
      selected: booleanValue(),
      value_equals: stringValue()
    }, ["selector"]),
    window: objectSchema({
      exists: booleanValue(),
      bounds: objectSchema({
        x: numberValue(),
        y: numberValue(),
        width: numberValue(),
        height: numberValue(),
        tolerance_px: numberValue({ minimum: 0, maximum: 100 })
      }, ["x", "y", "width", "height"])
    })
  })
};

export const COMPUTER_POSTCHECK_ACTIONS: ReadonlySet<ComputerPublicToolName> = new Set([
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
]);

function tool(
  name: ComputerPublicToolName,
  description: string,
  inputSchema: JsonSchema,
  readOnly = false
): ComputerToolDescriptor {
  const properties = inputSchema["properties"] as Record<string, JsonSchema>;
  const scopedSchema = ["status", "check_permissions", "replay_trajectory"].includes(name) ? inputSchema : {
    ...inputSchema,
    properties: {
      ...properties,
      session_goal: {
        type: "string",
        minLength: 1,
        maxLength: 80,
        description:
          "On the first call, name the overall objective in short English. The host claims this name once; omit it on later calls. Never include credentials or internal IDs."
      },
      ...(COMPUTER_POSTCHECK_ACTIONS.has(name) ? { postcondition, observe } : {})
    }
  };
  return Object.freeze({
    name,
    description,
    inputSchema: scopedSchema,
    annotations: Object.freeze({
      readOnlyHint: readOnly,
      destructiveHint: !readOnly,
      idempotentHint: readOnly
    })
  });
}

export const COMPUTER_PUBLIC_TOOLS: readonly ComputerToolDescriptor[] = Object.freeze([
  tool("status", "Check whether the local computer-use driver is installed and callable.", objectSchema({}), true),
  tool(
    "check_permissions",
    "Check OS-level permissions required by cua-driver without opening system permission prompts.",
    objectSchema({ prompt: { type: "boolean", const: false } }),
    true
  ),
  tool(
    "get_accessibility_tree",
    "Return a lightweight desktop snapshot of running apps and visible windows. Use this for fast discovery before heavier per-window inspection.",
    objectSchema({}),
    true
  ),
  tool(
    "launch_app",
    "Launch or locate an application without stealing focus. Prefer bundle_id when known, and prefer this over shell open/Start-Process for GUI apps. electron_debugging_port is deprecated on cua-driver 0.45+ (which enables AXManualAccessibility automatically; pass [\"--remote-debugging-port=<port>\"] via additional_arguments if needed). If an already-running app such as Simulator is not discoverable here, use list_windows with {\"process_name\":\"Simulator\"}.",
    objectSchema({
      name: stringValue(),
      bundle_id: stringValue(),
      urls: stringArray(),
      electron_debugging_port: numberValue({
        integer: true,
        description:
          "Deprecated on cua-driver 0.45+ (which injects AXManualAccessibility automatically). Legacy drivers only."
      }),
      webkit_inspector_port: numberValue({ integer: true }),
      creates_new_application_instance: booleanValue(),
      additional_arguments: stringArray()
    })
  ),
  tool("list_apps", "List installed and running desktop applications.", objectSchema({}), true),
  tool(
    "list_windows",
    "List known top-level windows. Use before choosing a target window; for example, {\"process_name\":\"Simulator\"}. Hosts may enrich results with process provenance and generic identity hints.",
    objectSchema({
      on_screen_only: booleanValue(),
      pid,
      query: stringValue(),
      workspace_root: stringValue(),
      process_name: stringValue(),
      app: stringValue("Compatibility alias for process_name."),
      session
    }),
    true
  ),
  tool(
    "get_window_state",
    "Observe an exact window before acting. include_screenshot defaults to true; set false (or capture_mode:\"ax\") for an accessibility-only observation. Leave screenshot_out_file unset for a managed temporary image. Set include_accessibility_tree:false for an image without element references. With a tree, use an exact element_token, or snapshot_id together with element_index. Re-observe after verification, stale references or observation failure.",
    objectSchema({
      pid,
      window_id: windowId,
      capture_mode: choice("som", "vision", "ax"),
      ...windowCapture,
      screenshot: booleanValue("Deprecated compatibility alias for capture_mode (true -> \"vision\", false -> \"ax\")."),
      screenshot_out_file: stringValue(),
      session,
      ...windowReadScope
    }, ["pid", "window_id"]),
    true
  ),
  tool(
    "get_desktop_state",
    'Capture the primary display for explicitly authorized whole-desktop control (menu-bar or status items outside windows). Use the returned capture_id and screenshot pixel coordinates with click or drag target:{kind:"desktop",display_id:"primary"} and delivery_mode:"foreground". Re-capture after each desktop action.',
    objectSchema({
      display_id: {
        type: "string",
        enum: ["primary"],
        description: 'Target display identifier. Only "primary" is currently supported.'
      },
      max_width: numberValue({ integer: true, minimum: 200, maximum: 3_840 }),
      max_image_dimension: numberValue({ integer: true, minimum: 0, maximum: 8_192 }),
      screenshot_out_file: stringValue(),
      session
    }),
    true
  ),
  tool(
    "verify_state",
    "Check bounded postconditions against an exact window. Only satisfied and stable proves success. This observation invalidates previous element references; get_window_state again before an element action.",
    objectSchema({
      pid,
      window_id: windowId,
      expect: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: objectSchema({
          element: objectSchema({
            selector: objectSchema({
              role: { type: "string", minLength: 1 },
              label_contains: { type: "string", minLength: 1 }
            }),
            exists: { type: "boolean", const: true },
            enabled: booleanValue(),
            selected: booleanValue(),
            value_equals: stringValue()
          }, ["selector"]),
          window: objectSchema({
            exists: booleanValue(),
            bounds: objectSchema({
              x: numberValue(),
              y: numberValue(),
              width: numberValue(),
              height: numberValue(),
              tolerance_px: numberValue({ minimum: 0, maximum: 100 })
            }, ["x", "y", "width", "height"])
          })
        })
      },
      stable_samples: numberValue({ integer: true, minimum: 1, maximum: 5 }),
      timeout_ms: numberValue({ integer: true, minimum: 0, maximum: 10_000 }),
      include_screenshot: { type: "boolean", const: false },
      session
    }, ["pid", "window_id", "expect"]),
    true
  ),
  tool(
    "click",
    'Click a target window by element or window-local coordinates (always include pid for window input, and window_id for coordinates). For closed web <select> or native AXPopUpButton dropdowns, prefer set_value with the fresh element_token and exact option text instead of background clicking the popup (which can be refused with select_menu_would_raise_window). To select a contiguous range of rows, click the first row and use press_key up/down with modifiers:["shift"] in the background. For menu-bar/status items outside windows, pass target:{kind:"desktop",display_id:"primary"}, a fresh capture_id from get_desktop_state, and delivery_mode:"foreground".',
    objectSchema({
      pid,
      target: DESKTOP_TARGET_SCHEMA,
      capture_id: desktopCaptureId,
      window_id: windowId,
      element_index: elementIndex,
      element_token: elementToken,
      delivery_mode: deliveryMode,
      x: numberValue(),
      y: numberValue(),
      action: {
        type: "string",
        enum: [...CLICK_ACTIONS],
        description:
          'Accessibility action to perform on the target element (default: "press"). Do not pass "raise"; use bring_to_front to raise a window.'
      },
      count: numberValue({ integer: true, minimum: 1 }),
      post_action_wait: choice("none"),
      modifier: stringArray(),
      from_zoom: booleanValue(),
      debug_image_out: stringValue(),
      snapshot_id: snapshotId,
      session
    })
  ),
  tool(
    "double_click",
    "Double-click a target element or window-local coordinate. Always include pid and include window_id for coordinates.",
    objectSchema({
      pid,
      post_action_wait: choice("none"),
      window_id: windowId,
      element_index: elementIndex,
      element_token: elementToken,
      delivery_mode: deliveryMode,
      x: numberValue(),
      y: numberValue(),
      snapshot_id: snapshotId,
      session
    }, ["pid"])
  ),
  tool(
    "right_click",
    "Right-click a target element or window-local coordinate. Always include pid and include window_id for coordinates.",
    objectSchema({
      pid,
      post_action_wait: choice("none"),
      window_id: windowId,
      element_index: elementIndex,
      element_token: elementToken,
      delivery_mode: deliveryMode,
      x: numberValue(),
      y: numberValue(),
      modifier: stringArray(),
      snapshot_id: snapshotId,
      session
    }, ["pid"])
  ),
  tool(
    "drag",
    'Drag from one window-local coordinate to another (pid required for window drags). For whole-display menu-bar drags, explicitly pass target:{kind:"desktop",display_id:"primary"}, a fresh capture_id from get_desktop_state, and delivery_mode:"foreground".',
    objectSchema({
      pid,
      target: DESKTOP_TARGET_SCHEMA,
      capture_id: desktopCaptureId,
      window_id: windowId,
      from_x: numberValue(),
      delivery_mode: deliveryMode,
      from_y: numberValue(),
      to_x: numberValue(),
      to_y: numberValue(),
      duration_ms: numberValue({ integer: true, minimum: 0, maximum: 10_000 }),
      steps: numberValue({ integer: true, minimum: 1, maximum: 200 }),
      button: choice("left", "right", "middle"),
      modifier: stringArray(),
      from_zoom: booleanValue(),
      session
    }, ["from_x", "from_y", "to_x", "to_y"])
  ),
  tool(
    "type_text",
    "Type text into the focused element of the target app by keystrokes. Always include pid and include window_id when targeting a specific window. For Electron, browser, or web-content fields, prefer set_value with the field's element_token instead of keystrokes.",
    objectSchema({
      pid,
      text: stringValue(),
      literal: booleanValue("Preserve trailing protocol closing tags as typed text. Requires a driver with literal input support."),
      element_index: elementIndex,
      element_token: elementToken,
      delivery_mode: deliveryMode,
      window_id: windowId,
      delay_ms: numberValue({ integer: true, minimum: 0, maximum: 200 }),
      snapshot_id: snapshotId,
      session
    }, ["pid", "text"])
  ),
  tool(
    "set_value",
    "Set a field or dropdown value through accessibility without stealing focus or sending keystrokes. Preferred for Electron, browser, and web-content text fields, minimized/background fields, and closed web <select> or native AXPopUpButton dropdowns (pass the fresh element_token and exact option text instead of background clicking the popup, which can be refused with select_menu_would_raise_window). Confirm updates with observe:{}.",
    objectSchema({
      pid,
      window_id: windowId,
      element_index: elementIndex,
      value: stringValue(),
      element_token: elementToken,
      snapshot_id: snapshotId,
      session
    }, ["pid", "window_id", "value"])
  ),
  tool(
    "press_key",
    'Press one physical key in the target app (e.g. return, tab, escape, space, delete, up/down/left/right, pageup/pagedown, home/end, f1-f12, or an unshifted key). Browser aliases ArrowUp/ArrowDown/ArrowLeft/ArrowRight/Spacebar/" " are normalized automatically. For multi-row list selection, click the first row then press up/down with modifiers:["shift"]. Session-level lock/logout/power shortcuts are refused with HOTKEY_BLOCKED.',
    objectSchema({
      pid,
      key: stringValue(),
      modifiers: stringArray(),
      element_index: elementIndex,
      element_token: elementToken,
      delivery_mode: deliveryMode,
      window_id: windowId,
      snapshot_id: snapshotId,
      session
    }, ["pid", "key"])
  ),
  tool(
    "hotkey",
    'Press a keyboard shortcut in the target app, e.g. ["cmd","c"]. Browser key aliases (ArrowUp/ArrowDown/ArrowLeft/ArrowRight/Spacebar) are normalized automatically. Session-level chords (lock screen, log out, power/sleep, Ctrl+Alt+Delete) are refused with HOTKEY_BLOCKED.',
    objectSchema({ pid, keys: stringArray(2), window_id: windowId, delivery_mode: deliveryMode, session }, ["pid", "keys"])
  ),
  tool(
    "scroll",
    "Scroll a target element or a window-local screenshot coordinate. When scrolling by coordinates, supply both x and y together with an exact window_id, without element_index or element_token.",
    objectSchema({
      pid,
      window_id: windowId,
      element_index: elementIndex,
      element_token: elementToken,
      x: numberValue(),
      y: numberValue(),
      direction: choice("up", "down", "left", "right"),
      delivery_mode: deliveryMode,
      amount: numberValue({ integer: true, minimum: 1, maximum: 50 }),
      by: choice("line", "page"),
      snapshot_id: snapshotId,
      session
    }, ["pid", "direction"])
  ),
  tool(
    "invoke_menu",
    'Invoke an application menu bar command by ordered title path (e.g. ["File", "New Tab"]) without stealing focus or moving the real pointer. Always include pid and window_id.',
    objectSchema({
      pid,
      window_id: windowId,
      path: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        items: { type: "string", minLength: 1 },
        description: 'Menu bar item path from top-level menu to leaf command, e.g. ["File", "New Tab"].'
      },
      session
    }, ["pid", "window_id", "path"])
  ),
  tool(
    "bring_to_front",
    "Raise an application window and activate its owning app so off-screen or covered windows can be inspected or receive foreground-only interactions. Does not require a prior get_window_state call on off-screen windows. Refused while physical input is active (USER_INPUT_ACTIVE).",
    objectSchema({
      pid,
      window_id: windowId,
      session
    }, ["pid"])
  ),
  tool(
    "set_window_frame",
    "Move and/or resize a window to explicit screen coordinates (x, y, width, height) without moving the real pointer. Always include pid and window_id.",
    objectSchema({
      pid,
      window_id: windowId,
      x: numberValue(),
      y: numberValue(),
      width: numberValue({ exclusiveMinimum: 0 }),
      height: numberValue({ exclusiveMinimum: 0 }),
      session
    }, ["pid", "window_id", "x", "y", "width", "height"])
  ),
  tool(
    "run_steps",
    "Run 1 to 16 actions in one exact window. Provide pid and window_id or the exact app name and an optional window title substring (case-insensitive). Ambiguous windows stop the batch. Use role, name and optional zero-based nth to locate a fresh element before an action. Joko checks snapshot freshness, password fields, shortcuts and physical input before each step. Unconfirmed effects appear in unverified_steps. Refusal, error or incomplete typing stops the batch. Desktop targets and nested batches or replays are forbidden.",
    objectSchema({
      pid,
      window_id: windowId,
      app: { type: "string", minLength: 1 },
      window: { type: "string", minLength: 1 },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        description:
          "Use {tool,args}, {tool,...args} or {click:{...}}. Each action inherits the window. Choose a token, index, coordinates or an exact role and/or label (name) with optional nth. Use observe only on the batch.",
        items: {
          type: "object",
          properties: {
            tool: { type: "string", enum: [...RUN_STEPS_ALLOWED_TOOLS] },
            args: { type: "object" }
          }
        }
      },
      delay_ms: numberValue({
        integer: true,
        minimum: 0,
        maximum: 2_000,
        description: "Optional delay in milliseconds between consecutive steps (0-2000, default 0)."
      }),
      observe,
      session
    }, ["steps"])
  ),
  tool(
    "zoom",
    "Capture a zoomed region from a window screenshot for pixel-level targeting. Use screenshot pixel bounds x1,y1,x2,y2.",
    objectSchema({
      pid,
      window_id: windowId,
      x1: numberValue(),
      y1: numberValue(),
      x2: numberValue(),
      y2: numberValue()
    }, ["window_id", "x1", "y1", "x2", "y2"]),
    true
  ),
  tool("get_screen_size", "Return screen dimensions for the current desktop.", objectSchema({}), true),
  tool("get_cursor_position", "Return the current pointer position. Read-only; does not move the cursor.", objectSchema({}), true),
  tool(
    "move_cursor",
    "Move the visible agent cursor overlay to screen coordinates without moving the real mouse pointer.",
    objectSchema({ x: numberValue(), y: numberValue(), cursor_id: stringValue(), session }, ["x", "y"])
  ),
  tool(
    "get_agent_cursor_state",
    "Return the current agent cursor overlay state for this session or cursor id.",
    objectSchema({ cursor_id: stringValue(), session }),
    true
  ),
  tool(
    "start_recording",
    "Start trajectory recording to an explicit output directory. Records subsequent computer-use action turns for debugging or replay.",
    objectSchema({ output_dir: stringValue(), record_video: booleanValue(), session }, ["output_dir"])
  ),
  tool("stop_recording", "Stop trajectory recording and finalize video output when video recording was enabled.", objectSchema({})),
  tool(
    "replay_trajectory",
    "Replay a previously recorded trajectory directory. Use only when the user explicitly asks to replay/debug a recording.",
    objectSchema({
      dir: stringValue(),
      delay_ms: numberValue({ integer: true, minimum: 0, maximum: 10_000 }),
      stop_on_error: booleanValue()
    }, ["dir"])
  )
]);

const TOOL_NAME_SET = new Set<string>(COMPUTER_TOOL_NAMES);

export function isComputerPublicToolName(value: string): value is ComputerPublicToolName {
  return TOOL_NAME_SET.has(value);
}

export function computerPublicTool(name: string): ComputerToolDescriptor | undefined {
  return COMPUTER_PUBLIC_TOOLS.find((candidate) => candidate.name === name);
}

export class ComputerToolArgumentError extends Error {
  constructor(readonly field?: string) {
    super("Computer automation tool arguments are invalid.");
    this.name = "ComputerToolArgumentError";
  }
}

export function normalizeComputerToolArguments(
  name: ComputerPublicToolName,
  input: Readonly<Record<string, unknown>>,
  elementLookupPending = false
): Record<string, unknown> {
  const normalized = { ...input };
  validateAgainstSchema(normalized, computerPublicTool(name)!.inputSchema);
  if (name === "run_steps") {
    normalized["steps"] = (normalized["steps"] as unknown[]).map(raw => {
      const step = canonicalStep(raw);
      if (!step) throw new ComputerToolArgumentError("steps");
      return step;
    });
  }
  if (typeof normalized["session_goal"] === "string") {
    normalized["session_goal"] = normalized["session_goal"].trim();
    if (normalized["session_goal"] === "") throw new ComputerToolArgumentError("session_goal");
  }
  if (name === "list_windows" && typeof normalized["app"] === "string") {
    if (normalized["process_name"] === undefined || normalized["process_name"] === normalized["app"]) {
      normalized["process_name"] = normalized["app"];
      delete normalized["app"];
    } else {
      throw new ComputerToolArgumentError("app");
    }
  }
  if (name === "get_window_state" && typeof normalized["screenshot"] === "boolean") {
    const expectedMode = normalized["screenshot"] ? "vision" : "ax";
    if (normalized["capture_mode"] === undefined || normalized["capture_mode"] === expectedMode) {
      normalized["capture_mode"] = expectedMode;
      delete normalized["screenshot"];
    } else {
      throw new ComputerToolArgumentError("screenshot");
    }
  }
  const capture = name === "get_window_state" ? normalized : normalized["observe"];
  if (isRecord(capture) && capture["include_accessibility_tree"] === false) {
    if (capture["include_screenshot"] === false || capture["capture_mode"] === "ax") {
      throw new ComputerToolArgumentError("include_accessibility_tree");
    }
    if (name === "get_window_state") normalized["include_screenshot"] = true;
    else normalized["observe"] = { ...capture, include_screenshot: true };
  }
  if (name === "press_key") {
    if (typeof normalized["key"] === "string") {
      normalized["key"] = normalizeComputerKeyName(normalized["key"]);
    }
    if (Array.isArray(normalized["modifiers"])) {
      normalized["modifiers"] = normalized["modifiers"].map((modifier) =>
        typeof modifier === "string" ? normalizeComputerKeyName(modifier) : modifier
      );
    }
  }
  if (name === "hotkey" && Array.isArray(normalized["keys"])) {
    normalized["keys"] = normalized["keys"].map((key) =>
      typeof key === "string" ? normalizeComputerKeyName(key) : key
    );
  }
  if (name === "set_value" && !elementLookupPending && normalized["element_index"] === undefined && normalized["element_token"] === undefined) {
    throw new ComputerToolArgumentError("element_token");
  }
  if (normalized["observe"] !== undefined && normalized["postcondition"] !== undefined) {
    throw new ComputerToolArgumentError("observe");
  }
  if (name === "verify_state" || normalized["postcondition"] !== undefined) {
    for (const predicate of (normalized[name === "verify_state" ? "expect" : "postcondition"]) as Record<string, unknown>[]) {
      if ((predicate["element"] === undefined) === (predicate["window"] === undefined)) {
        throw new ComputerToolArgumentError("expect");
      }
    }
  }
  return normalized;
}

function validateAgainstSchema(value: unknown, schema: JsonSchema, field = "arguments"): void {
  const type = schema["type"];
  if (type === "object") {
    if (!isRecord(value)) throw new ComputerToolArgumentError(field);
    const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
    const additionalProperties = schema["additionalProperties"];
    const required = Array.isArray(schema["required"])
      ? schema["required"].filter((item): item is string => typeof item === "string")
      : [];
    for (const key of required) {
      if (value[key] === undefined) throw new ComputerToolArgumentError(key);
    }
    for (const [key, item] of Object.entries(value)) {
      const child = properties[key];
      if (isRecord(child)) {
        validateAgainstSchema(item, child, key);
      } else if (additionalProperties === false) {
        throw new ComputerToolArgumentError(key);
      } else if (isRecord(additionalProperties)) {
        validateAgainstSchema(item, additionalProperties, key);
      }
    }
    return;
  }
  if (type === "array") {
    if (!Array.isArray(value)) throw new ComputerToolArgumentError(field);
    const minimumItems = schema["minItems"];
    if (typeof minimumItems === "number" && value.length < minimumItems) throw new ComputerToolArgumentError(field);
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) throw new ComputerToolArgumentError(field);
    const itemSchema = schema["items"];
    if (isRecord(itemSchema)) {
      for (const item of value) validateAgainstSchema(item, itemSchema, field);
    }
    return;
  }
  if (type === "string") {
    if (typeof value !== "string" || value.includes("\0")) throw new ComputerToolArgumentError(field);
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) throw new ComputerToolArgumentError(field);
    if (typeof schema["maxLength"] === "number" && value.length > schema["maxLength"]) throw new ComputerToolArgumentError(field);
  } else if (type === "number" || type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value) || (type === "integer" && !Number.isInteger(value))) {
      throw new ComputerToolArgumentError(field);
    }
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) throw new ComputerToolArgumentError(field);
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) throw new ComputerToolArgumentError(field);
    if (typeof schema["exclusiveMinimum"] === "number" && value <= schema["exclusiveMinimum"]) {
      throw new ComputerToolArgumentError(field);
    }
    if (typeof schema["exclusiveMaximum"] === "number" && value >= schema["exclusiveMaximum"]) {
      throw new ComputerToolArgumentError(field);
    }
  } else if (type === "boolean" && typeof value !== "boolean") {
    throw new ComputerToolArgumentError(field);
  }
  if (Object.hasOwn(schema, "const") && value !== schema["const"]) throw new ComputerToolArgumentError(field);
  if (Array.isArray(schema["enum"]) && !schema["enum"].includes(value)) throw new ComputerToolArgumentError(field);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
