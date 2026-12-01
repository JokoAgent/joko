import { expect, it } from "vitest";
import { applyLocalCatalogOverrides, type LocalCatalogModel } from "./local-catalog-overrides.js";

const model = (id: string, name: string): LocalCatalogModel => ({ id, name, aliases: [], modelRef: `public/${id}`,
  variants: [{ libraryName: `${id}:standard`, minUnifiedMemoryGb: 8, sizeBytes: 2 * 1024 ** 3 }],
  llamacpp: [{ repo: `Owner/${id}`, file: `${id}.Q4.gguf`, quantization: "Q4", sizeBytes: 50, verifiedAt: "2026-09-25" }] });

it("applies removals, sparse patches, complete replacements and additions in registry order while retaining each real package", () => {
  const first = model("first", "First"), second = model("second", "Second"), added = model("added", "Added");
  const refs = new Set([first.modelRef!, second.modelRef!, added.modelRef!]);
  const replaced = { ...second, name: "Replacement", variants: [{ ...second.variants[0]!, libraryName: "second:replacement" }] };
  const edited = { aliases: ["home"], llamacpp: [] };
  expect(applyLocalCatalogOverrides([first, second], ["second"], { removedIds: ["second"], patches: { first: edited },
    additions: [replaced, added], featuredIds: ["added", "first"] }, refs)).toEqual({
    models: [{ ...first, ...edited }, replaced, added], featuredIds: ["added", "first"] });
  const invalidDate = { ...added, llamacpp: [{ ...added.llamacpp![0]!, verifiedAt: "2026-02-31" }] };
  const conflicting = { ...added, variants: first.variants };
  const invalidApple = { ...added, variants: [{ ...added.variants[0]!, libraryName: "added:mlx" }] };
  const unknownRef = { ...added, modelRef: "missing" };
  for (const bad of [invalidDate, conflicting, invalidApple, unknownRef,
    { ...added, runtimeProfile: "qwen-xhigh" as const }, { ...added, llamacpp: [{ ...added.llamacpp![0]!, file: "../other.gguf" }] }]) {
    expect(applyLocalCatalogOverrides([first, second], ["second"], { patches: { first: { id: "ignored", name: "User label" } },
      additions: [bad], featuredIds: ["added"] }, refs)).toEqual({ models: [{ ...first, name: "User label" }, second], featuredIds: ["second"] });
  }
});
