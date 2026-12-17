import type { Locator, Page } from "playwright-core";
import { expect } from "vitest";

export function contextInspectorTrigger(owner: Page | Locator): Locator {
  return owner.getByRole("button", { name: "Click to inspect context breakdown", exact: true });
}

/** Enter through the task's real budget inspector. Confirmation remains a separate user action. */
export async function requestContextCompaction(trigger: Locator, originalTurn?: string): Promise<void> {
  await trigger.click();
  const inspector = trigger.page().getByRole("dialog", { name: "Context usage inspector", exact: true });
  await inspector.waitFor({ state: "visible" });
  const controlled = await trigger.getAttribute("aria-controls");
  expect(controlled).toBeTruthy();
  expect(await inspector.getAttribute("id")).toBe(controlled);
  if (originalTurn !== undefined) {
    await inspector.getByRole("progressbar", { name: "Context window" }).waitFor({ state: "visible" });
    await inspector.getByRole("heading", { name: "Breakdown", exact: true }).waitFor({ state: "visible" });
    const item = inspector.getByRole("button").filter({ hasText: originalTurn });
    await item.waitFor({ state: "visible" });
    expect(await item.isEnabled()).toBe(true);
    expect(await inspector.getAttribute("data-account-fingerprint")).toBeTruthy();
  }
  await inspector.getByRole("button", { name: "Compact context", exact: true }).click();
  await inspector.waitFor({ state: "hidden" });
}
