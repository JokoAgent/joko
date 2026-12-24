import { expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => new Set<string>());
vi.mock("pptxgenjs", async original => { loaded.add("pptxgenjs"); return original(); });
vi.mock("jszip", async original => { loaded.add("jszip"); return original(); });
vi.mock("sharp", async original => { loaded.add("sharp"); return original(); });

it("loads presentation writers only for valid slides and the image decoder only for images", async () => {
  const { createPptxBuffer, PPTX_LAYOUT_NAMES } = await import("./index.js");
  expect(PPTX_LAYOUT_NAMES).toContain("section");
  expect([...loaded]).toEqual([]);
  const readImage = vi.fn(async () => Buffer.alloc(0));
  await expect(createPptxBuffer({ slides: [] }, readImage)).rejects.toThrow();
  expect([...loaded]).toEqual([]);
  const result = await createPptxBuffer({ slides: [{ layout: "section", title: "Agenda", notes: "Welcome" }] }, readImage);
  expect(result.slides).toBe(1);
  expect(result.buffer.subarray(0, 2).toString()).toBe("PK");
  expect(loaded).toEqual(new Set(["jszip", "pptxgenjs"]));
  expect(readImage).not.toHaveBeenCalled();
});
