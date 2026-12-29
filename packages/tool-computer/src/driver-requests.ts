import type { ComputerPublicToolName } from "./catalog.js";
import type { ComputerToolDescriptor } from "./provider.js";

type Args = Readonly<Record<string, unknown>>;
type DriverTools = readonly ComputerToolDescriptor[];
type Request = { name: ComputerPublicToolName; args: Args };

function record(value: unknown): value is Args {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function driverProperty(tools: DriverTools, name: string, key: string, option?: string): boolean {
  const properties = tools.find(tool => tool.name === name)?.inputSchema["properties"];
  if (!record(properties) || !Object.hasOwn(properties, key)) return false;
  const entry = properties[key];
  return record(entry) && (option === undefined || (Array.isArray(entry["enum"]) && entry["enum"].includes(option)));
}

const modifiers = new Set(["cmd", "command", "meta", "super", "win", "windows", "option", "alt", "shift", "ctrl", "control", "fn"]);

export function usesDesktopMetadata(tools: DriverTools, name: "get_cursor_position" | "get_screen_size"): boolean {
  return !tools.some(tool => tool.name === name) &&
    driverProperty(tools, "get_desktop_state", "metadata_only", name === "get_screen_size" ? "display" : "pointer");
}

// Translate only a driver-advertised primitive. Preserve the public tool name
// for admission, ownership checks and the outcome returned to the caller.
export function driverRequest(tools: DriverTools, name: ComputerPublicToolName, args: Args): Request | undefined {
  if (tools.some(tool => tool.name === name)) return { name, args };
  if (name === "right_click" && driverProperty(tools, "click", "button", "right")) {
    return { name: "click", args: { ...args, button: "right" } };
  }
  if (name === "double_click" && driverProperty(tools, "click", "count")) {
    return { name: "click", args: { ...args, count: 2 } };
  }
  if (name === "move_cursor" && driverProperty(tools, "click", "button", "none")) {
    return { name: "click", args: { x: args["x"], y: args["y"], button: "none" } };
  }
  if (name === "hotkey" && driverProperty(tools, "press_key", "modifiers")) {
    const { keys, ...target } = args;
    if (!Array.isArray(keys) || keys.some(part => typeof part !== "string")) return;
    const tokens = (keys as string[]).flatMap(part => part.length === 1 ? [part] : part.split("+").map(key => key.trim()))
      .filter(Boolean);
    const held = tokens.filter(token => modifiers.has(token.toLowerCase())).map(token => token.toLowerCase());
    const pressed = tokens.filter(token => !modifiers.has(token.toLowerCase()));
    if (pressed.length !== 1) return;
    return { name: "press_key", args: { ...target, key: pressed[0], modifiers: held } };
  }
  if ((name === "get_cursor_position" || name === "get_screen_size") && usesDesktopMetadata(tools, name)) {
    return { name: "get_desktop_state", args: { metadata_only: name === "get_screen_size" ? "display" : "pointer" } };
  }
  return { name, args };
}

export function desktopOverview(apps: unknown, windows: unknown): Args | undefined {
  if (!Array.isArray(apps) || !Array.isArray(windows)) return;
  return {
    apps: apps.filter(record).filter(app => app["running"] === true)
      .map(({ pid, name, bundle_id }) => ({ pid, name, bundle_id: bundle_id ?? null })),
    windows: windows.filter(record).filter(win => win["is_on_screen"] !== false)
      .map(({ window_id, pid, app_name, title }) => ({ window_id, pid, app_name, title }))
  };
}

export function recordedRequest(name: ComputerPublicToolName, args: Args): Request {
  if (name === "click" && Object.hasOwn(args, "button")) {
    const { button, ...rest } = args;
    if (button === "left") return { name, args: rest };
    if (button === "right") return { name: "right_click", args: rest };
    if (button === "none" && !["pid", "target", "scope"].some(key => Object.hasOwn(rest, key))) {
      return { name: "move_cursor", args: rest };
    }
  }
  return { name, args };
}
