import { createHash } from "node:crypto";

const tags = {
  input: "input", select: "select_static", multiSelect: "multi_select_static", person: "select_person",
  people: "multi_select_person", date: "date_picker", time: "picker_time", datetime: "picker_datetime", checkbox: "checker"
} as const;

interface Field {
  name: string;
  type: keyof typeof tags;
  label: string;
  required?: boolean;
  options?: { label: string; value: string }[];
}
export interface FeishuTaskControls {
  actions: { name: string; label: string; mode: "once" | "repeat"; form?: string }[];
  forms: { name: string; fields: Field[] }[];
  links: { label: string; url: string }[];
}
export interface FeishuTaskSubmission {
  id: string;
  cardId: string;
  revision: number;
  button: number;
  form: boolean;
  chatId: string;
  messageId: string;
  actor: string;
  fields: Record<string, unknown>;
}

type Row = Record<string, unknown>;
function row(value: unknown): value is Row {
  return typeof value === "object" && !!value && !Array.isArray(value);
}
function short(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256 && !value.includes("\0");
}
function named(value: unknown): value is string {
  return short(value) && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value) && !(value in Object.prototype) && value !== "prototype";
}
function unique(values: unknown[]) { return new Set(values).size === values.length; }
function rows(value: unknown, max: number, keys: string[]): value is Row[] {
  return Array.isArray(value) && value.length <= max && value.every(item =>
    row(item) && Object.keys(item).every(key => keys.includes(key)));
}
function field(value: Row) {
  const { name, type, label, required, options } = value;
  if (!named(name) || !short(label) || typeof type !== "string" || !Object.hasOwn(tags, type)
    || required !== undefined && typeof required !== "boolean") return false;
  if (type !== "select" && type !== "multiSelect") return options === undefined;
  return rows(options, 50, ["value", "label"]) && options.length > 0 && unique(options.map(option => option["value"]))
    && options.every(option => short(option["label"]) && short(option["value"]));
}
export function isFeishuTaskControls(value: unknown): value is FeishuTaskControls {
  if (!row(value)) return false;
  const { forms, links, actions } = value;
  if (!rows(forms, 12, ["name", "fields"]) || !rows(actions, 30, ["name", "label", "mode", "form"])
    || !rows(links, 20, ["label", "url"]) || !unique(forms.map(form => form["name"])) || !unique(actions.map(action => action["name"]))) return false;
  return links.every(({ label, url }) => {
    if (!short(label) || typeof url !== "string" || url.length > 2048) return false;
    try {
      const target = new URL(url);
      return target.protocol === "https:" && !target.username && !target.password;
    } catch { return false; }
  }) && actions.every(({ name, label, mode, form }) => named(name) && short(label) && (mode === "once" || mode === "repeat")
    && (form === undefined || forms.some(item => item["name"] === form)))
    && forms.every(({ name, fields }) => named(name) && actions.some(action => action["form"] === name)
      && rows(fields, 30, ["name", "label", "type", "required", "options"]) && fields.length > 0
      && unique(fields.map(item => item["name"])) && fields.every(field));
}

const plain = (content: string) => ({ tag: "plain_text", content });
const fieldId = (form: number, index: number) => "joko_field_" + form + "_" + index;

export function taskCardElements(controls: FeishuTaskControls, cardId: string, revision: number, used: readonly string[]) {
  const elements: Row[] = controls.links.map(link => ({
    tag: "button", text: plain(link.label), behaviors: [{ type: "open_url", default_url: link.url }]
  }));
  function buttons(form?: string) {
    return controls.actions.flatMap((action, button) => action.form !== form ? [] : [{
      tag: "button", text: plain(action.label), disabled: action.mode === "once" && used.includes(action.name),
      ...(form ? { form_action_type: "submit", name: ["joko_form", cardId, revision, button].join("_") }
        : { behaviors: [{ type: "callback", value: { id: "joko:task", cardId, revision, button } }] })
    }]);
  }
  elements.push(...buttons());
  controls.forms.forEach((form, group) => {
    const fields = form.fields.map((item, index) => ({
      tag: tags[item.type], name: fieldId(group, index), required: !!item.required,
      ...(item.type === "checkbox" ? { text: plain(item.label), checked: false } : { placeholder: plain(item.label) }),
      ...(item.options ? { options: item.options.map(option => ({ value: option.value, text: plain(option.label) })) } : {})
    }));
    elements.push({ tag: "form", name: "joko_group_" + group, elements: [...fields, ...buttons(form.name)] });
  });
  return elements;
}

/** A form sends its button name instead of the callback value. Never trust a
 * destination, action name or permission supplied by a card response. */
export function readTaskSubmission(raw: unknown): FeishuTaskSubmission | undefined {
  if (!row(raw)) return;
  const { action, operator, context } = raw;
  if (!row(action) || !row(operator) || !row(context)) return;
  const form = typeof action["name"] === "string" && /^joko_form_([a-f0-9]{48})_([1-9]\d{0,8})_(\d{1,2})$/.exec(action["name"]);
  const value = action["value"];
  if (form && value !== undefined) return;
  const data = form ? { cardId: form[1], revision: Number(form[2]), button: Number(form[3]) }
    : row(value) && value["id"] === "joko:task" ? value : undefined;
  if (!data) return;
  const { cardId, revision, button } = data;
  const actor = operator["open_id"], chatId = context["open_chat_id"], messageId = context["open_message_id"];
  const event = raw["event_id"] ?? (row(raw["header"]) ? raw["header"]["event_id"] : undefined) ?? raw["token"];
  const fields = action["form_value"] ?? {};
  if (!short(event) || !short(actor) || !short(messageId) || !short(chatId) || !short(cardId) || !/^[a-f0-9]{48}$/.test(cardId)
    || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
    || typeof button !== "number" || !Number.isInteger(button) || button < 0 || button >= 30
    || !row(fields) || Object.keys(fields).length > 30 || Buffer.byteLength(JSON.stringify(fields)) > 64 * 1024) return;
  return { id: createHash("sha256").update(event).digest("hex"), cardId, revision, button, form: !!form, actor, chatId, messageId, fields };
}

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
function date(text: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(Date.parse(text)) && new Date(text).toISOString().slice(0, 10) === text;
}
function person(value: unknown) { return row(value) ? value["open_id"] : value; }
function answer(item: Field, raw: unknown) {
  if (item.type === "checkbox") return typeof raw === "boolean" ? raw : undefined;
  if (item.type === "people" || item.type === "multiSelect") {
    if (!Array.isArray(raw) || raw.length > 50) return;
    const values: unknown[] = item.type === "people" ? raw.map(person) : raw;
    if (!unique(values) || !values.every(short) ||
      item.type === "multiSelect" && !values.every(v => item.options?.some(option => option.value === v))) return;
    return values;
  }
  const value = item.type === "person" ? person(raw) : raw;
  if (typeof value !== "string" || value.length > 16_000 || value.includes("\0")) return;
  if (item.type === "input") return value;
  if (item.type === "person") return short(value) ? value : undefined;
  if (item.type === "select") return item.options?.some(option => option.value === value) ? value : undefined;
  const cleaned = value.replace(/ [+-](?:0\d|1[0-4])[0-5]\d$/, "");
  const valid = item.type === "time" ? clock.test(cleaned) : item.type === "date" ? date(cleaned)
    : cleaned.length === 16 && /[ T]/.test(cleaned[10]!) && date(cleaned.slice(0, 10)) && clock.test(cleaned.slice(11));
  return valid ? cleaned : undefined;
}

export function taskSubmissionAnswers(controls: FeishuTaskControls, input: FeishuTaskSubmission) {
  const action = controls.actions[input.button];
  if (!action || !!action.form !== input.form) return;
  const group = controls.forms.findIndex(form => form.name === action.form);
  const fields = controls.forms[group]?.fields ?? [];
  if (Object.keys(input.fields).some(key => !fields.some((_, i) => fieldId(group, i) === key))) return;
  const values: Record<string, string | boolean | string[]> = {};
  for (const [index, item] of fields.entries()) {
    const raw = input.fields[fieldId(group, index)];
    if (raw === undefined || raw === "" || Array.isArray(raw) && !raw.length) {
      if (item.required) return;
      continue;
    }
    const result = answer(item, raw);
    if (result === undefined) return;
    values[item.name] = result;
  }
  return { action: action.name, once: action.mode === "once", fields: values };
}
