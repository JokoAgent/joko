import { expect, it } from "vitest";
import { partnerPackageOpening, partnerPackageOpeningText } from "./partner-package-opening.js";

const native = { packageId: "engineering", packageVersion: "0.1.0", packageHash: "a".repeat(64), description: "Engineering", avatarPreset: "mint-crane" as const, locale: "en",
  opening: { welcome: "Hello. What should we review?", capabilities: ["Code", "Evidence", "Delivery"], starterOptions: ["Review code", "Check evidence", "Plan delivery"] } };

it.each([
  ["Hello. What should we review?", "Hello."],
  ["你好！\n今天要做什么？", "你好！"],
  ["  Hello. I can help! Where do we start?  ", "Hello. I can help!"],
  ["What should we review?", "What should we review?"],
  ["Hello. Let's review.", "Hello. Let's review."]
])("retains the authored package greeting and choices for %s", (welcome, greeting) => {
  const opening = partnerPackageOpening({ ...native, opening: { ...native.opening, welcome } });
  expect(opening).toEqual({ greeting, starterOptions: native.opening.starterOptions });
  expect(partnerPackageOpeningText(opening)).toBe(greeting + "\n\n- Review code\n- Check evidence\n- Plan delivery");
});

it("keeps a standalone authored greeting without an empty list", () => {
  const opening = partnerPackageOpening({ ...native, opening: { welcome: "Hello!", capabilities: native.opening.capabilities } });
  expect(opening).toEqual({ greeting: "Hello!", starterOptions: [] });
  expect(partnerPackageOpeningText(opening)).toBe("Hello!");
});
