import { expect, it } from "vitest";
import { modelWindowWarning, contextBudgetOptions, formatWorkingContextPresetTokens, reconcileContextBreakdownForAccount } from "./session-context-budget.js";

it("keeps exact 25/50/100-percent tiers for full defaults and balanced midpoints for lowered defaults", () => {
  expect(contextBudgetOptions({ defaultWindow: 1_000_000, maximumWindow: 1_000_000 })).toEqual([
    { tokens: 250_000, isDefault: false }, { tokens: 500_000, isDefault: false }, { tokens: 1_000_000, isDefault: true }
  ]);
  // Claude 400K / 1M -> balanced 400K / 700K / 1M
  expect(contextBudgetOptions({ defaultWindow: 400_000, maximumWindow: 1_000_000 })).toEqual([
    { tokens: 400_000, isDefault: true }, { tokens: 700_000, isDefault: false }, { tokens: 1_000_000, isDefault: false }
  ]);
  // GPT 272K / 1.05M -> unchanged 272K / 525K / 1.05M
  expect(contextBudgetOptions({ defaultWindow: 272_000, maximumWindow: 1_050_000 })).toEqual([
    { tokens: 272_000, isDefault: true }, { tokens: 525_000, isDefault: false }, { tokens: 1_050_000, isDefault: false }
  ]);
  // Claude 400K / 800K -> 400K / 600K / 800K
  expect(contextBudgetOptions({ defaultWindow: 400_000, maximumWindow: 800_000 })).toEqual([
    { tokens: 400_000, isDefault: true }, { tokens: 600_000, isDefault: false }, { tokens: 800_000, isDefault: false }
  ]);
  // Narrow ceiling 400K / 600K -> omit midpoint
  expect(contextBudgetOptions({ defaultWindow: 400_000, maximumWindow: 600_000 })).toEqual([
    { tokens: 400_000, isDefault: true }, { tokens: 600_000, isDefault: false }
  ]);
  // Codex 500K / 1M -> 500K / 750K / 1M
  expect(contextBudgetOptions({ defaultWindow: 500_000, maximumWindow: 1_000_000 })).toEqual([
    { tokens: 500_000, isDefault: true }, { tokens: 750_000, isDefault: false }, { tokens: 1_000_000, isDefault: false }
  ]);
  expect(contextBudgetOptions({ defaultWindow: 272_000 })).toEqual([{ tokens: 272_000, isDefault: true }]);
  expect(contextBudgetOptions({ defaultWindow: 1_000_000, maximumWindow: 1_000_000, modelLimit: 600_000 })).toEqual([
    { tokens: 300_000, isDefault: false }, { tokens: 600_000, isDefault: true }
  ]);
  expect(contextBudgetOptions({ defaultWindow: 800_001, maximumWindow: 800_001 })[0]?.tokens).toBe(200_000);
});

it("formats preset token counts cleanly without losing GPT 1.05M precision", () => {
  expect(formatWorkingContextPresetTokens(400_000)).toBe("400K");
  expect(formatWorkingContextPresetTokens(700_000)).toBe("700K");
  expect(formatWorkingContextPresetTokens(1_000_000)).toBe("1M");
  expect(formatWorkingContextPresetTokens(272_000)).toBe("272K");
  expect(formatWorkingContextPresetTokens(525_000)).toBe("525K");
  expect(formatWorkingContextPresetTokens(1_050_000)).toBe("1.05M");
});

it("clears context breakdown projections whenever session or account fingerprint changes", () => {
  const breakdown = { sessionId: "session-1", accountFingerprint: "fp-account-a", totalBasisTokens: 12_000 };
  expect(reconcileContextBreakdownForAccount(breakdown, "session-1", "fp-account-a")).toBe(breakdown);
  expect(reconcileContextBreakdownForAccount(breakdown, "session-1", "fp-account-b")).toBeUndefined();
  expect(reconcileContextBreakdownForAccount(breakdown, "session-2", "fp-account-a")).toBeUndefined();
  expect(reconcileContextBreakdownForAccount(breakdown, "session-1", "")).toBeUndefined();
  expect(reconcileContextBreakdownForAccount({ sessionId: "session-1", accountFingerprint: "" }, "session-1", "fp-account-a")).toBeUndefined();
});

it("warns before shrinking the working window at exact utilization thresholds without using rounded percentages", () => {
  const target = { backendId: "pi", providerId: "account-b", modelId: "same", ownerWorkingContextTokens: 10_000n };
  const current = { ...target, providerId: "account-a", contextWindow: 20_000n, usedTokens: 7_000 };
  expect(modelWindowWarning({ ...current, usedTokens: 6_999 }, target)).toBeUndefined();
  expect(modelWindowWarning(current, target)).toEqual({ percent: 70, rebuild: false });
  expect(modelWindowWarning({ ...current, usedTokens: 8_999n }, target)).toEqual({ percent: 90, rebuild: false });
  expect(modelWindowWarning({ ...current, usedTokens: 9_000 }, target)).toEqual({ percent: 90, rebuild: true });
  expect(modelWindowWarning({ ...current, usedTokens: 11_000n }, target)).toEqual({ percent: 110, rebuild: true });
  expect(modelWindowWarning(current, { ...target, providerId: current.providerId })).toBeUndefined();
  expect(modelWindowWarning(current, { ...target, backendId: "other-pi" })).toBeUndefined();
  expect(modelWindowWarning({ ...current, contextWindow: 10_000n }, target)).toBeUndefined();
  for (const limit of [undefined, 0, -1, 0.7, NaN, Infinity, 2n ** 60n]) {
    expect(modelWindowWarning(current, { ...target, ownerWorkingContextTokens: limit })).toBeUndefined();
  }
});
