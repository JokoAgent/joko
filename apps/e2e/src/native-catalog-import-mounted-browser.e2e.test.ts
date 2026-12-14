import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { NativeSessionBinding, NativeSessionCatalogEntry, NativeSessionCatalogResult } from "@joko/core";
import { CODEX_LIKE_PROFILE } from "@joko/testkit";
import { chromium, type Browser } from "playwright-core";
import { expect, it } from "vitest";
import { InstrumentedFakeAdapter, OrchestratorE2eFixture, pairMountedNode } from "./fixture.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE;
const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const mountedIt = browserPath && webDirectory ? it : it.skip;

mountedIt("retries a failed mounted Settings catalog, distinguishes empty and filtered results and keeps the cached selection", { timeout: 90_000 }, async () => {
  const profile = {
    ...CODEX_LIKE_PROFILE,
    capabilities: [...CODEX_LIKE_PROFILE.capabilities, { key: "session.catalog", supported: true }]
  };
  let state: "failed" | "empty" | "available" = "failed";
  let directory = "";
  let bindings = 0;
  const scans: string[] = [];
  class RetryCatalogAdapter extends InstrumentedFakeAdapter {
    async scanNativeSessionCatalog(): Promise<NativeSessionCatalogResult> {
      scans.push(state);
      if (state === "failed") throw new Error("native://private-catalog");
      if (state === "empty") return { entries: [], rejectedCount: 0 };
      return { entries: [{
        nativeReference: "fake://catalog/available", nativeSessionId: "available", title: "Available dialogue",
        workingDirectory: directory, createdAt: 1, modifiedAt: Date.now(), archived: false,
        placement: "dialogue", existingMatch: "binding_and_placement"
      }], rejectedCount: 0 };
    }

    async bindCatalogSession(): Promise<NativeSessionBinding> {
      bindings += 1;
      throw new Error("Scanning must not import a task");
    }
  }
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [profile], createAdapter: () => new RetryCatalogAdapter(profile) });
  let browser: Browser | undefined;
  try {
    directory = join(fixture.rootDirectory, "Available");
    await mkdir(directory);
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await page.goto(`${fixture.baseUrl}/#/settings/import`);
    await pairMountedNode(page, fixture, "Catalog retry");
    const catalog = page.locator("#settings-panel-import");
    const sources = catalog.getByRole("radiogroup", { name: "Source", exact: true });
    const empty = catalog.locator(".task-import-list__empty");
    const retry = empty.getByRole("button", { name: "Scan again", exact: true });
    await empty.getByText("None of the task sources could be scanned.", { exact: true }).waitFor();
    expect(await sources.getByRole("radio").allTextContents()).toEqual(["All"]);
    expect(await catalog.textContent()).not.toContain("native://private-catalog");
    state = "empty";
    await retry.click();
    await empty.getByText("No importable tasks were found in the scanned sources.", { exact: true }).waitFor();
    expect(await sources.getByRole("radio").allTextContents()).toEqual(["All (0)"]);
    expect(await catalog.locator(".task-import-source-errors").count()).toBe(0);
    state = "available";
    await retry.click();
    const row = catalog.locator(".task-import-row").filter({ hasText: "Available dialogue" });
    await row.getByRole("checkbox").click();
    const activeSource = sources.getByRole("radio", { name: `${profile.displayName} (1)`, exact: true });
    await activeSource.click();
    const search = catalog.getByRole("searchbox", { name: "Search by title, project, or path" });
    const beforeFilter = scans.length;
    await search.fill("missing");
    await empty.getByText("No importable tasks under the current filters.", { exact: true }).waitFor();
    expect(await retry.count()).toBe(0);
    expect(await catalog.locator(".task-import-footer p").textContent()).toContain("1 outside the current filters");
    expect(scans).toHaveLength(beforeFilter);
    state = "failed";
    await catalog.getByRole("button", { name: "Scan", exact: true }).click();
    await catalog.locator(".task-import-source-errors").waitFor();
    expect(await empty.textContent()).toBe("No importable tasks under the current filters.");
    expect(await sources.getByRole("radio").allTextContents()).toEqual(["All (1)", `${profile.displayName} (1)`]);
    expect(await activeSource.getAttribute("aria-checked")).toBe("true");
    await search.fill("");
    await row.getByRole("checkbox", { checked: true }).waitFor();
    expect(await catalog.textContent()).not.toContain("native://private-catalog");
    state = "empty";
    await catalog.getByRole("button", { name: "Scan", exact: true }).click();
    await sources.getByRole("radio", { name: `${profile.displayName} (0)`, exact: true, checked: true }).waitFor();
    await sources.getByRole("radio", { name: "All (0)", exact: true }).click();
    await expect.poll(() => sources.getByRole("radio").allTextContents()).toEqual(["All (0)"]);
    expect(bindings).toBe(0);
    expect(fixture.application.store.listSessions({ includeDeleted: true })).toHaveLength(0);
  } finally {
    await browser?.close();
    await fixture.close();
  }
});

mountedIt("imports only the recent filtered project task through the mounted Settings catalog after cancelling a 51-task review", { timeout: 90_000 }, async () => {
  const profile = {
    ...CODEX_LIKE_PROFILE,
    capabilities: [...CODEX_LIKE_PROFILE.capabilities, { key: "session.catalog", supported: true }]
  };
  const now = Date.now();
  const day = 86_400_000;
  const bound: string[] = [];
  let bindingStarted = false;
  let releaseBinding!: () => void;
  const bindingGate = new Promise<void>((resolve) => { releaseBinding = resolve; });
  let directory = "";
  let omitOnce: string | undefined;
  let recentBytes = 1_073_741_824;
  let scansAfterBinding = 0;
  class CatalogAdapter extends InstrumentedFakeAdapter {
    async scanNativeSessionCatalog(): Promise<NativeSessionCatalogResult> {
      if (bound.length > 0) scansAfterBinding += 1;
      const omitted = omitOnce;
      omitOnce = undefined;
      const row = (id: string, title: string, age: number, placement: "project" | "dialogue"): NativeSessionCatalogEntry => ({
        // After adoption, surface the active identity and let the real host exclude the same placement.
        nativeReference: bound.includes(`fake://catalog/${id}`) ? `fake://active/${id}` : `fake://catalog/${id}`,
        nativeSessionId: id, title,
        ...(id === "recent" ? { sourceSizeBytes: recentBytes } : id === "older" ? { sourceSizeBytes: 0 } : {}),
        workingDirectory: directory, ...(placement === "project" ? { projectDirectory: directory } : {}),
        createdAt: now - 60 * day, modifiedAt: now - age * day, archived: false, placement, existingMatch: "binding_and_placement"
      });
      return {
        entries: [
          row("recent", "Quartz draft", 2, "project"),
          row("older", "Quartz notes", 12, "project"),
          row("dialogue", "Unrelated dialogue", 1, "dialogue"),
          ...Array.from({ length: 48 }, (_, index) => row(`archive-${index}`, `Archive ${index}`, 40, "project"))
        ].filter((entry) => entry.nativeSessionId !== omitted),
        rejectedCount: 0
      };
    }

    async bindCatalogSession(
      entry: NativeSessionCatalogEntry,
      generation: number,
      claimMaterialization: (claim: { readonly binding: NativeSessionBinding; readonly recoveryReference: string }) => Promise<void>
    ): Promise<NativeSessionBinding> {
      bindingStarted = true;
      await bindingGate;
      const binding = { opaqueRef: `fake://active/${entry.nativeSessionId}`, nativeSessionId: entry.nativeSessionId, generation };
      await claimMaterialization({ binding, recoveryReference: JSON.stringify({ source: entry.nativeReference, active: binding.opaqueRef }) });
      bound.push(entry.nativeReference);
      return binding;
    }
  }

  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [profile], createAdapter: () => new CatalogAdapter(profile) });
  let browser: Browser | undefined;
  try {
    directory = join(fixture.rootDirectory, "Orchard");
    await mkdir(directory);
    const targetId = "target-catalog-orchard";
    const workspaceId = "workspace-catalog-orchard";
    await fixture.application.workspaces.register({ id: workspaceId, root: directory, displayName: "Orchard", trusted: true });
    await fixture.application.sessionHost.registerTarget({
      id: targetId, backendId: profile.id, displayName: "Orchard", workspaceRoot: directory, managed: false, trusted: true
    }, { workspaceId });
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    const projectUrl = `${fixture.baseUrl}/#/projects/${targetId}`;
    await page.goto(projectUrl);
    await pairMountedNode(page, fixture, "Catalog reviewer");
    const catalog = page.locator("#settings-panel-import");
    const search = catalog.getByRole("searchbox", { name: "Search by title, project, or path" });
    const updatedFilter = catalog.locator(".task-import-controls").getByRole("radiogroup", { name: "Updated", exact: true });
    const titles = catalog.locator(".task-import-row strong");
    const footer = catalog.locator(".task-import-footer p");
    const progress = catalog.getByRole("progressbar", { name: "Importing", exact: true });
    const openProjectImport = async (): Promise<void> => {
      const card = page.locator(".project-card").filter({ has: page.getByRole("heading", { name: "Orchard", exact: true }) });
      await card.getByRole("button", { name: "Import tasks", exact: true }).click();
      await catalog.getByText("Import tasks for Orchard", { exact: true }).waitFor();
      expect(new URL(page.url()).hash).toBe(`#/settings/import?project=${targetId}`);
      await expect.poll(() => catalog.locator(".task-import-select-all").textContent()).toContain("(50 tasks)");
      expect(await catalog.getByRole("radiogroup", { name: "Source", exact: true }).count()).toBe(0);
      expect(await catalog.locator(".task-import-row--direct").count()).toBe(0);
    };
    await openProjectImport();
    await catalog.locator(".task-import-select-all").getByRole("checkbox").click();
    await expect.poll(() => footer.textContent()).toBe("50 selected · Known size: 1,073,741,824 B · Unknown sizes: 48");
    await catalog.getByRole("button", { name: "Clear project filter", exact: true }).click();
    await catalog.locator(".task-import-row--direct").waitFor();
    expect(new URL(page.url()).hash).toBe("#/settings/import");
    expect(await footer.textContent()).toBe("0 selected");
    await catalog.locator(".task-import-select-all").getByRole("checkbox").click();
    await expect.poll(() => footer.textContent()).toBe("51 selected · Known size: 1,073,741,824 B · Unknown sizes: 49");
    await search.fill("  QuaRTz  ");
    await updatedFilter.getByRole("radio", { name: "Last 7 days", exact: true }).click();
    await expect.poll(() => titles.allTextContents()).toEqual(["Quartz draft"]);
    expect(await footer.textContent()).toContain("50 outside the current filters");
    await catalog.getByRole("button", { name: "Import selected", exact: true }).click();
    const review = page.getByRole("alertdialog", { name: "Import 51 tasks?" });
    await review.getByText("Selected tasks outside the current filters: 50.", { exact: true }).waitFor();
    await review.getByText("Known size: 1,073,741,824 B · Unknown sizes: 49", { exact: true }).waitFor();
    await review.getByRole("button", { name: "Cancel", exact: true }).click();
    await review.waitFor({ state: "hidden" });
    expect(await progress.count()).toBe(0);
    expect(await footer.textContent()).toContain("51 selected");
    expect(bound).toEqual([]);
    await updatedFilter.getByRole("radio", { name: "Last 30 days", exact: true }).click();
    await expect.poll(() => titles.allTextContents()).toEqual(["Quartz draft", "Quartz notes"]);
    await catalog.getByRole("button", { name: "Select only results from the last 7 days (1)", exact: true }).click();
    await expect.poll(() => footer.textContent()).toBe("1 selected · Source size: 1,073,741,824 B");
    expect(bound).toEqual([]);

    await page.goto(projectUrl);
    await openProjectImport();
    expect(await footer.textContent()).toBe("0 selected");
    await search.fill("Quartz");
    const older = catalog.locator(".task-import-row").filter({ hasText: "Quartz notes" });
    await older.getByRole("checkbox").click();
    omitOnce = "older";
    await catalog.getByRole("button", { name: "Import selected", exact: true }).click();
    await older.getByText("The task or its destination changed. Review the latest scan.", { exact: true }).waitFor();
    await catalog.getByRole("button", { name: "Import selected", exact: true }).waitFor();
    expect(await footer.textContent()).toBe("1 selected · Source size: 0 B");
    expect(await catalog.locator(".task-import-row.is-error").count()).toBe(1);
    expect(bound).toEqual([]);
    await catalog.getByRole("button", { name: "Select only results from the last 7 days (1)", exact: true }).click();
    await expect.poll(() => footer.textContent()).toBe("1 selected · Source size: 1,073,741,824 B");
    const recent = catalog.locator(".task-import-row").filter({ hasText: "Quartz draft" });
    omitOnce = "recent";
    await catalog.getByRole("button", { name: "Import selected", exact: true }).click();
    const retryRecent = recent.getByRole("button", { name: "Retry: Quartz draft", exact: true });
    await retryRecent.waitFor();
    expect(await older.getByRole("checkbox").isChecked()).toBe(false);
    expect(bindingStarted).toBe(false);
    await recent.getByRole("checkbox").click();
    await expect.poll(() => footer.textContent()).toBe("0 selected");
    recentBytes += 1;
    await retryRecent.click();
    const updated = page.getByRole("alertdialog", { name: "Import this task?" });
    await updated.getByText("Source size: 1,073,741,825 B", { exact: true }).waitFor();
    await updated.getByText("The selected source files exceed 1 GiB.", { exact: true }).waitFor();
    await updated.getByText("The known size increased during verification.", { exact: false }).waitFor();
    expect(await progress.count()).toBe(0);
    expect(bound).toEqual([]);
    expect(fixture.application.store.listSessions({ includeDeleted: true })).toHaveLength(0);
    await updated.getByRole("button", { name: "Import task", exact: true }).click();
    await expect.poll(() => bindingStarted, { timeout: 20_000 }).toBe(true);
    await progress.waitFor();
    expect(await progress.getAttribute("aria-valuenow")).toBe("0");
    expect(await progress.getAttribute("aria-valuemax")).toBe("1");
    expect(await footer.textContent()).toBe("0 / 1");
    expect(bound).toEqual([]);
    releaseBinding();
    await expect.poll(() => [...bound], { timeout: 20_000 }).toEqual(["fake://catalog/recent"]);
    const sessions = () => fixture.application.store.listSessions({ includeDeleted: true }).map((item) => item.descriptor);
    await expect.poll(sessions, { timeout: 20_000 }).toMatchObject([{
      projectId: targetId, targetId, binding: { nativeSessionId: "recent", opaqueRef: "fake://active/recent" }
    }]);
    await expect.poll(() => scansAfterBinding, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect.poll(() => footer.textContent(), { timeout: 20_000 }).toBe("0 selected");
    expect(await progress.count()).toBe(0);
    await expect.poll(() => titles.allTextContents(), { timeout: 20_000 }).toEqual(["Quartz notes"]);
    expect(await older.locator("em").textContent()).toBe("The task or its destination changed. Review the latest scan.");
    expect(await older.getByRole("checkbox").isChecked()).toBe(false);
    await older.getByRole("button", { name: "Retry: Quartz notes", exact: true }).waitFor();
    expect(bound).toEqual(["fake://catalog/recent"]);
    const imported = sessions();
    expect(imported).toMatchObject([{ projectId: targetId, binding: { nativeSessionId: "recent" } }]);
    await catalog.getByRole("button", { name: "Open imported task: Quartz draft", exact: true }).click();
    await page.locator(".session-header .breadcrumbs").getByRole("button", { name: "Quartz draft", exact: true }).waitFor();
    expect(new URL(page.url()).hash.split("?")[0]).toBe(`#/tasks/${encodeURIComponent(imported[0]!.id)}`);
    expect(bound).toEqual(["fake://catalog/recent"]);
  } finally {
    releaseBinding();
    await browser?.close();
    await fixture.close();
  }
});
