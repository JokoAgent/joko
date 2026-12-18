// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { CheckPiReleasesResponseSchema, PiReleaseStateSchema } from "@joko/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PiReleaseSettings } from "./PiReleaseSettings.js";

it("keeps the original running Pi and reads the selected release after its reply is lost", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  let state = create(PiReleaseStateSchema, { bundledVersion: "1.5.2", currentVersion: "1.5.2", selectedVersion: "1.5.2",
    installedVersions: ["1.5.2"], selectionRevision: 3n });
  const select = vi.fn(async (version: string, revision: bigint) => {
    expect(revision).toBe(3n);
    state = create(PiReleaseStateSchema, { ...state, selectedVersion: version, restartRequired: true, selectionRevision: 4n });
    throw new Error("The selection reply was lost.");
  });
  const api = { state: async () => state, check: async () => create(CheckPiReleasesResponseSchema, {
    latestVersion: "1.5.3", publishedVersions: ["1.5.3", "1.5.2"]
  }), select };
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(candidate => candidate.textContent?.trim() === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () => root.render(<PiReleaseSettings api={api} chinese={false} />));
    await click("Manage versions");
    await click("Check published versions");
    await click("Select version");
    expect(select).not.toHaveBeenCalled();
    await click("Install or switch");
    expect(select).toHaveBeenCalledExactlyOnceWith("1.5.3", 3n, expect.any(AbortSignal));
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Running 1.5.2");
    expect(dialog?.textContent).toContain("Restart the Joko service to use 1.5.3.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    environment.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
