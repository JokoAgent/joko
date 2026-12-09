import { describe, expect, it, vi } from "vitest";
import {
  createMcpJsonSchemaValidator,
  getSharedMcpJsonSchemaValidator,
  resetSharedMcpJsonSchemaValidatorForTests
} from "./mcp-json-schema-validator.js";

describe("mcp-json-schema-validator", () => {
  it("validates Rust schemars signed and unsigned integer formats while preserving ajv-formats", () => {
    const validator = createMcpJsonSchemaValidator();
    const cases = [
      { format: "int8", valid: [-128, 0, 127], invalid: [-129, 128, 1.5] },
      { format: "int16", valid: [-32768, 0, 32767], invalid: [-32769, 32768, 0.25] },
      { format: "int32", valid: [-(2 ** 31), 0, 2 ** 31 - 1], invalid: [-(2 ** 31) - 1, 2 ** 31, 3.14] },
      { format: "int64", valid: [-(2 ** 53), 0, JSON.parse("9223372036854775807") as number], invalid: [1.5] },
      { format: "int", valid: [-(2 ** 63), 0, JSON.parse("9223372036854775807") as number], invalid: [-(2 ** 63) * 2, (2 ** 63) * 2, 1.5] },
      { format: "int128", valid: [-(2 ** 127), 0, 2 ** 127], invalid: [-(2 ** 127) * 2, (2 ** 127) * 2, 1.5] },
      { format: "uint8", valid: [0, 255], invalid: [-1, 256, 1.5] },
      { format: "uint16", valid: [0, 65535], invalid: [-1, 65536, 1.5] },
      { format: "uint32", valid: [0, 4294967295], invalid: [-1, 4294967296, 1.5] },
      { format: "uint64", valid: [0, JSON.parse("18446744073709551615") as number], invalid: [-1, (2 ** 64) * 2, 1.5] },
      { format: "uint", valid: [0, JSON.parse("18446744073709551615") as number], invalid: [-1, (2 ** 64) * 2, 1.5] },
      { format: "uint128", valid: [0, 2 ** 128], invalid: [-1, (2 ** 128) * 2, 1.5] }
    ] as const;

    for (const entry of cases) {
      const check = validator.getValidator({
        type: "object",
        properties: { value: { type: "integer", format: entry.format } },
        required: ["value"],
        additionalProperties: false
      });
      for (const good of entry.valid) {
        expect(check({ value: good }).valid, `${entry.format} should accept ${good}`).toBe(true);
      }
      for (const bad of entry.invalid) {
        expect(check({ value: bad }).valid, `${entry.format} should reject ${bad}`).toBe(false);
      }
    }

    const uriCheck = validator.getValidator({
      type: "object",
      properties: { url: { type: "string", format: "uri" } },
      required: ["url"]
    });
    expect(uriCheck({ url: "https://joko.example/mcp" }).valid).toBe(true);
    expect(uriCheck({ url: "not a uri" }).valid).toBe(false);
  });

  it("reuses canonical cached validators with bounded LRU eviction and isolates $id compilation scopes", () => {
    const onCompile = vi.fn();
    const validator = createMcpJsonSchemaValidator({
      maxCacheEntries: 2,
      maxCacheableSchemaChars: 512,
      onCompile
    });

    const firstA = validator.getValidator({
      type: "object",
      required: ["count"],
      properties: { count: { type: "integer", format: "uint16" } }
    });
    const firstB = validator.getValidator({
      properties: { count: { format: "uint16", type: "integer" } },
      required: ["count"],
      type: "object"
    });
    expect(firstB).toBe(firstA);
    expect(onCompile).toHaveBeenCalledTimes(1);

    validator.getValidator({
      $id: "https://joko.example/schema/tool.json",
      type: "object",
      properties: { count: { type: "integer", format: "uint8" } }
    });
    // Refresh firstA so the $id schema is LRU-evicted next, then recompile a conflicting $id schema cleanly.
    expect(validator.getValidator({
      type: "object",
      required: ["count"],
      properties: { count: { type: "integer", format: "uint16" } }
    })).toBe(firstA);

    const conflictingId = validator.getValidator({
      $id: "https://joko.example/schema/tool.json",
      type: "object",
      properties: { label: { type: "string" } },
      required: ["label"]
    });
    expect(conflictingId({ label: "ok" }).valid).toBe(true);
    expect(onCompile).toHaveBeenCalledTimes(3);

    // Oversized schemas compile without entering or evicting the bounded cache.
    const huge = validator.getValidator({
      type: "object",
      description: "x".repeat(600),
      properties: { flag: { type: "boolean" } }
    });
    expect(huge({ flag: true }).valid).toBe(true);
    expect(validator.getValidator({
      type: "object",
      required: ["count"],
      properties: { count: { type: "integer", format: "uint16" } }
    })).toBe(firstA);

    resetSharedMcpJsonSchemaValidatorForTests();
    const shared = getSharedMcpJsonSchemaValidator();
    expect(getSharedMcpJsonSchemaValidator()).toBe(shared);
  });
});
