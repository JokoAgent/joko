import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GROK_BOT_EXPORT_CHUNK_BYTES, PermissionMode } from "@joko/contracts";
import type { Page } from "playwright-core";
import { expect } from "vitest";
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
