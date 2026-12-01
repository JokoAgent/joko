import { create } from "@bufbuild/protobuf";
import {
  ExtensionFormActionSchema, ExtensionFormFieldSchema, ExtensionFormOptionSchema, ExtensionFormSpecSchema, ExtensionFormValuesSchema,
  type ExtensionFormField, type ExtensionFormSpec, type ExtensionFormValue, type ExtensionFormValues
} from "./gen/joko/v1/extension_pb.js";

type InputRow = Record<string, unknown>;
export type ExtensionFormInput = Record<string, string | boolean | Record<string, string | boolean>[]>;
const isRow = (input: unknown): input is InputRow => !!input && typeof input === "object" && !Array.isArray(input);
const own = (row: InputRow, key: string) => Object.hasOwn(row, key) ? row[key] : undefined;
const invalid = (name: string): never => { throw new Error("Invalid extension form " + name + "."); };

function label(value: unknown, limit: number, required = false): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string") return invalid("text");
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, "").trim();
  if (clean.length > limit || required && !clean) return invalid("text length");
  return clean || undefined;
}

function count(value: unknown, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max ? value : invalid("limit");
}

function fields(raw: unknown, nested = false): ExtensionFormField[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > (nested ? 8 : 12)) return invalid("fields");
  const keys = new Set<string>();
  return raw.map(item => {
    if (!isRow(item) || typeof item.key !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/u.test(item.key)
      || item.key === "id" || keys.has(item.key)) return invalid("field key");
    keys.add(item.key);
    if (item.required !== undefined && typeof item.required !== "boolean") return invalid("required flag");
    const field = create(ExtensionFormFieldSchema, { key: item.key, label: label(item.label, 40, true), hint: label(item.hint, 120) });
    switch (item.type) {
      case "text": case "textarea":
        field.maxLength = count(item.maxLength ?? 200, 2000);
        break;
      case "select": case "choice": {
        const choice = item.type === "choice";
        const ids = new Set<string>();
        if (!Array.isArray(item.options) || !item.options.length || item.options.length > (choice ? 5 : 50)) return invalid("options");
        field.options = item.options.map(option => {
          if (!isRow(option) || typeof option.value !== "string" || !option.value || option.value.length > 512 || ids.has(option.value)) return invalid("option");
          ids.add(option.value);
          return create(ExtensionFormOptionSchema, { value: option.value, label: label(option.label, choice ? 12 : 60, true) });
        });
        break;
      }
      case "list":
        if (nested) return invalid("nested list");
        field.itemLabel = label(item.itemLabel, 40, true);
        field.addText = label(item.addText, 40);
        field.maxItems = count(item.maxItems, 20);
        field.fields = fields(item.fields, true);
        break;
      case "switch": break;
      default: return invalid("field type");
    }
    field.type = item.type;
    if (["text", "textarea", "select"].includes(item.type)) {
      field.required = item.required === true;
      field.placeholder = label(item.placeholder, 80);
    }
    return field;
  });
}

function leafValue(field: ExtensionFormField, raw: unknown): string | boolean {
  switch (field.type) {
    case "switch": return raw === true;
    case "select": case "choice": return field.options.some(o => o.value === raw) ? raw as string : field.type === "choice" ? field.options[0]!.value : "";
    default: {
      if (typeof raw !== "string") return "";
      // eslint-disable-next-line no-control-regex
      const clean = raw.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/gu, "");
      return (field.type === "textarea" ? clean : clean.replace(/\n/gu, " ")).slice(0, field.maxLength);
    }
  }
}

/** Project only declared fields, permitted option values and original list item IDs. */
export function coerceExtensionFormValues(fields: readonly ExtensionFormField[], raw: unknown): ExtensionFormInput {
  const source = isRow(raw) ? raw : {};
  return Object.fromEntries(fields.map(field => {
    const value = own(source, field.key);
    if (field.type !== "list") return [field.key, leafValue(field, value)];
    const rows = Array.isArray(value) ? value.slice(0, field.maxItems) : [];
    return [field.key, rows.map(item => {
      const row = isRow(item) ? item : {};
      return { ...(typeof row.id === "string" && /^[A-Za-z0-9_.:-]{1,64}$/u.test(row.id) ? { id: row.id } : {}),
        ...Object.fromEntries(field.fields.map(child => [child.key, leafValue(child, own(row, child.key))])) };
    })];
  }));
}

export function encodeExtensionFormValues(values: ExtensionFormInput): ExtensionFormValues {
  return create(ExtensionFormValuesSchema, { entries: Object.fromEntries(Object.entries(values).map(([key, value]) => {
    if (Array.isArray(value)) return [key, { kind: { case: "rows", value: { items: value.map(encodeExtensionFormValues) } } }];
    return [key, { kind: typeof value === "string" ? { case: "text", value } : { case: "checked", value } }];
  })) });
}

export function decodeExtensionFormValues(values: ExtensionFormValues | undefined): ExtensionFormInput {
  const plain = (value: ExtensionFormValue) => value.kind.case === "text" || value.kind.case === "checked" ? value.kind.value : "";
  return Object.fromEntries(Object.entries(values?.entries ?? {}).map(([key, value]) => [key, value.kind.case === "rows"
    ? value.kind.value.items.map(row => Object.fromEntries(Object.entries(row.entries).map(([k, v]) => [k, plain(v)]))) : plain(value)]));
}

export function extensionFormMissing(fields: readonly ExtensionFormField[], values: ExtensionFormInput): boolean {
  return fields.some(field => {
    const value = values[field.key];
    if (field.type === "list") return Array.isArray(value) && value.some(row => extensionFormMissing(field.fields, row));
    return field.required && (typeof value !== "string" || !value.trim());
  });
}

export function parseExtensionForm(raw: unknown): ExtensionFormSpec {
  if (!isRow(raw)) return invalid("request");
  if (raw.values !== undefined && !isRow(raw.values)) return invalid("initial values");
  const spec = create(ExtensionFormSpecSchema, { title: label(raw.title, 40, true), description: label(raw.description, 300),
    fields: fields(raw.fields), submitText: label(raw.submitText, 12), cancelText: label(raw.cancelText, 12) });
  spec.values = encodeExtensionFormValues(coerceExtensionFormValues(spec.fields, raw.values));
  if (raw.action !== undefined) {
    const action = raw.action;
    if (!isRow(action) || typeof action.id !== "string" || !/^[A-Za-z0-9_.:-]{1,32}$/u.test(action.id)
      || action.icon !== undefined && action.icon !== "trash" || action.danger !== undefined && typeof action.danger !== "boolean") return invalid("action");
    spec.action = create(ExtensionFormActionSchema, { id: action.id, text: label(action.text, 12, true),
      danger: action.danger === true, confirm: label(action.confirm, 300), icon: action.icon });
  }
  return spec;
}
