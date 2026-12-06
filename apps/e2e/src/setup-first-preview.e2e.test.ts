import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { GitSafetyMode, OperationMutationSchema } from "@joko/contracts";
import { afterEach, expect, it } from "vitest";
import { pairMountedNode, routeFixtureDiscovery } from "./fixture.js";
import { submit } from "./operations.js";
import { REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";
import { launchSetupMountedBrowser, type SetupMountedBrowser } from "./setup-mounted-browser.js";

const nodes: RealPiSystemFixture[] = [];
let owner: SetupMountedBrowser | undefined;
afterEach(async () => {
  const active = owner;
  owner = undefined;
  await Promise.all([active?.close(), ...nodes.splice(0).map(node => node.close({ removeRoot: true }))]);
});

it.runIf(process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR)(
  "offers a read-only settings preview on first pairing and only applies a selected group", { timeout: 150_000 }, async () => {
    const destination = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR });
    nodes.push(destination);
    const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] }); nodes.push(source);
    const receiver = await destination.pair("Destination owner"), origin = await source.pair("Source owner");
    const facts = () => receiver.clients.settings.getSetupSettingsOverrides({ inspectComputer: true });
    expect(await facts()).toMatchObject({ newComputer: false, hasSetupItems: true });
    await submit(receiver.clients.operation, receiver.connectionId, create(OperationMutationSchema, {
      payload: { case: "deleteProvider", value: { providerId: REAL_PI_PROVIDER_ID } }
    }), randomUUID());
    expect(await facts()).toMatchObject({ newComputer: true, hasSetupItems: false });
    expect((await receiver.clients.settings.getSetupSettingsOverrides({})).newComputer).toBeUndefined();
    await submit(origin.clients.operation, origin.connectionId, create(OperationMutationSchema, {
      payload: { case: "updateGitSafetySettings", value: { patch: { mode: GitSafetyMode.OFF } } }
    }), randomUUID());
    owner = await launchSetupMountedBrowser(process.env.JOKO_BROWSER_EXECUTABLE!);
    const context = await owner.browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
    await routeFixtureDiscovery(context, destination.baseUrl);
    const page = await context.newPage();
    await page.goto(`${destination.baseUrl}/#/tasks`);
    await pairMountedNode(page, source, "Existing computer");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click({ timeout: 20_000 });
    await pairMountedNode(page, destination, "New computer");
    const dialog = page.getByRole("dialog", { name: "Set up this computer" });
    await dialog.waitFor({ timeout: 35_000 });
    expect(await dialog.getByRole("combobox").inputValue()).not.toBe("");
    const group = dialog.getByRole("checkbox", { name: "Git Safety" });
    expect(await group.isChecked()).toBe(false);
    expect((await facts()).overrides?.gitSafety?.mode).toBeUndefined();
    await group.check();
    await dialog.getByRole("button", { name: "Apply selected groups" }).click();
    await dialog.getByText("Git Safety · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
    expect(await facts()).toMatchObject({ newComputer: true, hasSetupItems: false, overrides: { gitSafety: { mode: GitSafetyMode.OFF } } });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    const probes = { count: 0 };
    await page.route(`${source.baseUrl}/joko.v1.SettingsService/GetSetupSettingsOverrides`, route => {
      if (route.request().method() === "POST") probes.count++;
      return route.continue();
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await page.locator(".connection-card .profile-card").filter({ hasText: destination.baseUrl }).getByRole("button", { name: "Connect", exact: true }).click();
    await page.locator(".connection-card").waitFor({ state: "hidden" });
    await page.clock.install();
    await page.clock.runFor(7_000);
    expect(await dialog.count()).toBe(0);
    expect(probes.count).toBe(0);
  });
