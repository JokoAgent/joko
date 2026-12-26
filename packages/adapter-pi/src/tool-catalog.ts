import type {
  BackendToolDescriptor,
  DynamicInputField,
  DynamicInputFieldConstraints,
  DynamicInputFieldType,
  DynamicInputSchema
} from "@joko/core";

import { piError } from "./errors.js";

interface PiToolDefinitionShape {
  readonly name?: unknown;
  readonly label?: unknown;
  readonly description?: unknown;
  readonly parameters?: unknown;
}

interface BuiltInFactory {
  readonly exportName:
    | "createReadToolDefinition"
    | "createBashToolDefinition"
    | "createEditToolDefinition"
    | "createWriteToolDefinition"
    | "createGrepToolDefinition"
    | "createFindToolDefinition"
    | "createLsToolDefinition";
  readonly expectedName: string;
  readonly requiresPermission: boolean;
  readonly streamingUpdates: boolean;
}

const BUILTIN_FACTORIES: readonly BuiltInFactory[] = [
  { exportName: "createReadToolDefinition", expectedName: "read", requiresPermission: false, streamingUpdates: false },
  { exportName: "createBashToolDefinition", expectedName: "bash", requiresPermission: true, streamingUpdates: true },
  { exportName: "createEditToolDefinition", expectedName: "edit", requiresPermission: true, streamingUpdates: false },
  { exportName: "createWriteToolDefinition", expectedName: "write", requiresPermission: true, streamingUpdates: false },
  { exportName: "createGrepToolDefinition", expectedName: "grep", requiresPermission: false, streamingUpdates: false },
  { exportName: "createFindToolDefinition", expectedName: "find", requiresPermission: false, streamingUpdates: false },
  { exportName: "createLsToolDefinition", expectedName: "ls", requiresPermission: false, streamingUpdates: false }
];

export const DEFAULT_PI_BUILTIN_TOOLS = ["read", "bash", "edit", "write"] as const;
const DEFAULT_ENABLED_TOOLS = new Set<string>(DEFAULT_PI_BUILTIN_TOOLS);
const TOOL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SECRET_FIELD = /(?:secret|password|token|credential|api[_-]?key)/iu;

type SchemaTraversalTask =
  | {
      readonly kind: "object";
      readonly schema: Readonly<Record<string, unknown>>;
      readonly prefix: string;
      readonly identity?: Readonly<Record<string, unknown>>;
      readonly validateOnly?: boolean;
    }
  | {
      readonly kind: "property";
      readonly name: string;
      readonly rawProperty: unknown;
      readonly prefix: string;
      readonly required: ReadonlySet<string>;
      readonly validateOnly?: boolean;
    }
  | {
      readonly kind: "array";
      readonly schema: Readonly<Record<string, unknown>>;
      readonly path: string;
      readonly identity?: Readonly<Record<string, unknown>>;
      readonly validateOnly?: boolean;
    }
  | {
      readonly kind: "array_item";
      readonly item: Readonly<Record<string, unknown>>;
      readonly path: string;
      readonly validateOnly?: boolean;
    }
  | {
      readonly kind: "union";
      readonly schema: Readonly<Record<string, unknown>>;
      readonly path: string;
      readonly keyword: "anyOf" | "oneOf";
    }
  | {
      readonly kind: "leave";
      readonly schema: Readonly<Record<string, unknown>>;
    };

/**
 * Enumerates definitions from the installed Pi package instead of copying a
 * release-specific schema into Joko. Pi types are consumed only through a
 * narrow structural boundary and never escape into @joko/core.
 */
export async function loadPiBuiltInToolCatalog(input: {
  readonly cwd: string;
  readonly enabledToolNames?: readonly string[];
}): Promise<readonly BackendToolDescriptor[]> {
  const runtime = await import("@earendil-works/pi-coding-agent") as Readonly<Record<string, unknown>>;
  const enabled = input.enabledToolNames === undefined
    ? DEFAULT_ENABLED_TOOLS
    : new Set(input.enabledToolNames);
  const tools: BackendToolDescriptor[] = [];
  const seen = new Set<string>();

  for (const metadata of BUILTIN_FACTORIES) {
    const candidate = runtime[metadata.exportName];
    if (typeof candidate !== "function") {
      throw catalogError(`Installed Pi does not export ${metadata.exportName}.`);
    }
    let raw: unknown;
    try {
      raw = candidate(input.cwd);
    } catch (error) {
      throw catalogError(`Installed Pi failed to construct its ${metadata.expectedName} tool definition.`, error);
    }
    const definition = toolDefinition(raw, metadata.exportName);
    const name = safeToolId(definition.name, `${metadata.exportName}.name`);
    if (name !== metadata.expectedName) {
      throw catalogError(`Installed Pi returned a mismatched ${metadata.exportName} tool identity.`);
    }
    if (seen.has(name)) throw catalogError(`Installed Pi returned duplicate built-in tool '${name}'.`);
    seen.add(name);
    tools.push({
      toolId: name,
      name,
      displayName: displayText(definition.label, name, `${name}.label`),
      description: requiredText(definition.description, `${name}.description`, 16_384),
      inputSchema: projectPiInputSchema(definition.parameters, name),
      // Pi exposes schemas and execution functions, but no fixed permission
      // flag. These hints apply Joko's host risk classifier: filesystem reads
      // are normally safe, while command execution and mutation are gated.
      requiresPermission: metadata.requiresPermission,
      streamingUpdates: metadata.streamingUpdates,
      enabled: enabled.has(name)
    });
  }
  return tools;
}

export function projectPiInputSchema(raw: unknown, toolName: string): DynamicInputSchema {
  const schema = record(raw, `${toolName}.parameters`);
  if (schema["type"] !== "object") throw catalogError(`Pi tool '${toolName}' parameters must be an object schema.`);
  const fields: DynamicInputField[] = [];
  const active = new Set<Readonly<Record<string, unknown>>>();
  const tasks: SchemaTraversalTask[] = [{ kind: "object", schema, prefix: "" }];
  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if (task.kind === "leave") {
      active.delete(task.schema);
      continue;
    }
    if (task.kind === "union") {
      enterSchema(task.schema, active);
      tasks.push({ kind: "leave", schema: task.schema });
      const branches = task.schema[task.keyword] as readonly unknown[];
      for (let index = branches.length - 1; index >= 0; index -= 1) {
        const branch = record(branches[index], `${task.path}.${task.keyword}[${index}]`);
        const type = directSchemaFieldType(branch);
        projectSchemaField(branch, task.path, type ?? "unknown", false, humanize(task.path), false);
        if (type === "object") tasks.push({ kind: "object", schema: branch, prefix: task.path, validateOnly: true });
        if (type === "array") tasks.push({ kind: "array", schema: branch, path: task.path, validateOnly: true });
      }
      continue;
    }
    if (task.kind === "object") {
      const identity = task.identity ?? task.schema;
      enterSchema(identity, active);
      tasks.push({ kind: "leave", schema: identity });
      const properties = task.schema["properties"] === undefined
        ? {}
        : record(task.schema["properties"], `${task.prefix || "parameters"}.properties`);
      const required = new Set(Array.isArray(task.schema["required"])
        ? task.schema["required"].map((value) => schemaText(value, "schema.required"))
        : []);
      const entries = Object.entries(properties).sort(([left], [right]) => left.localeCompare(right, "en"));
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const [name, rawProperty] = entries[index]!;
        tasks.push({ kind: "property", name, rawProperty, prefix: task.prefix, required, validateOnly: task.validateOnly });
      }
      continue;
    }
    if (task.kind === "array") {
      const identity = task.identity ?? task.schema;
      enterSchema(identity, active);
      tasks.push({ kind: "leave", schema: identity });
      const rawItems = task.schema["items"];
      if (rawItems !== undefined) {
        tasks.push({
          kind: "array_item",
          item: record(rawItems, `${task.path}.items`),
          path: task.path,
          validateOnly: task.validateOnly
        });
      }
      continue;
    }
    if (task.kind === "property") {
      const property = record(task.rawProperty, `${task.prefix}${task.name}`);
      const path = task.prefix === "" ? task.name : `${task.prefix}.${task.name}`;
      const projected = projectFieldSchema(property, path);
      const type = projected.type;
      const field = projectSchemaField(
        projected.schema,
        path,
        type,
        task.required.has(task.name),
        humanize(task.name),
        SECRET_FIELD.test(task.name)
      );
      if (!task.validateOnly) fields.push(field);
      // Nullable projection merges metadata into a fresh object. The traversal
      // fence must retain the original schema occurrence for cycle detection.
      if (type === "object") tasks.push({ kind: "object", schema: projected.schema, identity: property, prefix: path, validateOnly: task.validateOnly });
      if (type === "array") tasks.push({ kind: "array", schema: projected.schema, identity: property, path, validateOnly: task.validateOnly });
      if (type === "unknown") for (const keyword of ["anyOf", "oneOf"] as const) {
        if (Array.isArray(property[keyword])) tasks.push({ kind: "union", schema: property, path, keyword });
      }
      continue;
    }

    const itemPath = `${task.path}[]`;
    const projected = projectFieldSchema(task.item, itemPath);
    const type = projected.type;
    const field = projectSchemaField(
      projected.schema,
      itemPath,
      type,
      true,
      `${humanize(task.path.split(".").at(-1) ?? task.path)} item`,
      SECRET_FIELD.test(task.path)
    );
    if (!task.validateOnly) fields.push(field);
    if (type === "object") tasks.push({ kind: "object", schema: projected.schema, identity: task.item, prefix: itemPath, validateOnly: task.validateOnly });
    if (type === "array") tasks.push({ kind: "array", schema: projected.schema, identity: task.item, path: itemPath, validateOnly: task.validateOnly });
    if (type === "unknown") for (const keyword of ["anyOf", "oneOf"] as const) {
      if (Array.isArray(task.item[keyword])) tasks.push({ kind: "union", schema: task.item, path: itemPath, keyword });
    }
  }
  return {
    fields,
    allowsAdditionalFields: schema["additionalProperties"] !== false
  };
}

function enterSchema(
  schema: Readonly<Record<string, unknown>>,
  active: Set<Readonly<Record<string, unknown>>>
): void {
  if (active.has(schema)) throw catalogError("Pi tool input schema contains a cyclic object graph.");
  active.add(schema);
}

function projectSchemaField(
  schema: Readonly<Record<string, unknown>>,
  path: string,
  type: DynamicInputFieldType,
  required: boolean,
  fallbackTitle: string,
  secretName: boolean
): DynamicInputField {
  const constraints = fieldConstraints(schema, type, path);
  return {
    fieldPath: path,
    title: schemaDisplayText(schema["title"], fallbackTitle, `${path}.title`),
    description: optionalSchemaText(schema["description"], `${path}.description`) ?? "",
    type,
    required,
    secret: schema["writeOnly"] === true || secretName,
    enumValues: stringEnum(schema, path),
    ...(constraints === undefined ? {} : { constraints })
  };
}

function fieldConstraints(
  schema: Readonly<Record<string, unknown>>,
  type: DynamicInputFieldType,
  fieldPath: string
): DynamicInputFieldConstraints | undefined {
  const minimumLength = optionalUInt32(schema["minLength"], `${fieldPath}.minLength`);
  const maximumLength = optionalUInt32(schema["maxLength"], `${fieldPath}.maxLength`);
  if (minimumLength !== undefined && maximumLength !== undefined && minimumLength > maximumLength) {
    throw catalogError(`Pi tool field '${fieldPath}' has inverted length constraints.`);
  }
  const minimumNumber = optionalFiniteNumber(schema["minimum"], `${fieldPath}.minimum`);
  const maximumNumber = optionalFiniteNumber(schema["maximum"], `${fieldPath}.maximum`);
  if (minimumNumber !== undefined && maximumNumber !== undefined && minimumNumber > maximumNumber) {
    throw catalogError(`Pi tool field '${fieldPath}' has inverted numeric constraints.`);
  }
  const pattern = optionalSchemaText(schema["pattern"], `${fieldPath}.pattern`);
  const value: DynamicInputFieldConstraints = {
    ...(minimumLength === undefined ? {} : { minimumLength }),
    ...(maximumLength === undefined ? {} : { maximumLength }),
    ...(minimumNumber === undefined ? {} : { minimumNumber }),
    ...(maximumNumber === undefined ? {} : { maximumNumber }),
    ...(pattern === undefined ? {} : { pattern }),
    ...(type === "array" ? { itemFieldPath: `${fieldPath}[]` } : {})
  };
  return Object.keys(value).length === 0 ? undefined : value;
}

function projectFieldSchema(
  schema: Readonly<Record<string, unknown>>,
  fieldPath: string
): { readonly schema: Readonly<Record<string, unknown>>; readonly type: DynamicInputFieldType } {
  const direct = directSchemaFieldType(schema);
  if (direct !== undefined) return { schema, type: direct };
  for (const keyword of ["anyOf", "oneOf"] as const) {
    if (schema[keyword] === undefined) continue;
    if (literalStringUnion(schema[keyword], fieldPath, keyword) !== undefined) return { schema, type: "string" };
    const nullable = nullableUnionSchema(schema, fieldPath, keyword);
    if (nullable !== undefined) return nullable;
    const unionType = unionFieldType(schema[keyword], fieldPath, keyword);
    if (unionType !== undefined) return { schema, type: unionType };
  }
  throw catalogError(`Pi tool field '${fieldPath}' uses an unsupported schema type.`);
}

function directSchemaFieldType(schema: Readonly<Record<string, unknown>>): DynamicInputFieldType | undefined {
  if (schema["contentEncoding"] === "base64") return "blob";
  const value = schema["type"];
  if (value === "string" || value === "number" || value === "integer" || value === "boolean" || value === "object" || value === "array") {
    return value;
  }
  // Scalar literals and string enums can declare their values without type.
  // Only infer a display type. The original schema still governs invocation.
  if (value === undefined) {
    const literal = schema["const"];
    if (typeof literal === "string") return "string";
    if (typeof literal === "boolean") return "boolean";
    if (typeof literal === "number" && Number.isFinite(literal)) return Number.isInteger(literal) ? "integer" : "number";
    const choices = schema["enum"];
    if (Array.isArray(choices) && choices.length > 0 && choices.every(choice => typeof choice === "string")) return "string";
  }
  return undefined;
}

function nullableUnionSchema(
  schema: Readonly<Record<string, unknown>>,
  fieldPath: string,
  keyword: "anyOf" | "oneOf"
): { readonly schema: Readonly<Record<string, unknown>>; readonly type: DynamicInputFieldType } | undefined {
  const value = schema[keyword];
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const branches = value.map((candidate, index) => record(candidate, `${fieldPath}.${keyword}[${index}]`));
  const concrete = branches.filter((branch) => branch["type"] !== "null");
  if (concrete.length !== 1 || branches.filter((branch) => branch["type"] === "null").length !== 1) return undefined;
  const type = directSchemaFieldType(concrete[0]!);
  if (type === undefined) return undefined;
  return {
    // Parent metadata (for example the union-level description) wins while
    // branch constraints and nested fields remain available to the projection.
    schema: { ...concrete[0], ...schema },
    type
  };
}

function unionFieldType(value: unknown, fieldPath: string, keyword: "anyOf" | "oneOf"): DynamicInputFieldType | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const types = new Set<DynamicInputFieldType | "null">();
  for (const [index, candidate] of value.entries()) {
    const branch = record(candidate, `${fieldPath}.${keyword}[${index}]`);
    const type = branch["type"] === "null" || branch["type"] === undefined && branch["const"] === null
      ? "null" : directSchemaFieldType(branch);
    if (type === undefined) return undefined;
    types.add(type);
  }
  const scalar = [...types][0];
  if (types.size === 1 && (scalar === "string" || scalar === "number" || scalar === "integer" || scalar === "boolean")) return scalar;
  if ([...types].every((type) => type === "number" || type === "integer")) return "number";
  // DynamicInputSchema is a display-safe projection rather than the schema
  // used for invocation. Preserve a valid heterogeneous union without
  // pretending that one branch describes the whole field. Structured branches
  // are validated by the same traversal without inventing unconditional fields.
  return "unknown";
}

function stringEnum(schema: Readonly<Record<string, unknown>>, fieldPath: string): readonly string[] {
  const value = schema["enum"];
  const literalUnion = literalStringUnion(schema["anyOf"], fieldPath, "anyOf")
    ?? literalStringUnion(schema["oneOf"], fieldPath, "oneOf");
  if (literalUnion !== undefined) return literalUnion;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw catalogError(`Pi tool field '${fieldPath}' contains a non-string enum.`);
  }
  return [...new Set(value)];
}

function literalStringUnion(value: unknown, fieldPath: string, keyword: "anyOf" | "oneOf"): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const values: string[] = [];
  for (const [index, candidate] of value.entries()) {
    const branch = record(candidate, `${fieldPath}.${keyword}[${index}]`);
    if (typeof branch["const"] !== "string" || (branch["type"] !== undefined && branch["type"] !== "string")) return undefined;
    values.push(branch["const"]);
  }
  return [...new Set(values)];
}

function toolDefinition(value: unknown, source: string): PiToolDefinitionShape {
  const result = record(value, source);
  return {
    name: result["name"],
    label: result["label"],
    description: result["description"],
    parameters: result["parameters"]
  };
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw catalogError(`Installed Pi returned an invalid ${field} object.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function safeToolId(value: unknown, field: string): string {
  if (typeof value !== "string" || !TOOL_ID.test(value)) throw catalogError(`Installed Pi returned an invalid ${field}.`);
  return value;
}

function requiredText(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > maximum || /[\u0000\u007f]/u.test(value)) {
    throw catalogError(`Installed Pi returned invalid text for ${field}.`);
  }
  return value;
}

function optionalText(value: unknown, field: string, maximum: number): string | undefined {
  return value === undefined ? undefined : requiredText(value, field, maximum);
}

function displayText(value: unknown, fallback: string, field: string): string {
  return value === undefined ? fallback : requiredText(value, field, 256);
}

function schemaDisplayText(value: unknown, fallback: string, field: string): string {
  return value === undefined ? fallback : schemaText(value, field);
}

function optionalSchemaText(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : schemaText(value, field);
}

function schemaText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || /[\u0000\u007f]/u.test(value)) {
    throw catalogError(`Installed Pi returned invalid text for ${field}.`);
  }
  return value;
}

function optionalUInt32(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 0xffff_ffff) {
    throw catalogError(`Installed Pi returned an invalid ${field}.`);
  }
  return value as number;
}

function optionalFiniteNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw catalogError(`Installed Pi returned an invalid ${field}.`);
  return value;
}

function humanize(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .replace(/^./u, (character) => character.toLocaleUpperCase("en"));
}

function catalogError(message: string, cause?: unknown): Error {
  return piError("PI_TOOL_CATALOG_INVALID", message, "provision", {
    ...(cause === undefined ? {} : { cause })
  });
}
