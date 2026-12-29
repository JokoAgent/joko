import {
  redactSecrets,
  type InteractionDecision,
  type InteractionQuestionAnswer,
  type InteractionQuestionField
} from "@joko/core";

export const ACP_ELICITATION_CREATE_METHOD = "elicitation/create";

export type AcpElicitationValue = string | number | boolean | string[];

export type AcpElicitationResult =
  | { readonly action: "accept"; readonly content: Record<string, AcpElicitationValue> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" };

export interface AcpElicitationChoice {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export type AcpElicitationFieldSpec =
  | {
      readonly kind: "single";
      readonly id: string;
      readonly required: boolean;
      readonly options: readonly AcpElicitationChoice[];
      readonly writeInKey?: string;
    }
  | {
      readonly kind: "multi";
      readonly id: string;
      readonly required: boolean;
      readonly options: readonly AcpElicitationChoice[];
      readonly minItems?: number;
      readonly maxItems?: number;
      readonly writeInKey?: string;
    }
  | {
      readonly kind: "boolean";
      readonly id: string;
      readonly required: boolean;
    }
  | {
      readonly kind: "string";
      readonly id: string;
      readonly required: boolean;
      readonly minLength?: number;
      readonly maxLength?: number;
    }
  | {
      readonly kind: "number" | "integer";
      readonly id: string;
      readonly required: boolean;
      readonly minimum?: number;
      readonly maximum?: number;
    };

export interface AcpElicitationForm {
  readonly title: string;
  readonly prompt: string;
  readonly fields: readonly InteractionQuestionField[];
  readonly specs: readonly AcpElicitationFieldSpec[];
}

const GENERIC_QUESTION_COUNT_MESSAGE = /^the agent has \d+ questions?\.?$/iu;
const MAXIMUM_ELICITATION_FIELDS = 24;
const MAXIMUM_ELICITATION_CHOICES = 64;
const MAXIMUM_TEXT_CHARS = 4_096;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampSafeText(value: string, maximum = MAXIMUM_TEXT_CHARS): string {
  const clean = redactSecrets(value).trim();
  return clean.length <= maximum ? clean : `${clean.slice(0, maximum - 1)}…`;
}

function isSecretProperty(property: Record<string, unknown>): boolean {
  return property["writeOnly"] === true || property["format"] === "password" || property["isSecret"] === true;
}

function isPlainOptionalWriteIn(
  property: Record<string, unknown>,
  required: ReadonlySet<string>,
  key: string
): boolean {
  if (required.has(key) || isSecretProperty(property)) return false;
  if (property["type"] !== "string") return false;
  if ("enum" in property || "oneOf" in property || "anyOf" in property) return false;
  return true;
}

function deduplicateLabels(choices: readonly AcpElicitationChoice[]): AcpElicitationChoice[] {
  const counts = new Map<string, number>();
  for (const choice of choices) counts.set(choice.label, (counts.get(choice.label) ?? 0) + 1);
  return choices.map((choice) =>
    (counts.get(choice.label) ?? 0) > 1 && choice.label !== choice.value
      ? { ...choice, label: `${choice.label} (${choice.value})` }
      : choice
  );
}

function normalizeChoiceList(entries: readonly unknown[]): AcpElicitationChoice[] | null {
  if (entries.length === 0 || entries.length > MAXIMUM_ELICITATION_CHOICES) return null;
  const raw: AcpElicitationChoice[] = [];
  const seenValues = new Set<string>();
  for (const entry of entries) {
    const rec = asRecord(entry);
    if (rec === undefined) return null;
    const value = asNonEmptyString(rec["const"]);
    if (value === undefined || seenValues.has(value)) return null;
    if (rec["type"] !== undefined && rec["type"] !== "string") return null;
    seenValues.add(value);
    const title = asNonEmptyString(rec["title"]);
    const description = asNonEmptyString(rec["description"]);
    const label = clampSafeText(title ?? value, 512);
    const cleanDescription = description === undefined ? undefined : clampSafeText(description, 1_024);
    raw.push({
      value,
      label,
      ...(cleanDescription !== undefined && cleanDescription !== label ? { description: cleanDescription } : {})
    });
  }
  return deduplicateLabels(raw);
}

function normalizeEnumChoices(rawEnum: readonly unknown[], rawNames?: unknown): AcpElicitationChoice[] | null {
  if (rawEnum.length === 0 || rawEnum.length > MAXIMUM_ELICITATION_CHOICES) return null;
  const names = Array.isArray(rawNames) ? rawNames : [];
  const raw: AcpElicitationChoice[] = [];
  const seenValues = new Set<string>();
  for (let index = 0; index < rawEnum.length; index += 1) {
    const value = asNonEmptyString(rawEnum[index]);
    if (value === undefined || seenValues.has(value)) return null;
    seenValues.add(value);
    const name = asNonEmptyString(names[index]);
    raw.push({
      value,
      label: clampSafeText(name ?? value, 512)
    });
  }
  return deduplicateLabels(raw);
}

function extractChoices(property: Record<string, unknown>): AcpElicitationChoice[] | null {
  if (Array.isArray(property["oneOf"])) return normalizeChoiceList(property["oneOf"]);
  if (Array.isArray(property["anyOf"])) return normalizeChoiceList(property["anyOf"]);
  if (Array.isArray(property["enum"])) return normalizeEnumChoices(property["enum"], property["enumNames"]);
  return null;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function parseAcpElicitationForm(params: Record<string, unknown>): AcpElicitationForm | null {
  const mode = asNonEmptyString(params["mode"]);
  if (mode !== undefined && mode !== "form") return null;

  const schema = asRecord(params["requestedSchema"] ?? params["requested_schema"]);
  const properties = asRecord(schema?.["properties"]);
  if (schema?.["type"] !== "object" || properties === undefined) return null;
  const keys = Object.keys(properties);
  if (keys.length === 0 || keys.length > MAXIMUM_ELICITATION_FIELDS) return null;

  const required = new Set<string>(
    Array.isArray(schema["required"])
      ? schema["required"].filter((entry): entry is string => typeof entry === "string")
      : []
  );
  const rawMessage = asNonEmptyString(params["message"]);
  const cleanMessage = rawMessage !== undefined && !GENERIC_QUESTION_COUNT_MESSAGE.test(rawMessage)
    ? clampSafeText(rawMessage)
    : undefined;

  const writeInOwners = new Map<string, string>();
  const absorbedWriteIns = new Set<string>();
  for (const key of keys) {
    if (required.has(key)) continue;
    const prop = asRecord(properties[key]);
    if (prop === undefined) continue;
    const isChoiceCandidate =
      (prop["type"] === "string" && ("oneOf" in prop || "anyOf" in prop || "enum" in prop))
      || prop["type"] === "array";
    if (!isChoiceCandidate) continue;
    const otherKey = `${key}_other`;
    if (Object.prototype.hasOwnProperty.call(properties, otherKey)) {
      const otherProp = asRecord(properties[otherKey]);
      if (otherProp !== undefined && isPlainOptionalWriteIn(otherProp, required, otherKey)) {
        writeInOwners.set(key, otherKey);
        absorbedWriteIns.add(otherKey);
      }
    }
  }

  const visibleKeys = keys.filter((key) => !absorbedWriteIns.has(key));
  if (visibleKeys.length === 0) return null;

  const fields: InteractionQuestionField[] = [];
  const specs: AcpElicitationFieldSpec[] = [];

  for (const id of visibleKeys) {
    const prop = asRecord(properties[id]);
    if (prop === undefined || Object.keys(prop).length === 0 || isSecretProperty(prop)) return null;
    const isRequired = required.has(id);
    const title = asNonEmptyString(prop["title"]);
    const description = asNonEmptyString(prop["description"]);
    const label = clampSafeText(title ?? id, 512);
    const cleanDescription = description !== undefined && clampSafeText(description, 1_024) !== label
      ? clampSafeText(description, 1_024)
      : undefined;
    const writeInKey = writeInOwners.get(id);

    if (prop["type"] === "boolean") {
      specs.push({ kind: "boolean", id, required: isRequired });
      fields.push({
        id,
        label,
        ...(cleanDescription === undefined ? {} : { description: cleanDescription }),
        required: isRequired,
        kind: "boolean",
        defaultValue: prop["default"] === true
      });
      continue;
    }

    if (prop["type"] === "array") {
      const items = asRecord(prop["items"]);
      const choices = items === undefined ? null : extractChoices(items);
      if (choices === null) return null;
      const minItems = prop["minItems"] !== undefined ? nonNegativeInt(prop["minItems"]) : undefined;
      const maxItems = prop["maxItems"] !== undefined ? nonNegativeInt(prop["maxItems"]) : undefined;
      if ((prop["minItems"] !== undefined && minItems === undefined) || (prop["maxItems"] !== undefined && maxItems === undefined)) {
        return null;
      }
      if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) return null;
      if (minItems !== undefined && minItems > choices.length) return null;
      specs.push({
        kind: "multi",
        id,
        required: isRequired,
        options: choices,
        ...(minItems === undefined ? {} : { minItems }),
        ...(maxItems === undefined ? {} : { maxItems }),
        ...(writeInKey === undefined ? {} : { writeInKey })
      });
      fields.push({
        id,
        label,
        ...(cleanDescription === undefined ? {} : { description: cleanDescription }),
        required: isRequired,
        kind: "multiple",
        choices: choices.map((choice) => ({
          id: choice.value,
          label: choice.label,
          ...(choice.description === undefined ? {} : { description: choice.description })
        })),
        defaultChoiceIds: [],
        minimumSelections: minItems ?? (isRequired ? 1 : 0),
        ...(maxItems === undefined ? {} : { maximumSelections: maxItems }),
        allowOther: writeInKey !== undefined
      });
      continue;
    }

    if (prop["type"] === "string") {
      const hasChoiceKeywords = "oneOf" in prop || "anyOf" in prop || "enum" in prop;
      if (hasChoiceKeywords) {
        const choices = extractChoices(prop);
        if (choices === null) return null;
        specs.push({
          kind: "single",
          id,
          required: isRequired,
          options: choices,
          ...(writeInKey === undefined ? {} : { writeInKey })
        });
        fields.push({
          id,
          label,
          ...(cleanDescription === undefined ? {} : { description: cleanDescription }),
          required: isRequired,
          kind: "single",
          choices: choices.map((choice) => ({
            id: choice.value,
            label: choice.label,
            ...(choice.description === undefined ? {} : { description: choice.description })
          })),
          allowOther: writeInKey !== undefined
        });
        continue;
      }

      const minLength = prop["minLength"] !== undefined ? nonNegativeInt(prop["minLength"]) : undefined;
      const maxLength = prop["maxLength"] !== undefined ? nonNegativeInt(prop["maxLength"]) : undefined;
      if ((prop["minLength"] !== undefined && minLength === undefined) || (prop["maxLength"] !== undefined && maxLength === undefined)) {
        return null;
      }
      if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) return null;
      const defaultValue = asNonEmptyString(prop["default"]);
      specs.push({
        kind: "string",
        id,
        required: isRequired,
        ...(minLength === undefined ? {} : { minLength }),
        ...(maxLength === undefined ? {} : { maxLength })
      });
      fields.push({
        id,
        label,
        ...(cleanDescription === undefined ? {} : { description: cleanDescription }),
        required: isRequired,
        kind: "text",
        ...(defaultValue === undefined ? {} : { defaultValue: clampSafeText(defaultValue, 1_024) }),
        multiline: false
      });
      continue;
    }

    if (prop["type"] === "number" || prop["type"] === "integer") {
      const minimum = prop["minimum"] !== undefined ? finiteNumber(prop["minimum"]) : undefined;
      const maximum = prop["maximum"] !== undefined ? finiteNumber(prop["maximum"]) : undefined;
      if ((prop["minimum"] !== undefined && minimum === undefined) || (prop["maximum"] !== undefined && maximum === undefined)) {
        return null;
      }
      if (minimum !== undefined && maximum !== undefined && minimum > maximum) return null;
      const numericDefault = finiteNumber(prop["default"]);
      specs.push({
        kind: prop["type"],
        id,
        required: isRequired,
        ...(minimum === undefined ? {} : { minimum }),
        ...(maximum === undefined ? {} : { maximum })
      });
      fields.push({
        id,
        label,
        ...(cleanDescription === undefined ? {} : { description: cleanDescription }),
        required: isRequired,
        kind: "text",
        ...(numericDefault === undefined ? {} : { defaultValue: String(numericDefault) }),
        multiline: false
      });
      continue;
    }

    return null;
  }

  const title = fields.length === 1 ? fields[0]!.label : clampSafeText(asNonEmptyString(params["title"]) ?? cleanMessage ?? "Question", 512);
  const prompt = cleanMessage ?? (fields.length === 1 ? (fields[0]!.description ?? fields[0]!.label) : "Please answer the task engine's questions.");

  return { title, prompt, fields, specs };
}

function matchChoice(options: readonly AcpElicitationChoice[], answer: string): AcpElicitationChoice | undefined {
  return options.find((opt) => opt.value === answer) ?? options.find((opt) => opt.label === answer);
}

function parseMultiTextAnswer(answer: string): string[] {
  const trimmed = answer.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item): item is string => typeof item === "string")) {
        return parsed.map((item) => item.trim()).filter(Boolean);
      }
    } catch {
      // Fall back to treating non-JSON bracket text as a literal answer.
    }
  }
  return [trimmed];
}

function extractTextValue(answer: InteractionQuestionAnswer | undefined): string {
  if (answer === undefined) return "";
  if (answer.kind === "text") return answer.value.trim();
  if (answer.kind === "boolean") return answer.value ? "true" : "false";
  if (answer.kind === "single") {
    return answer.selection.kind === "choice" ? answer.selection.choiceId.trim() : answer.selection.text.trim();
  }
  return answer.choiceIds.join(", ").trim();
}

export function encodeAcpElicitationResponse(
  form: AcpElicitationForm,
  decision: InteractionDecision
): AcpElicitationResult {
  if (decision.kind === "cancelled" && decision.questionDenial) return { action: "decline" };
  if (decision.kind !== "question") {
    return { action: "cancel" };
  }
  if (Object.keys(decision.answers).length === 0) {
    return { action: "decline" };
  }

  const content: Record<string, AcpElicitationValue> = {};
  for (const field of form.specs) {
    const answer = decision.answers[field.id];
    if (answer === undefined) {
      if (field.required) return { action: "decline" };
      continue;
    }

    switch (field.kind) {
      case "single": {
        if (answer.kind === "single") {
          if (answer.selection.kind === "choice") {
            const matched = matchChoice(field.options, answer.selection.choiceId.trim());
            if (!matched) return { action: "decline" };
            content[field.id] = matched.value;
          } else {
            const customText = answer.selection.text.trim();
            if (!customText) {
              if (field.required) return { action: "decline" };
              continue;
            }
            const matched = matchChoice(field.options, customText);
            if (matched) {
              content[field.id] = matched.value;
            } else if (field.writeInKey !== undefined && !field.required) {
              content[field.writeInKey] = customText;
            } else {
              return { action: "decline" };
            }
          }
          break;
        }
        const trimmed = extractTextValue(answer);
        if (!trimmed) {
          if (field.required) return { action: "decline" };
          continue;
        }
        const matched = matchChoice(field.options, trimmed);
        if (matched) {
          content[field.id] = matched.value;
        } else if (field.writeInKey !== undefined && !field.required) {
          content[field.writeInKey] = trimmed;
        } else {
          return { action: "decline" };
        }
        break;
      }

      case "multi": {
        const selected: string[] = [];
        const custom: string[] = [];
        if (answer.kind === "multiple") {
          for (const choiceId of answer.choiceIds) {
            const trimmed = choiceId.trim();
            if (!trimmed) continue;
            const matched = matchChoice(field.options, trimmed);
            if (matched) {
              if (!selected.includes(matched.value)) selected.push(matched.value);
            } else {
              custom.push(trimmed);
            }
          }
          const otherText = answer.otherText?.trim();
          if (otherText) custom.push(otherText);
        } else {
          for (const part of parseMultiTextAnswer(extractTextValue(answer))) {
            const matched = matchChoice(field.options, part);
            if (matched) {
              if (!selected.includes(matched.value)) selected.push(matched.value);
            } else {
              custom.push(part);
            }
          }
        }
        if (custom.length > 0) {
          if (field.writeInKey !== undefined) content[field.writeInKey] = custom.join("\n");
          else return { action: "decline" };
        }
        if (selected.length > 0) {
          if (field.minItems !== undefined && selected.length < field.minItems) return { action: "decline" };
          if (field.maxItems !== undefined && selected.length > field.maxItems) return { action: "decline" };
          content[field.id] = selected;
        } else if (field.required) {
          return { action: "decline" };
        }
        break;
      }

      case "boolean": {
        if (answer.kind === "boolean") {
          content[field.id] = answer.value;
          break;
        }
        const lower = extractTextValue(answer).toLowerCase();
        if (!lower) {
          if (field.required) return { action: "decline" };
          continue;
        }
        if (lower === "true" || lower === "yes") content[field.id] = true;
        else if (lower === "false" || lower === "no") content[field.id] = false;
        else return { action: "decline" };
        break;
      }

      case "string": {
        const trimmed = extractTextValue(answer);
        if (!trimmed) {
          if (field.required) return { action: "decline" };
          continue;
        }
        const length = Array.from(trimmed).length;
        if (field.minLength !== undefined && length < field.minLength) return { action: "decline" };
        if (field.maxLength !== undefined && length > field.maxLength) return { action: "decline" };
        content[field.id] = trimmed;
        break;
      }

      case "number":
      case "integer": {
        const trimmed = extractTextValue(answer);
        if (!trimmed) {
          if (field.required) return { action: "decline" };
          continue;
        }
        const numeric = Number(trimmed);
        if (!Number.isFinite(numeric)) return { action: "decline" };
        if (field.kind === "integer" && !Number.isInteger(numeric)) return { action: "decline" };
        if (field.minimum !== undefined && numeric < field.minimum) return { action: "decline" };
        if (field.maximum !== undefined && numeric > field.maximum) return { action: "decline" };
        content[field.id] = numeric;
        break;
      }
    }
  }

  if (Object.keys(content).length === 0) return { action: "decline" };
  return { action: "accept", content };
}
