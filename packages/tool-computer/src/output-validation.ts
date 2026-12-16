import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/index.js";

const MIN_INT8 = -(2 ** 7);
const MAX_INT8 = 2 ** 7 - 1;
const MIN_INT16 = -(2 ** 15);
const MAX_INT16 = 2 ** 15 - 1;
const MIN_INT32 = -(2 ** 31);
const MAX_INT32 = 2 ** 31 - 1;
const MIN_INT64 = -(2 ** 63);
const MAX_INT64_IEEE754 = 2 ** 63;
const MIN_INT128 = -(2 ** 127);
const MAX_INT128_IEEE754 = 2 ** 127;
const MAX_UINT8 = 2 ** 8 - 1;
const MAX_UINT16 = 2 ** 16 - 1;
const MAX_UINT32 = 2 ** 32 - 1;
const MAX_UINT64_IEEE754 = 2 ** 64;
const MAX_UINT128_IEEE754 = 2 ** 128;

const NUMERIC_FORMATS: Readonly<Record<string, { readonly type: "number"; readonly validate: (value: number) => boolean }>> = {
  int8: { type: "number", validate: (value) => Number.isInteger(value) && value >= MIN_INT8 && value <= MAX_INT8 },
  int16: { type: "number", validate: (value) => Number.isInteger(value) && value >= MIN_INT16 && value <= MAX_INT16 },
  int32: { type: "number", validate: (value) => Number.isInteger(value) && value >= MIN_INT32 && value <= MAX_INT32 },
  int64: { type: "number", validate: (value) => Number.isInteger(value) && value >= MIN_INT64 && value <= MAX_INT64_IEEE754 },
  int: { type: "number", validate: (value) => Number.isInteger(value) && value >= MIN_INT64 && value <= MAX_INT64_IEEE754 },
  int128: { type: "number", validate: (value) => Number.isInteger(value) && value >= MIN_INT128 && value <= MAX_INT128_IEEE754 },
  uint8: { type: "number", validate: (value) => Number.isInteger(value) && value >= 0 && value <= MAX_UINT8 },
  uint16: { type: "number", validate: (value) => Number.isInteger(value) && value >= 0 && value <= MAX_UINT16 },
  uint32: { type: "number", validate: (value) => Number.isInteger(value) && value >= 0 && value <= MAX_UINT32 },
  uint64: { type: "number", validate: (value) => Number.isInteger(value) && value >= 0 && value <= MAX_UINT64_IEEE754 },
  uint: { type: "number", validate: (value) => Number.isInteger(value) && value >= 0 && value <= MAX_UINT64_IEEE754 },
  uint128: { type: "number", validate: (value) => Number.isInteger(value) && value >= 0 && value <= MAX_UINT128_IEEE754 }
};

export class ComputerOutputSchemaError extends Error {
  readonly code = "DRIVER_OUTPUT_SCHEMA_MISMATCH" as const;

  constructor(
    message: string,
    readonly outcomeUnknown: boolean
  ) {
    super(message);
    this.name = "ComputerOutputSchemaError";
  }
}

let sharedValidator: AjvJsonSchemaValidator | undefined;
const compiledValidators = new WeakMap<object, JsonSchemaValidator<unknown>>();

function getSharedComputerOutputValidator(): AjvJsonSchemaValidator {
  if (sharedValidator !== undefined) return sharedValidator;
  const provider = new AjvJsonSchemaValidator();
  const ajv = (provider as unknown as {
    _ajv?: { formats?: Record<string, unknown>; addFormat?: (name: string, def: unknown) => void };
  })._ajv;
  if (ajv?.addFormat !== undefined) {
    for (const [name, format] of Object.entries(NUMERIC_FORMATS)) {
      if (ajv.formats !== undefined && Object.prototype.hasOwnProperty.call(ajv.formats, name)) continue;
      try {
        ajv.addFormat(name, format);
      } catch {
        // Ignore duplicate format registration from upstream validator configuration.
      }
    }
  }
  sharedValidator = provider;
  return provider;
}

export function getComputerOutputValidator(
  outputSchema: Readonly<Record<string, unknown>>
): JsonSchemaValidator<unknown> {
  const existing = compiledValidators.get(outputSchema);
  if (existing !== undefined) return existing;
  const validator = getSharedComputerOutputValidator().getValidator(outputSchema as JsonSchemaType);
  compiledValidators.set(outputSchema, validator);
  return validator;
}

export function validateComputerDriverOutput(
  toolName: string,
  outputSchema: Readonly<Record<string, unknown>> | undefined,
  result: { readonly isError?: boolean; readonly structuredContent?: Readonly<Record<string, unknown>> },
  readOnly: boolean
): void {
  if (outputSchema === undefined || result.isError === true) return;
  if (result.structuredContent === undefined) {
    throw new ComputerOutputSchemaError(
      `Driver tool ${toolName} declares an outputSchema but did not return structuredContent.`,
      !readOnly
    );
  }
  const validator = getComputerOutputValidator(outputSchema);
  const validation = validator(result.structuredContent);
  if (!validation.valid) {
    throw new ComputerOutputSchemaError(
      `Driver tool ${toolName} structuredContent does not match outputSchema: ${validation.errorMessage ?? "schema validation failed"}`,
      !readOnly
    );
  }
}
