// @vitest-environment jsdom

import { create } from "@bufbuild/protobuf";
import { TaskModelGroupSwitchSchema } from "@joko/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import type { TaskModelGroupsApi } from "../provider-group-settings.js";
import { TaskModelGroupSwitchAction } from "./TaskModelGroupSwitchAction.js";

beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

it.each(["plugin", "ordinary", "stale", "revoked"] as const)("keeps switch and continuation tied to the visible failed input (%s)", async mode => {
  const offer = create(TaskModelGroupSwitchSchema, {
    sessionId: "task", failedRunId: mode === "stale" ? "older-run" : "failed", sessionGeneration: 3n,
    ...(mode !== "ordinary" && { pluginFromMemberKey: "from" }),
    selected: { modelName: "Model", providerName: "Engine", computerName: "Studio", source: { sourceKey: "to" } }
  });
  const switchOffer = vi.fn(async () => offer), retry = vi.fn(async () => {});
  const applySwitch = vi.fn(async () => { if (mode === "revoked") throw new Error("Member unavailable"); });
  const api: TaskModelGroupsApi = { switchOffer, applySwitch, list: vi.fn(), save: vi.fn(), preview: vi.fn() };
  const container = document.createElement("div"), root = createRoot(container);
  try {
    await act(async () => root.render(<TaskModelGroupSwitchAction sessionId="task" generation={3n} runId="failed" api={api} retry={retry}
      t={(key, values) => [key, values?.["model"]].join(" ")} />));
    expect(switchOffer).toHaveBeenCalledWith({ sessionId: "task", sessionGeneration: 3n, failedRunId: "failed", supportsPluginContinuation: true }, expect.any(AbortSignal));
    if (mode === "stale") {
      expect(container.querySelector("button")).toBeNull(); expect(applySwitch).not.toHaveBeenCalled(); return;
    }
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe(mode === "ordinary" ? "modelGroups.switchAndRetry Model · Engine" : "modelGroups.switchAndContinue Model · Engine · Studio");
    expect(applySwitch).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(applySwitch).toHaveBeenCalledWith(offer, expect.any(AbortSignal));
    if (mode === "ordinary") expect(retry).toHaveBeenCalledWith("failed");
    else expect(retry).not.toHaveBeenCalled();
    if (mode === "revoked") expect(container.querySelector('[role="alert"]')?.textContent).toContain("modelGroups.continueError");
    else expect(container.querySelector("button")).toBeNull();
  } finally { await act(async () => root.unmount()); }
});
