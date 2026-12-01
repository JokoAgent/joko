import { expect, it } from "vitest";
import { parseLocalCatalogSection, portableLocalCatalogSection } from "./local-model-catalog-validation.js";

it("keeps local catalog facts and quarantines an unsupported section while exposing valid siblings to native listing", () => {
  const variant = { libraryName: "lab/model:q4", sizeBytes: 4 * 1024 ** 3, minUnifiedMemoryGb: 8 };
  const model = { id: "local", name: "Local", aliases: [], variants: [variant],
    llamacpp: [{ repo: "lab/Model-GGUF", file: "q4/model.Q4.gguf", quantization: "Q4", sizeBytes: 198_304, verifiedAt: "2026-09-25" }],
    evidence: [{ url: "https://example.test/measurement", verifiedAt: "2026-09-25", status: "pending" }] };
  const explicit = { featuredIds: ["local"], removedIds: [], patches: { local: { llamacpp: [] } }, additions: [model] };
  expect(parseLocalCatalogSection(explicit)).toEqual({ valid: true, values: explicit });
  const parsed = parseLocalCatalogSection(explicit).values!;
  const portable = portableLocalCatalogSection(parsed);
  expect(portable.partial).toBe(true);
  expect(portable.values?.additions?.[0]?.evidence).toBeUndefined();
  expect(portable.values?.additions?.[0]?.variants).toEqual([variant]);
  expect(portableLocalCatalogSection({ additions: [{ ...parsed.additions![0]!, runtimeProfile: "qwen-xhigh" }] })).toEqual({ partial: true });
  expect(portableLocalCatalogSection({ additions: [{ ...parsed.additions![0]!, modelRef: "missing/public-id" }] })).toEqual({ partial: true });
  expect(portableLocalCatalogSection({ additions: [{ ...parsed.additions![0]!, modelRef: "xd/auto" }] })).toEqual({ partial: true });
  const withInvalid = { ...explicit, additions: [...explicit.additions, { ...model, id: "bad", variants: [{ ...variant, libraryName: "-bad:q4" }] }] };
  expect(parseLocalCatalogSection(withInvalid)).toEqual({ valid: false, values: explicit });
  expect(parseLocalCatalogSection({ ...explicit, endpoint: "https://somewhere.test" })).toEqual({ valid: false });
  for (const extra of [{ argv: ["arbitrary"] }, { evidence: [{ ...model.evidence[0]!, url: "https://name:secret@example.test" }] },
    { llamacpp: [{ ...model.llamacpp[0]!, file: "../elsewhere.gguf" }] }]) {
    expect(parseLocalCatalogSection({ ...explicit, additions: [{ ...model, ...extra }] })).toMatchObject({
      valid: false, values: { featuredIds: ["local"], additions: [] }
    });
  }
});
