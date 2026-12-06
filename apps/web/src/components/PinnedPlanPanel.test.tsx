// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { TimelineItemView } from "../model.js";
import { PinnedPlanPanel } from "./PinnedPlanPanel.js";

it.each(["already reduced", "reduced during close"] as const)("closes the pinned plan without an animation event when motion is %s", async mode => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const media = Object.assign(new EventTarget(), { matches: mode === "already reduced" });
  const matchMedia = vi.fn(() => media);
  vi.stubGlobal("matchMedia", matchMedia);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const plan = [{ step: "Read the task", status: "in_progress" }, { step: "Write the report", status: "pending" }];
  const item: TimelineItemView = { id: "plan", kind: "tool", sequence: 1n, createdAt: 1_000,
    tool: { id: "update", name: "update_plan", state: "running", isError: false, input: "$: " + JSON.stringify({ plan }) } };
  try {
    await act(async () => root.render(<PinnedPlanPanel sessionId="task" items={[item]} running t={key => key} />));
    const trigger = host.querySelector<HTMLButtonElement>(".pinned-plan-pill")!;
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector(".pinned-plan-flyout")?.textContent).toContain("Write the report");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    if (mode === "reduced during close") {
      expect(host.querySelector(".pinned-plan-flyout__surface.is-closing")).not.toBeNull();
      await act(async () => { media.matches = true; media.dispatchEvent(new Event("change")); });
    }
    expect(matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(host.querySelector(".pinned-plan-flyout, .pinned-plan-hover-bridge")).toBeNull();
    await act(async () => trigger.click());
    expect(host.querySelector(".pinned-plan-flyout__surface.is-open")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals();
  }
});
