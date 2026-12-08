// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { emptySnapshot } from "../model.js";
import { ArtifactStorageSettingsCard } from "./SettingsPage.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("ArtifactStorageSettingsCard storage composition bar", () => {
  it("exposes storage composition breakdown via aria-valuetext and supports manual refresh", async () => {
    const getArtifactStorageStats = vi.fn(async () => ({
      support: "supported" as const,
      stats: {
        referenceCount: 4,
        uniqueBlobCount: 3,
        totalBytes: 1_000,
        cacheReferenceCount: 1,
        cacheBytes: 250,
        temporaryFileCount: 1,
        temporaryBytes: 250
      }
    }));
    const controller = {
      state: {
        connectionGeneration: 1,
        activeProfile: { id: "profile", deviceId: "device", serverId: "node-a", name: "Browser", origin: "https://node.test" }
      },
      readNewSessionDraft: vi.fn(async () => undefined),
      getArtifactStorageStats
    } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(
      <ArtifactStorageSettingsCard
        controller={controller}
        snapshot={emptySnapshot()}
        t={(key, values) => translate("en", key, values)}
      />
    ));
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="progressbar"]')).not.toBeNull()));
    const progress = container.querySelector('[role="progressbar"]')!;
    const valueText = progress.getAttribute("aria-valuetext") ?? "";
    expect(valueText).toContain("Retained files");
    expect(valueText).toContain("Expiring cache");
    expect(valueText).toContain("Temporary uploads");
    expect(valueText).toContain("60%");
    expect(valueText).toContain("20%");
    const refreshButton = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    await act(async () => refreshButton.click());
    await act(async () => vi.waitFor(() => expect(getArtifactStorageStats).toHaveBeenCalledTimes(2)));
  });
});
