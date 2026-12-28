import { isExtensionHostUiId } from "./extension-host-ui.js";

export type PluginSettingValue = string | number | boolean;
export type PluginSettingRequest = { operation: "get" } | { operation: "reset"; revision: string }
  | { operation: "update"; revision: string; patch: Record<string, PluginSettingValue> };

export function parsePluginSettingRequest(input: unknown): PluginSettingRequest | undefined {
  if (!record(input, ["operation", "revision", "patch"])) return;
  const { operation, revision, patch } = input;
  if (operation === "get" && Object.keys(input).length === 1) return { operation };
  if (typeof revision !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(revision)) return;
  if (operation === "reset" && !("patch" in input)) return { operation, revision };
  if (operation !== "update" || !patch || typeof patch !== "object" || Array.isArray(patch)) return;
  const fields = Object.entries(patch);
  if (!fields.length || fields.some(([key, value]) => !isExtensionHostUiId(key)
    || typeof value !== "string" && typeof value !== "boolean" && !Number.isFinite(value))
    || JSON.stringify(patch).length > 96 * 1024) return;
  return { operation, revision, patch: Object.fromEntries(fields) };
}
export interface PluginSettingField {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly type: "boolean" | "string" | "number";
  readonly default: PluginSettingValue;
  readonly min?: number;
  readonly max?: number;
  readonly maxLength?: number;
  readonly options?: readonly { readonly label: string; readonly value: PluginSettingValue }[];
}

export function acceptsPluginSetting(field: PluginSettingField, value: unknown): value is PluginSettingValue {
  if (typeof value !== field.type) return false;
  if (typeof value === "number" && (!Number.isFinite(value) || field.min !== undefined && value < field.min
    || field.max !== undefined && value > field.max)) return false;
  if (typeof value === "string" && value.length > (field.maxLength ?? 32768)) return false;
  return !field.options || field.options.some(option => option.value === value);
}

function title(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value);
}
function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
}

/** The host, runtime and settings editor must agree on every scalar, including false, zero and empty strings. */
export function parsePluginSettingFields(value: unknown): readonly PluginSettingField[] {
  const invalid = () => new Error("Invalid plugin settings declaration.");
  if (!Array.isArray(value)) throw invalid();
  const ids = new Set<string>();
  for (const raw of value) {
    if (!record(raw, ["id", "type", "title", "description", "min", "max", "maxLength", "options", "default"])
      || !isExtensionHostUiId(raw.id) || ids.has(raw.id) || !title(raw.title)
      || raw.type !== "boolean" && raw.type !== "string" && raw.type !== "number"
      || raw.description !== undefined && (typeof raw.description !== "string" || raw.description.length > 2000)
      || raw.maxLength !== undefined && (raw.type !== "string" || typeof raw.maxLength !== "number"
        || !Number.isSafeInteger(raw.maxLength) || raw.maxLength < 0 || raw.maxLength > 32768)) throw invalid();
    ids.add(raw.id);
    for (const bound of [raw.min, raw.max]) if (bound !== undefined && (raw.type !== "number" || !Number.isFinite(bound))) throw invalid();
    if (typeof raw.min === "number" && typeof raw.max === "number" && raw.min > raw.max) throw invalid();
    if (raw.options !== undefined) {
      if (!Array.isArray(raw.options) || raw.options.length === 0) throw invalid();
      const values = new Set<unknown>();
      const unconstrained = { ...raw, options: undefined } as unknown as PluginSettingField;
      for (const option of raw.options) {
        if (!record(option, ["label", "value"]) || !title(option.label) || values.has(option.value)
          || !acceptsPluginSetting(unconstrained, option.value)) throw invalid();
        values.add(option.value);
      }
    }
    if (!acceptsPluginSetting(raw as unknown as PluginSettingField, raw.default)) throw invalid();
  }
  return value;
}
