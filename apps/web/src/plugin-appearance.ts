import {
  EXTENSION_APPEARANCE_FIELDS, isDesktopAppearanceValue, type ExtensionAppearanceField,
  type RendererAppearance, type RendererSnapshot
} from "@joko/contracts";
import type { LocalState, UiPreferences } from "./local-state.js";

type AppearanceOwner = Pick<LocalState, "readRendererSettings" | "commitRendererSettings">;
export type PluginAppearanceRequest = (fields: readonly string[], command: unknown,
  authorize: () => Promise<boolean>, current: () => boolean) => Promise<unknown>;

const failure = (errorCode: string) => ({ ok: false as const, errorCode });
const invalid = failure("INVALID_REQUEST");
const unavailable = failure("UNAVAILABLE");
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;

const fontKeys = {
  uiFont: ["uiFamily", "uiSize"],
  codeFont: ["codeFamily", "codeSize"]
} as const;

function snapshot(state: RendererSnapshot, fields: readonly ExtensionAppearanceField[]) {
  const values: Record<string, unknown> = {};
  if (!("uiFamily" in state.value)) throw new Error("Missing appearance preferences.");
  for (const field of fields) {
    const [family, size] = fontKeys[field];
    values[field] = { family: state.value[family], size: state.value[size] };
  }
  return { revision: state.revision, values };
}

function edit(base: RendererAppearance, defaults: RendererAppearance, fields: readonly ExtensionAppearanceField[],
  command: Record<string, unknown>) {
  const { patch, reset } = command;
  const next = { ...base };
  if ("reset" in command) {
    if ("patch" in command || !Array.isArray(reset) || !reset.length || new Set(reset).size !== reset.length) return invalid;
    for (const name of reset) {
      const field = fields.find(value => value === name);
      if (!field) return failure("FIELD_NOT_DECLARED");
      const [family, size] = fontKeys[field];
      next[family] = defaults[family];
      next[size] = defaults[size];
    }
  } else {
    if (!record(patch) || !Object.keys(patch).length) return invalid;
    for (const [name, value] of Object.entries(patch)) {
      const field = fields.find(value => value === name);
      if (!field) return failure("FIELD_NOT_DECLARED");
      if (!record(value) || !Object.keys(value).length || Object.keys(value).some(key => key !== "family" && key !== "size"))
        return invalid;
      const [family, size] = fontKeys[field];
      if ("family" in value) {
        if (typeof value.family !== "string" || !/^[\p{L}\p{N} _.,'"-]{0,256}$/u.test(value.family)
          || value.family.trim() !== value.family || !isDesktopAppearanceValue(family, value.family)) return invalid;
        next[family] = value.family;
      }
      if ("size" in value) {
        if (typeof value.size !== "number" || !isDesktopAppearanceValue(size, value.size)) return invalid;
        next[size] = value.size;
      }
    }
  }
  return { ok: true as const, next };
}

/** The installed view can only affect the approved preferences of its host.
 * No application paths, other preference groups or credentials cross the frame. */
export async function executePluginAppearance(local: AppearanceOwner, publish: (value: UiPreferences) => void,
  granted: readonly string[], command: unknown, authorize: () => Promise<boolean>, current: () => boolean) {
  const fields = EXTENSION_APPEARANCE_FIELDS.filter(field => granted.includes(field));
  if (!fields.length) return unavailable;
  if (!record(command) || Object.keys(command).some(key => !["patch", "reset", "ifRevision"].includes(key))
    || "ifRevision" in command && (typeof command.ifRevision !== "string" || !command.ifRevision || command.ifRevision.length > 128))
    return invalid;
  const check = () => { if (!current()) throw new Error("The approved view was retired."); };
  try {
    check();
    if (!await authorize()) return unavailable;
    const before = await local.readRendererSettings("appearance", check);
    check();
    if (command.ifRevision !== undefined && before.revision !== command.ifRevision) return failure("APPEARANCE_CHANGED");
    if (!("patch" in command || "reset" in command)) return { ok: true, result: snapshot(before, fields) };
    if (!("uiFamily" in before.value) || !("uiFamily" in before.defaults)) return unavailable;
    const change = edit(before.value, before.defaults, fields, command);
    if (!change.ok) return change;
    const settings = await local.commitRendererSettings({ section: "appearance", expected: before, check }, change.next);
    publish(settings);
    const after = await local.readRendererSettings("appearance", check);
    check();
    return { ok: true, result: { ...snapshot(after, fields), application: { status: "saved" } } };
  } catch {
    return unavailable;
  }
}
