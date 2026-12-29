import { expect, it } from "vitest";
import { engineAccountQuota, EngineAccountRouting } from "./extension-engine-account-routing.js";

it("uses the chosen account pool's order, expiry, smooth weights and last assignment", () => {
  const routing = new EngineAccountRouting();
  const a = { id: "a", paused: false, available: true, running: 0, capacity: 2, urgency: 0.1, weight: 3, headroom: 86 };
  const b = { ...a, id: "b", urgency: 2, weight: 1, headroom: 30 };
  expect(routing.pick("main", "order", [a, b], 0)).toBe("a");
  expect(routing.pick("main", "expiring", [a, b], 0)).toBe("b");
  expect(routing.pick("main", "headroom", [a, b], 0)).toBe("a");
  expect(Array.from({ length: 4 }, () => routing.pick("weighted", "weighted", [a, b], 0))).toEqual(["a", "a", "b", "a"]);
  expect(routing.pick("main", "rotate", [a, b], 0)).toBe("b");
  expect(routing.pick("main", "drain", [a, b], 0)).toBe("b");
  expect(routing.pick("main", "drain", [a, { ...b, running: 2 }], 0)).toBe("a");
  expect(routing.pick("other", "rotate", [a, b], 0)).toBe("a");
  expect(routing.pick("main", "cheapest", [{ ...a, paused: true }, { ...b, available: false }], 0)).toBeUndefined();
});

it("paces the selected model by long quota windows and shares short headroom across running turns", () => {
  const now = 1_000_000, hour = 3_600_000;
  const weekly = { label: "Week", remainingPercent: 70, windowMinutes: 7 * 24 * 60, resetsAt: now + 7 * 24 * hour };
  const short = { label: "Short", remainingPercent: 28, windowMinutes: 300, resetsAt: now + 5 * hour };
  const other = { label: "Another model", remainingPercent: 0, models: ["other"] };
  const quotas = { updatedAt: now, windows: [weekly, short, other] };
  expect(engineAccountQuota(quotas, "one", now, 0)).toEqual({ limited: false, fiveHourTight: false, urgency: 0.7, headroom: 70, minWindowLeft: 28 });
  expect(engineAccountQuota(quotas, "one", now, 1).fiveHourTight).toBe(true);
  expect(engineAccountQuota(quotas, "other", now, 0).limited).toBe(true);
  expect(engineAccountQuota({ ...quotas, windows: [weekly, { ...weekly, resetsAt: undefined }] }, "one", now, 0).urgency).toBeUndefined();
  expect(engineAccountQuota({ ...quotas, windows: [other] }, "other", now, 0).headroom).toBeUndefined();
});

it("isolates composite pool-labeled windows when legacy providers omit window.models", () => {
  const now = 1_000_000;
  const claudePool = { label: "Claude & GPT · 5h", remainingPercent: 0, windowMinutes: 300, resetsAt: now + 3_600_000 };
  const geminiPool = { label: "Gemini · 5h", remainingPercent: 80, windowMinutes: 300, resetsAt: now + 3_600_000 };
  const accountWide = { label: "Requests · 5h", remainingPercent: 60, windowMinutes: 300, resetsAt: now + 3_600_000 };
  const quotas = { updatedAt: now, windows: [claudePool, geminiPool, accountWide] };

  expect(engineAccountQuota(quotas, "gemini-2.5-pro", now, 0)).toMatchObject({ limited: false, headroom: 60 });
  expect(engineAccountQuota(quotas, "claude-sonnet-4-6", now, 0)).toMatchObject({ limited: true, headroom: 0 });
  expect(engineAccountQuota(quotas, "gpt-5.4", now, 0)).toMatchObject({ limited: true, headroom: 0 });
  // Explicit models remain authoritative even if the label text mentions another family.
  expect(engineAccountQuota({
    updatedAt: now,
    windows: [{ label: "Claude · 5h", remainingPercent: 0, models: ["gemini-2.5-pro"] }]
  }, "gemini-2.5-pro", now, 0).limited).toBe(true);
  // When model is undefined (account-level summary), non-empty model-scoped windows are kept while empty models: [] match nothing.
  expect(engineAccountQuota({
    updatedAt: now,
    windows: [{ label: "Model scoped", remainingPercent: 0, models: ["gemini-2.5-pro"] }]
  }, undefined, now, 0).limited).toBe(true);
  expect(engineAccountQuota({
    updatedAt: now,
    windows: [{ label: "Empty scope", remainingPercent: 0, models: [] }]
  }, undefined, now, 0).limited).toBe(false);
});
