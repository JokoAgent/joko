import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { createClient, type Client, type Transport } from "@connectrpc/connect";
import {
  HostedAgentService, ModelInputModality, OperationMutationSchema, OperationService, OperationState,
  ProviderApiCompatibility, ProviderKind, ProviderSharingService
} from "@joko/contracts";
import type { ElectronApplication, Locator, Page } from "playwright-core";
import { expect } from "vitest";
import { waitFor } from "./fixture.js";
import { submit } from "./operations.js";
import { REAL_PI_PROVIDER_ID, RealPiSystemFixture, startLocalProvider } from "./real-pi-fixture.js";

async function enable(host: Client<typeof HostedAgentService>, providerId: string) {
  const settings = await host.getHostedAgentSettings({});
  const computer = await host.updateHostedAgentSettings({ expectedRevision: settings.settings!.revision,
    update: { case: "remoteControl", value: { enabled: true } } });
  await host.updateHostedAgentSettings({ expectedRevision: computer.settings!.revision,
    update: { case: "provider", value: { backendId: "pi", providerId, enabled: true } } });
}

async function share(issuer: Client<typeof ProviderSharingService>, home: Client<typeof ProviderSharingService>, providerId: string) {
  const invitation = await issuer.createProviderShareLink({ operationId: randomUUID(), backendId: "pi", providerId,
    providerName: "Team account", owner: { name: "Original issuer" } });
  const { intent } = await home.applyProviderShare({ operationId: randomUUID(), link: invitation.link, person: { name: "Original member" } });
  const pending = (await issuer.listProviderShares({})).owned.find(row => row.shareId === invitation.share!.shareId);
  expect(pending?.requests).toMatchObject([{ requestId: intent!.request!.requestId, pairingCode: intent!.request!.pairingCode }]);
  const approved = await issuer.decideProviderShareRequest({ operationId: randomUUID(), requestId: intent!.request!.requestId, approve: true });
  const [member] = approved.share!.members;
  expect((await home.refreshProviderSharing({})).received).toMatchObject([
    { shareId: invitation.share!.shareId, memberId: member!.memberId, state: "active" }
  ]);
  return { shareId: invitation.share!.shareId, memberId: member!.memberId };
}

async function annotate(page: Page, panel: Locator, text: string) {
  await panel.getByRole("button", { name: "Add note", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add note", exact: true });
  const input = dialog.getByLabel("Private note", { exact: true });
  await waitFor(() => input.evaluate(node => document.activeElement === node), Boolean, "focused private note");
  await input.fill(text);
  await dialog.getByRole("button", { name: "Save note", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await panel.getByText(text, { exact: true }).waitFor();
}

async function verifyRoster(application: ElectronApplication, page: Page, panel: Locator, path: string, shareId: string, memberId: string) {
  const original = await application.browserWindow(page);
  const windowId = await original.evaluate(window => window.id);
  await original.dispose();
  // Only replace the system choice. The renderer, local host, staging writer
  // and receipt all run in the packaged application.
  const picker = await application.evaluateHandle(({ BrowserWindow, dialog }, { windowId, path }) => {
    const owner = BrowserWindow.fromId(windowId);
    if (!owner) throw new Error("Missing packaged roster window.");
    const original = dialog.showSaveDialog;
    const choices: string[] = [];
    dialog.showSaveDialog = async (window: unknown, options?: { defaultPath?: string; filters?: { extensions: string[] }[] }) => {
      if (window !== owner || owner.isDestroyed() || !options?.defaultPath?.match(/^joko-member-roster-.*\.csv$/u)
        || options.filters?.[0]?.extensions.join(",") !== "csv") throw new Error("Unexpected roster picker owner or format.");
      choices.push(options.defaultPath);
      if (choices.length === 1) return { canceled: true, filePath: "" };
      dialog.showSaveDialog = original;
      return { canceled: false, filePath: path };
    };
    return choices;
  }, { windowId, path });
  try {
    const button = panel.getByRole("button", { name: "Export member roster (CSV)", exact: true });
    const status = panel.getByText("Member roster saved.", { exact: true });
    await button.click();
    await waitFor(() => picker.jsonValue(), values => values.length === 1, "cancel original roster picker");
    await waitFor(() => button.isEnabled(), Boolean, "return to roster after cancel");
    expect(await status.count()).toBe(0);
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    await button.click();
    await status.waitFor({ timeout: 30_000 });
    const suggestions = await picker.jsonValue();
    expect(suggestions).toHaveLength(2);
    const csv = await readFile(path, "utf8");
    const time = csv.match(/"(\d{4}-\d{2}-\d{2}T[\d:.]+Z)"/u)?.[1];
    expect(time).toBeDefined();
    expect(suggestions[1]).toBe("joko-member-roster-" + time!.replace(/[:.]/gu, "-") + ".csv");
    expect(csv).toBe("\uFEFFshare_id,member_id,display_name,note,status,captured_at\r\n"
      + `"${shareId}","${memberId}","Original member","'@Team, ""A""","active","${time}"\r\n`);
  } finally { await picker.dispose(); }
}

export async function verifyPackagedProviderSharing(application: ElectronApplication, page: Page, profile: string,
  transport: Transport, connectionId: string) {
  const providerId = "packaged-roster-pi";
  const provider = await startLocalProvider([]);
  try {
    const configured = await submit(createClient(OperationService, transport), connectionId, create(OperationMutationSchema, {
      payload: { case: "upsertProvider", value: { createOnly: true, provider: {
        providerId, displayName: "Team account", enabled: true, kind: ProviderKind.LOCAL_KEYLESS,
        version: { revision: { value: 0n } }, runtimes: [{
          backendId: "pi", apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, keyless: true,
          endpoint: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
          models: [{ modelId: "team", displayName: "Team", inputModalities: [ModelInputModality.TEXT],
            contextWindowTokens: 16_384n, maximumOutputTokens: 1_024n }]
        }]
      } } }
    }));
    expect(configured.state, configured.error?.message).toBe(OperationState.SUCCEEDED);
    await enable(createClient(HostedAgentService, transport), providerId);
    const local = createClient(ProviderSharingService, transport);
    const peer = await RealPiSystemFixture.start({ taskSharing: true, enableInternalServer: true, workspaceTrusted: true });
    try {
      const { providerSharing: remote, hostedAgent } = (await peer.pair("Other owner")).clients;
      const { shareId, memberId } = await share(local, remote, providerId);
      await enable(hostedAgent, REAL_PI_PROVIDER_ID);
      await share(remote, local, REAL_PI_PROVIDER_ID);
      await page.bringToFront();
      await page.evaluate(() => { location.hash = "#/settings/sharing"; });
      const panel = page.locator(".provider-sharing-settings");
      const capture = async (name: string) => {
        const directory = process.env.JOKO_DOCUMENT_VISUAL_CAPTURE_DIR;
        if (!directory) return;
        await mkdir(directory, { recursive: true });
        await page.screenshot({ path: join(directory, "provider-" + name + ".png") });
      };
      await annotate(page, panel, '@Team, "A"');
      await panel.getByText("Original member", { exact: true }).waitFor();
      await verifyRoster(application, page, panel, join(profile, "roster.csv"), shareId, memberId);
      await capture("roster");
      await panel.getByRole("tab", { name: "Received", exact: true }).click();
      await annotate(page, panel, "Private desktop label");
      await capture("received");
      await expect(local.manageReceivedProviderShareNotes({})).rejects.toBeDefined();
      expect((await remote.listProviderShares({})).owned[0]!.memberNotes).toMatchObject([{ text: "", revision: 0n }]);
      await panel.getByRole("tab", { name: "Shared by me", exact: true }).click();
      await panel.getByText('@Team, "A"', { exact: true }).waitFor();
      await panel.getByRole("tab", { name: "Received", exact: true }).click();
      await panel.getByText("Private desktop label", { exact: true }).waitFor();
      expect(await panel.getByRole("button", { name: /Export member roster/u }).count()).toBe(0);
    } finally { await peer.close({ removeRoot: true }); }
  } finally {
    provider.closeAllConnections();
    await new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve()));
  }
}
