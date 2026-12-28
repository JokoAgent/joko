import { create } from "@bufbuild/protobuf";
import { ExtensionHostSettingValueSchema, type ExtensionHostSettingValue } from "./gen/joko/v1/extension_pb.js";
import type { GetExtensionHostSettingsResponse } from "./gen/joko/v1/service_pb.js";
import { acceptsPluginSetting, parsePluginSettingFields, type PluginSettingField, type PluginSettingValue } from "./extension-host-settings.js";

export interface PluginSettingSnapshot {
  readonly revision: string;
  readonly fields: readonly PluginSettingField[];
  readonly value: Readonly<Record<string, PluginSettingValue>>;
  readonly overrides: Readonly<Record<string, PluginSettingValue>>;
}

export function toPluginSetting(value: PluginSettingValue): ExtensionHostSettingValue {
  if (typeof value === "boolean") return create(ExtensionHostSettingValueSchema, { value: { case: "flag", value } });
  if (typeof value === "string") return create(ExtensionHostSettingValueSchema, { value: { case: "text", value } });
  if (typeof value === "number" && Number.isFinite(value)) return create(ExtensionHostSettingValueSchema, { value: { case: "number", value } });
  throw new Error("Invalid plugin setting.");
}

export function fromPluginSetting(input: ExtensionHostSettingValue | undefined): PluginSettingValue {
  const item = input?.value;
  if (item?.case === "flag" && typeof item.value === "boolean" || item?.case === "text" && typeof item.value === "string"
    || item?.case === "number" && Number.isFinite(item.value)) return item.value;
  throw new Error("Missing plugin setting.");
}

export function readPluginSettingSnapshot(reply: GetExtensionHostSettingsResponse, id: string, revision: bigint): PluginSettingSnapshot {
  if (!id || reply.extensionId !== id || reply.revision?.value !== revision || !reply.fields.length
    || !/^sha256:[a-f0-9]{64}$/u.test(reply.settingsRevision)) throw new Error("The original plugin settings changed.");
  const fields = parsePluginSettingFields(reply.fields.map(field => {
    const value = fromPluginSetting(field.defaultValue);
    return { id: field.id, title: field.title, type: typeof value, default: value,
      ...(field.description !== undefined && { description: field.description }),
      ...(field.min !== undefined && { min: field.min }), ...(field.max !== undefined && { max: field.max }),
      ...(field.maxLength !== undefined && { maxLength: field.maxLength }),
      ...(field.options.length && { options: field.options.map(option => ({ label: option.label, value: fromPluginSetting(option.value) })) }) };
  }));
  const overrides: Record<string, PluginSettingValue> = {};
  const defaults = Object.fromEntries(fields.map((field, index) => {
    const saved = reply.fields[index]!.overrideValue;
    if (saved) {
      const value = fromPluginSetting(saved);
      if (!acceptsPluginSetting(field, value)) throw new Error("Invalid plugin override.");
      overrides[field.id] = value;
    }
    return [field.id, field.default];
  }));
  return { revision: reply.settingsRevision, fields, value: { ...defaults, ...overrides }, overrides };
}
