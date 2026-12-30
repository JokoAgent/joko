import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GROK_BOT_EXPORT_CHUNK_BYTES, PermissionMode } from "@joko/contracts";
import type { Page } from "playwright-core";
import { expect } from "vitest";
import { waitFor } from "./fixture.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

export async function verifyPartnerImport(webDirectory: string | undefined, connect: (fixture: RealPiSystemFixture) => Promise<Page>) {
  const root = await mkdtemp(join(tmpdir(), "joko-real-pi-system-e2e-"));
  let fixture: RealPiSystemFixture | undefined;
  try {
    const downloads = join(root, "Downloads"), local = "Orchard archive", uploaded = "Riverside archive";
    await mkdir(downloads);
    const original = JSON.stringify({ name: local, instructions: "Review the local archive." });
    const sourcePath = join(downloads, "joko-grok-bot-export-orchard.json");
    await writeFile(sourcePath, original);
    await writeFile(sourcePath + ".part", JSON.stringify({ name: "Unfinished archive", instructions: "Unfinished." }));
    fixture = await RealPiSystemFixture.start({ rootDirectory: root, webDirectory, enableInternalServer: true,
      agentImportSources: { home: root, environment: {} } });
    const { clients } = await fixture.pair("Import manager");
    const { directory } = await clients.partner.getPartnerDirectory({});
    await clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory!.revision, capabilities: {
      modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
      permissionMode: PermissionMode.AUTO, planMode: false } });
    const page = await connect(fixture);
    await page.evaluate(() => { location.hash = "/partners"; });
    const name = "Field notes", pending = "Pending record of the copper bell", routineName = "Review the orchard";
    await page.getByRole("button", { name: "Import a local agent", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Import a local agent", exact: true });
    const source = (label: string) => dialog.getByRole("button", { name: label + " · Grok Bot", exact: true });
    const previewName = dialog.getByLabel("Partner name", { exact: true });
    const back = dialog.getByRole("button", { name: "Back", exact: true });
    const expand = dialog.getByText("Import a Grok Bot export", { exact: true });
    await source(local).waitFor();
    expect(await source("Unfinished archive").count()).toBe(0);
    await source(local).click();
    expect(await previewName.inputValue()).toBe(local);
    await back.click();
    await expand.click();
    expect(await dialog.getByLabel("Export prompt to copy into Grok Bot").inputValue()).toContain("Downloads");
    const bytes = Buffer.from(" ".repeat(GROK_BOT_EXPORT_CHUNK_BYTES) +
      JSON.stringify({ name: uploaded, instructions: "Inspect the river gauge." }));
    await dialog.getByLabel("Choose an export file").setInputFiles({ name: "gauge.json", mimeType: "application/json", buffer: bytes });
    expect(await previewName.inputValue()).toBe(uploaded);
    await back.click();
    await source(uploaded).waitFor();
    expect(await source(local).count()).toBe(1);
    const other = await clients.partnerImport.listPartnerImportSources({ controllerId: "another-import-sheet" });
    expect(other.sources.map(item => item.name)).toEqual([local]);
    expect(other.grokBotExportPrompt).toBeUndefined();
    await expand.click();
    await dialog.getByLabel("Paste the export reply").fill(JSON.stringify({ name, instructions: "Review field observations.",
      memories: [pending], routines: [{ name: routineName, instruction: "Prepare the orchard report", trigger: "schedule",
        schedule_cron: "0 9 * * 1", timezone: "UTC", active: true }] }));
    await dialog.getByRole("button", { name: "Read pasted export", exact: true }).click();
    const memory = dialog.getByRole("checkbox", { name: "Memory", exact: true });
    const routines = dialog.getByRole("checkbox", { name: "Routines", exact: true });
    await memory.waitFor();
    expect(await memory.isChecked()).toBe(false);
    expect(await routines.isChecked()).toBe(false);
    await routines.check();
    await dialog.getByText(/review file/).waitFor();
    await dialog.getByText(/Selected routines start paused/).waitFor();
    const portrait = (id: string) => dialog.locator(".partner-avatar-picker button").filter({ has: page.locator(".partner-avatar--" + id) });
    const replacement = await portrait("mint-crane").getAttribute("aria-pressed") === "true" ? "peach" : "mint-crane";
    expect(await portrait(replacement).getAttribute("aria-pressed")).toBe("false");
    await portrait(replacement).click();
    await expect.poll(() => portrait(replacement).getAttribute("aria-pressed")).toBe("true");
    expect((await clients.partner.listPartners({})).partners).toHaveLength(0);
    await dialog.getByRole("button", { name: "Save Partner", exact: true }).click();
    await dialog.waitFor({ state: "hidden", timeout: 45_000 });
    const { partners } = await clients.partner.listPartners({});
    expect(partners).toHaveLength(1);
    const partner = partners[0]!;
    expect(partner).toMatchObject({ displayName: name, avatar: { value: { case: "presetId", value: replacement } } });
    const sessionId = partner.canonicalSessionId!;
    expect(sessionId).toBeTruthy();
    await page.locator(`[data-input-session-id="${sessionId}"]`).waitFor();
    const { store, makerMemory } = fixture.application;
    const filename = "grok-bot-migration-review.md";
    const path = join(store.getTarget(partner.homeTargetId).descriptor.workspaceRoot, filename);
    const review = await readFile(path, "utf8");
    expect(review).toContain(pending);
    expect(review).not.toContain(routineName);
    expect(makerMemory!.list(partner.homeTargetId).some(item => item.body.includes(pending))).toBe(false);
    const receipts = () => store.listEvents({ sessionId }).filter(event => event.payload.type === "message_complete"
      && JSON.stringify(event.payload).includes(filename));
    expect(receipts()).toHaveLength(1);
    expect(JSON.stringify(receipts()[0]!.payload)).not.toContain(pending);
    const catalog = await clients.partnerRoutine.listPartnerRoutines({ partnerId: partner.partnerId });
    expect(catalog.routines.filter(item => !item.builtin).map(item => item.definition)).toMatchObject([
      { name: routineName, enabled: false }
    ]);
    await fixture.application.partnerImports!.recover();
    expect(receipts()).toHaveLength(1);
    expect(await readFile(path, "utf8")).toBe(review);
    expect(await readFile(sourcePath, "utf8")).toBe(original);
    expect((await clients.partner.getPartner({ partnerId: partner.partnerId })).partner!.identitySource).toContain("Review field observations.");
    expect(fixture.providerRequests).toHaveLength(0);
  } finally {
    try { await fixture?.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  }
}

export async function verifyBundledPartner(
  page: Page,
  fixture: RealPiSystemFixture,
  manager: Awaited<ReturnType<RealPiSystemFixture["pair"]>>,
  firstName: string,
  reopenDirectory: () => Promise<void>,
  evidence?: string
) {
  const discover = page.locator(".partners-page .route-header").getByRole("button", { name: "Discover partners", exact: true });
  const dialog = page.getByRole("dialog", { name: "Discover partners", exact: true });
  await dialog.locator(".partner-discovery__identity").getByRole("button", { name: "Invite", exact: true }).click();
  await page.getByRole("dialog").getByRole("checkbox", { name: /Use shared partner defaults/u }).uncheck();
  const primary = page.getByRole("dialog").getByRole("combobox", { name: "Primary model", exact: true });
  await primary.waitFor({ state: "visible", timeout: 60_000 });
  const [installedProfile] = (await manager.clients.partner.listPartners({})).partners;
  if (!installedProfile) throw new Error("Missing installed partner.");
  expect(installedProfile.displayName).toBe(firstName); expect(installedProfile.canonicalSessionId).toBeUndefined();
  expect(installedProfile.capabilities?.modelChain).toEqual([]);
  expect(fixture.application.store.listSessions({ targetId: installedProfile.homeTargetId })).toHaveLength(0);
  const installedRoutines = fixture.application.partnerRoutines!.engine.list(installedProfile.partnerId).filter(routine => !routine.builtin);
  expect(installedRoutines).toHaveLength(1); expect(installedRoutines[0]!.enabled).toBe(false);
  expect(fixture.providerRequests).toHaveLength(0);
  if (evidence) await page.screenshot({ path: join(evidence, "discovery-installed-model-pending-800.png"), fullPage: true, animations: "disabled" });
  const modelSaved = page.waitForResponse(response => response.url().endsWith("/joko.v1.PartnerService/UpdatePartner") && response.status() === 200);
  await primary.click(); await page.getByRole("option", { name: /Joko real Pi E2E model/u }).click(); await modelSaved;
  const row = await waitFor(async () => (await manager.clients.partner.listPartners({})).partners[0],
    partner => !!partner?.canonicalSessionId, "the explicitly configured Partner task", 60_000);
  if (!row?.canonicalSessionId) throw new Error("Missing configured partner.");
  const packages = await waitFor(() => fixture.application.partnerImports!.packages("en", { ownerKey: "evidence", assertCurrent() {} }),
    entries => entries.find(entry => entry.packageId === "engineer-bot")?.installation?.canonicalSessionId === row.canonicalSessionId,
    "the original package receipt runtime projection");
  const saved = packages.find(entry => entry.packageId === "engineer-bot")?.installation;
  if (!saved) throw new Error("Missing the durable installation receipt.");
  expect(saved).toMatchObject({ saved: true, status: "complete", partnerId: row.partnerId });
  const routines = fixture.application.partnerRoutines!.list(row.partnerId);
  expect(routines).toEqual(installedRoutines);
  expect(fixture.application.store.listRuns({ sessionId: row.canonicalSessionId! })).toHaveLength(0);
  const welcomeId = `import-message-${createHash("sha256").update(JSON.stringify([row.canonicalSessionId, `package-welcome-${saved.requestId}`])).digest("hex")}`;
  await waitFor(async () => {
    const event = fixture.application.store.findEvent(welcomeId);
    if (event !== undefined) return { eventId: event.id };
    const receipt = await fixture.application.partnerImports!.waitForRequest(saved.requestId);
    return { status: receipt.status, canonicalSessionId: receipt.canonicalSessionId,
      checks: receipt.checks.map(({ entryId, status, message }) => ({ entryId, status, message })) };
  }, observation => observation.eventId === welcomeId, "the once-only package opening", 15_000);
  await fixture.application.partnerImports!.recover(); await fixture.application.partnerImports!.recover();
  const openings = fixture.application.store.listEvents({ sessionId: row.canonicalSessionId, limit: 100 }).filter(event => event.id === welcomeId);
  expect(openings).toHaveLength(1);
  const payload = openings[0]!.payload;
  if (payload.type !== "message_complete" || !payload.partnerPackageOpening) throw new Error("Missing authored package opening.");
  const { greeting, starterOptions } = payload.partnerPackageOpening;
  expect(greeting.trim()).not.toBe("");
  expect(starterOptions.length).toBeGreaterThanOrEqual(3);
  expect(payload.blocks).toEqual([{ kind: "text", text: greeting + "\n\n" + starterOptions.map(option => "- " + option).join("\n") }]);
  expect(fixture.providerRequests).toHaveLength(0);
  const configuredWorkspace = page.getByRole("dialog");
  // The service receipt can precede the browser's autosave completion. Wait
  // for that exact saved model before exercising the modal's leave guard.
  await waitFor(() => configuredWorkspace.getByRole("tab", { name: "Activity", exact: true }).getAttribute("aria-selected"),
    selected => selected === "true", "the configured Partner workspace projection", 30_000);
  await configuredWorkspace.getByRole("tab", { name: "Profile settings", exact: true }).click();
  await configuredWorkspace.locator(".partner-editor__status").getByText("Saved", { exact: true }).waitFor({ state: "visible" });
  expect(await primary.textContent()).toContain("Joko real Pi E2E model");
  await configuredWorkspace.press("Escape"); await configuredWorkspace.waitFor({ state: "hidden" });
  await reopenDirectory();
  const navigationScrim = page.locator(".panel-scrim--navigation");
  if (await navigationScrim.isVisible()) await page.locator(".sidebar").getByRole("button", { name: "Close navigation", exact: true }).click();
  await discover.click();
  const installed = dialog.locator(".partner-discovery__list > article").filter({ hasText: firstName });
  await installed.getByRole("button", { name: "Open partner", exact: true }).click();
  await waitFor(async () => page.url(), url => url.includes("#/tasks/"), "the original Partner task");
  await page.locator(`.timeline[data-timeline-session-id="${row.canonicalSessionId}"]`).waitFor();
  expect(fixture.application.store.listRuns({ sessionId: row.canonicalSessionId })).toHaveLength(0);
  expect(fixture.providerRequests).toHaveLength(0);
  expect((await manager.clients.partner.listPartners({})).partners).toHaveLength(1);
  return {
    row, packageCount: packages.length, requestId: saved.requestId,
    installationStatus: saved.status, welcomeId, installedRoutines
  };
}
