import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT, claudeManagedThinkingLevels } from "@joko/adapter-claude-code";
import { CODEX_MANAGED_PROVIDER_SUPPORT } from "@joko/adapter-codex";
import { PI_MANAGED_PROVIDER_SUPPORT, piProviderModel } from "@joko/adapter-pi";
import { ModelInputModality, ProviderApiCompatibility, ProviderLoginMethod } from "@joko/contracts";
import type { BackendDescriptor, ProviderRuntimeProtocol } from "@joko/core";
import { CredentialManager, CredentialVault, ProviderCatalogManager, ProviderAccountBalanceProvider } from "@joko/orchestrator";
import { PI_LIKE_PROFILE } from "@joko/testkit";

import { InstrumentedFakeAdapter, OrchestratorE2eFixture, pairMountedNode, reconnectSavedMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

const mountedIt = process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim()
  ? it : it.skip;

class ManagedProviderAdapter extends InstrumentedFakeAdapter {
  override async describe(): Promise<BackendDescriptor> {
    const descriptor = await super.describe();
    return { ...descriptor,
      capabilities: new Map([...descriptor.capabilities, ["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]]),
      providers: descriptor.models.map((model) => ({
        providerId: model.providerId, displayName: model.providerId, api: model.api,
        authenticationState: "not_required", accessKind: "localKeyless", loginMethods: [],
        supportsLogin: false, supportsLogout: false, supportsRefresh: false, supportsModelRefresh: false
      })),
      providerRuntimeSupport: { protocols: ["openai-completions"], fields: ["auth_header", "keyless", "headers", "model_limits", "model_input_modalities"] }
    };
  }
}

describe("mounted Provider configuration", () => {
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;

  afterEach(async () => {
    await browser?.close();
    browser = undefined;
    await fixture?.close();
    fixture = undefined;
    vi.restoreAllMocks();
  });

  mountedIt("signs in from the MiniMax China preset and removes the original device grant without changing the key catalog",
    { timeout: 120_000 }, async () => {
    const id = "minimax-cn-plan";
    const original = globalThis.fetch;
    const clientId = "mounted-registered-client";
    const requests: string[] = [];
    let approve = false;
    vi.stubEnv("JOKO_MINIMAX_CN_OAUTH_CLIENT_ID", clientId);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.origin !== "https://api.minimaxi.com") return original(input, init);
      requests.push(url.pathname);
      const fields = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      if (url.pathname === "/oauth/code" && fields.get("client_id") === clientId) return Response.json({
        state: fields.get("state"), user_code: "CONFIRM-OWNER", verification_uri: "https://platform.minimaxi.com/verify",
        expired_in: 120, interval: 2000
      });
      if (url.pathname === "/oauth/token" && fields.get("user_code") === "CONFIRM-OWNER") return Response.json(approve
        ? { status: "success", access_token: "fixture-private-access", refresh_token: "fixture-private-refresh", expired_in: 3600 }
        : { status: "pending" });
      if (url.pathname === "/anthropic/v1/models" && new Headers(init?.headers).get("authorization") === "Bearer fixture-private-access") {
        return Response.json({ data: [{ id: "MiniMax-M2.7" }] });
      }
      return Response.json({ error: "unexpected" }, { status: 400 });
    });
    let node: RealPiSystemFixture | undefined;
    try {
      node = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
        webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!) });
      const { backend } = (await node.pair("Device account inspector")).clients;
      const account = async () => (await backend.listProviders({ backendId: "pi", page: { pageSize: 100 } }))
        .providers.find(provider => provider.providerId === id);
      expect(await account()).toMatchObject({ ownerManaged: true, supportsLogin: true, loginMethods: [ProviderLoginMethod.DEVICE_CODE] });
      const models = async (providerId: string) => (await backend.listModels({ backendId: "pi", providerId })).models;
      const metered = () => node!.application.providerAuth!.listNativeModels()
        .find(model => model.providerId === "minimax-cn" && model.modelId === "MiniMax-M2.7");
      expect(metered()).toMatchObject({ contextWindow: 204_800, supportsImages: false });
      browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
      const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 960 }, reducedMotion: "reduce" });
      await routeFixtureDiscovery(context, node.baseUrl);
      const page = await context.newPage(), errors = browserErrors(page);
      await page.goto(`${node.baseUrl}/#/settings/providers`, { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, node, "Device account Web");
      const add = page.locator(".provider-master__footer").getByRole("button", { name: "Add provider", exact: true });
      const select = (name: string) => page.locator(".provider-add-wizard__catalog button")
        .filter({ has: page.getByText(name, { exact: true }) }).filter({ hasText: "Sign in ·" }).click();
      const dialog = page.locator(".provider-login-modal");
      await add.click();
      for (const name of ["OpenRouter", "GitHub Copilot", "Kimi Code (coding plan)", "Nous Research (Hermes)", "MiniMax (Global)"]) {
        await select(name);
        await dialog.getByRole("button", { name: "Use official API key" }).waitFor();
        await dialog.locator(".provider-flow-header-back").click();
      }
      await select("MiniMax (China)");
      expect(requests).toEqual([]);
      await dialog.getByRole("button", { name: "Start sign-in" }).click();
      await dialog.getByText("CONFIRM-OWNER", { exact: true }).waitFor();
      expect(await dialog.getByRole("link").getAttribute("href")).toBe("https://platform.minimaxi.com/verify");
      expect(node.application.providers!.readNativeCredential(id)).toBeUndefined();
      approve = true;
      await dialog.waitFor({ state: "hidden", timeout: 20_000 });
      const card = page.locator(".provider-master-row", { hasText: "MiniMax Plan (China)" });
      await card.click();
      await page.locator(".provider-model-row__name").getByText("MiniMax-M2.7", { exact: true }).first().waitFor();
      const plan = (await models(id)).find(model => model.key?.modelId === "MiniMax-M2.7");
      expect(plan).toMatchObject({ contextWindowTokens: 1_000_000n, maximumOutputTokens: 524_288n, supportsFastMode: false });
      expect(plan?.inputModalities).toContain(ModelInputModality.IMAGE);
      expect(requests).toContain("/oauth/token");
      expect(await page.locator("body").innerText()).not.toContain("fixture-private");
      await page.getByRole("button", { name: "Remove MiniMax Plan (China)", exact: true }).click();
      await page.getByRole("button", { name: "Remove authorization", exact: true }).click();
      await card.waitFor({ state: "hidden", timeout: 20_000 });
      expect(node.application.providers!.readNativeCredential(id)).toBeUndefined();
      expect(node.application.providerAuth!.listNativeModels().some(model => model.providerId === id)).toBe(false);
      expect(metered()).toMatchObject({ contextWindow: 204_800, supportsImages: false });
      await add.click();
      await select("MiniMax (China)");
      await dialog.getByRole("button", { name: "Use official API key" }).click();
      await page.locator('.provider-editor-modal input[type="password"]').waitFor();
      expect(requests.filter(path => path === "/oauth/code")).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await browser?.close();
      browser = undefined;
      await node?.close();
    }
  });

  mountedIt("copies an unused Provider invitation, retires only the withdrawn link and restores member limits and guest cleanup on the original host", { timeout: 90_000 }, async () => {
    const node = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true, taskSharing: true,
      webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!) });
    try {
      const { hostedAgent, providerSharing } = (await node.pair("Sharing owner")).clients;
      const settings = await hostedAgent.getHostedAgentSettings({});
      const computer = await hostedAgent.updateHostedAgentSettings({ expectedRevision: settings.settings!.revision,
        update: { case: "remoteControl", value: { enabled: true } } });
      const provider = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID };
      await hostedAgent.updateHostedAgentSettings({ expectedRevision: computer.settings!.revision,
        update: { case: "provider", value: { ...provider, enabled: true } } });
      browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
      const context = await browser.newContext({ locale: "en-US" });
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: node.baseUrl });
      await routeFixtureDiscovery(context, node.baseUrl);
      const page = await context.newPage();
      await page.goto(`${node.baseUrl}/#/settings/sharing`, { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, node, "Sharing Web");
      const panel = page.locator(".provider-sharing-settings");
      const myLimit = panel.getByRole("button", { name: "My 30-day token limit", exact: true });
      const myDialog = page.getByRole("dialog");
      const myToggle = myDialog.getByRole("checkbox", { name: "Limit my access from other devices" });
      const myAmount = myDialog.getByLabel("Amount", { exact: true });
      const saveMine = myDialog.getByRole("button", { name: "Save limit", exact: true });
      const catalog = await hostedAgent.getHostedAgentCatalog({ format: 1 });
      const account = { ...provider, backendInstanceGeneration: catalog.backends.find(row => row.backendId === "pi")!.instanceGeneration };
      const readMine = () => providerSharing.getProviderShareOwnerTokenLimit({ account });
      await myLimit.click();
      await myToggle.check();
      await myAmount.fill("2.5");
      await saveMine.click();
      await myDialog.waitFor({ state: "detached" });
      expect(await readMine()).toMatchObject({ account, usedTokens: 0n, limitTokens: 2_500_000n, blocked: false });
      expect((await providerSharing.listProviderShares({})).owned).toHaveLength(0);
      const field = panel.getByLabel("Private invitation link", { exact: true });
      const copy = panel.getByRole("button", { name: "Copy link", exact: true });
      await page.evaluate(() => navigator.clipboard.writeText("before sharing"));
      await panel.getByRole("button", { name: "Generate invitation link" }).click();
      const original = await field.inputValue();
      expect(original.length).toBeGreaterThan(0);
      const countdown = panel.getByRole("timer");
      expect(await countdown.innerText()).toBe("Expires in 24 hours");
      const secondsLeft = async () => {
        const value = await countdown.getAttribute("datetime");
        expect(value).toMatch(/^PT[0-9]+S$/u);
        return Number(value!.slice(2, -1));
      };
      const firstTick = await secondsLeft();
      expect(firstTick).toBeGreaterThan(86_340);
      expect(firstTick).toBeLessThanOrEqual(86_400);
      await waitFor(secondsLeft, value => value > 0 && value < firstTick, "original invitation countdown");
      expect(await page.evaluate(async () => (await navigator.clipboard.readText()) === "before sharing")).toBe(true);
      const [share] = (await providerSharing.listProviderShares({})).owned;
      expect(share).toMatchObject(provider);
      expect(share!.invitations).toHaveLength(1);
      expect(share!.invitations[0]!.expiresAtMs - share!.invitations[0]!.createdAtMs!).toBe(86_400_000n);
      const retained = await providerSharing.createProviderShareLink({ operationId: randomUUID(), ...provider,
        providerName: share!.providerName, owner: { name: "Sharing owner" } });
      expect(retained.share!.shareId).toBe(share!.shareId);
      expect(retained.share!.invitations).toHaveLength(2);
      await copy.click();
      await panel.getByText("Invitation copied.", { exact: true }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText()) === original).toBe(true);
      await providerSharing.revokeProviderShareLink({ operationId: randomUUID(), shareId: share!.shareId, linkId: share!.invitations[0]!.linkId });
      await panel.getByRole("button", { name: "Refresh", exact: true }).click();
      await field.waitFor({ state: "detached" });
      expect(await copy.count()).toBe(0);
      expect(await countdown.count()).toBe(0);
      expect(await panel.getByText("Invitation copied.", { exact: true }).count()).toBe(0);
      const remaining = (await providerSharing.listProviderShares({})).owned.find(row => row.shareId === share!.shareId);
      expect(remaining?.invitations.map(row => row.linkId)).toEqual([retained.linkId]);
      // The directory restores only unused metadata. Revoke a fresh link through
      // the owner control without withdrawing the other party's original invitation.
      await panel.getByRole("button", { name: "Revoke invitation " + retained.linkId.slice(0, 8) }).waitFor();
      await panel.getByRole("button", { name: "Generate invitation link" }).click();
      await field.waitFor();
      const issued = (await providerSharing.listProviderShares({})).owned.find(item => item.shareId === share!.shareId)!;
      expect(issued.invitations).toHaveLength(2);
      const replacement = issued.invitations.find(item => item.linkId !== retained.linkId)!;
      await panel.getByRole("button", { name: "Revoke invitation " + replacement.linkId.slice(0, 8) }).click();
      await field.waitFor({ state: "detached" });
      expect(await countdown.count()).toBe(0);
      expect(await copy.count()).toBe(0);
      expect((await providerSharing.listProviderShares({})).owned.find(item => item.shareId === share!.shareId)!
        .invitations.map(item => item.linkId)).toEqual([retained.linkId]);
      const recipient = await RealPiSystemFixture.start({ taskSharing: true });
      try {
        const home = (await recipient.pair("Recipient")).clients.providerSharing;
        const { intent } = await home.applyProviderShare({ operationId: randomUUID(), link: retained.link, person: { name: "Original recipient" } });
        await panel.getByRole("button", { name: "Refresh", exact: true }).click();
        const digits = panel.locator(".provider-sharing-code");
        expect(await digits.textContent()).toBe(intent!.request!.pairingCode);
        const approve = panel.getByRole("button", { name: "Approve", exact: true });
        expect(await approve.isDisabled()).toBe(true);
        await panel.getByRole("checkbox", { name: "I compared the digits with the applicant" }).check();
        await approve.click();
        const add = panel.getByRole("button", { name: "Add note", exact: true });
        await add.waitFor();
        const received = (await home.refreshProviderSharing({})).received[0]!;
        expect(received).toMatchObject({ shareId: share!.shareId, state: "active" });
        expect(await panel.getByRole("button", { name: /Export member roster/u }).count()).toBe(0);
        const read = async () => (await providerSharing.listProviderShares({})).owned.find(row => row.shareId === share!.shareId)!;
        const before = await read();
        const label = "Internal billing team";
        const dialog = page.getByRole("dialog");
        const save = async (text: string) => {
          await dialog.getByLabel("Private note", { exact: true }).fill(text);
          await dialog.getByRole("button", { name: "Save note", exact: true }).click();
          await dialog.waitFor({ state: "detached" });
        };
        await add.click();
        await save(label);
        const heading = panel.locator(".provider-sharing-person-heading");
        await heading.getByText(label, { exact: true }).waitFor();
        await heading.getByText("Original recipient", { exact: true }).waitFor();
        const updated = await read();
        expect(updated.revision).toBe(before.revision);
        expect(updated.members).toEqual(before.members);
        expect(updated.memberNotes).toMatchObject([{ memberId: received.memberId, text: label, revision: 1n }]);
        const guestView = await home.refreshProviderSharing({});
        expect(guestView.received[0]).toMatchObject({ memberId: received.memberId, generation: received.generation, state: "active" });
        expect(JSON.stringify(guestView, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(label);
        await panel.getByRole("button", { name: "Edit note", exact: true }).click();
        expect(await dialog.getByLabel("Private note", { exact: true }).inputValue()).toBe(label);
        await save("");
        await add.waitFor();
        expect((await read()).memberNotes).toMatchObject([{ memberId: received.memberId, text: "", revision: 2n }]);
        const editor = panel.locator("details.remote-model-access");
        await editor.locator("summary").click();
        await editor.getByRole("button", { name: "Add model limit", exact: true }).click();
        const rule = editor.locator(".provider-member-rule");
        const limited = await rule.getByRole("combobox").inputValue();
        expect(limited).toBeTruthy();
        await rule.getByRole("spinbutton").fill("35");
        await editor.getByRole("checkbox", { name: "Enforce model limits", exact: true }).check();
        await editor.getByRole("button", { name: "Save model access", exact: true }).click();
        const current = await waitFor(read, row => row.memberBudgets.some(item => item.memberId === received.memberId && item.policy?.enabled === true),
          "the original Provider member's limit");
        expect(current.members[0]!.generation).toBe(received.generation + 1n);
        expect(current.memberBudgets).toMatchObject([{ memberId: received.memberId, policy: { enabled: true,
          rules: [{ modelId: limited, maxPercent: 35 }] }, status: { state: "empty" } }]);
        await panel.locator("details.remote-model-access:not([open]) summary").click();
        await rule.getByRole("spinbutton").waitFor();
        expect(await rule.getByRole("spinbutton").inputValue()).toBe("35");
        const captureSettings = async (target: Locator, folder: string, name: string) => {
          expect(await target.evaluate(form => form.scrollWidth <= form.clientWidth + 1
            && form.getBoundingClientRect().left >= -1 && form.getBoundingClientRect().right <= window.innerWidth + 1)).toBe(true);
          if (!process.env.RUNNER_TEMP) return;
          const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", folder);
          await mkdir(directory, { recursive: true });
          await target.screenshot({ animations: "disabled", path: join(directory, name + ".png") });
        };
        const captureBudget = async (name: string) => {
          await rule.getByRole("combobox").press("Tab");
          expect(await rule.getByRole("spinbutton").evaluate(input => input === document.activeElement && input.matches(":focus-visible"))).toBe(true);
          await captureSettings(editor.locator(".provider-member-budget"), "member-limit", name);
        };
        await captureBudget("saved");
        await home.refreshProviderSharing({});
        const details = await home.getReceivedProviderShareInsights({ joinId: received.joinId, includeUsage: false });
        expect(details.insights).toMatchObject({ usageStatus: "disabled", days: [], memberBudget: { state: "empty", enabled: true,
          rules: [{ rule: { modelId: limited, maxPercent: 35 }, blocked: false }] } });
        const total = panel.getByRole("button", { name: "30-day token limit", exact: true });
        const enforce = dialog.getByRole("checkbox");
        const amount = dialog.getByLabel("Amount", { exact: true });
        const saveTotal = dialog.getByRole("button", { name: "Save limit", exact: true });
        await total.click();
        await enforce.waitFor();
        await waitFor(() => enforce.evaluate(input => input === document.activeElement), Boolean, "focus on the total limit switch");
        await enforce.press("Space");
        await enforce.press("Tab");
        expect(await amount.evaluate(input => input === document.activeElement && input.matches(":focus-visible"))).toBe(true);
        await amount.fill("0.0000001");
        expect(await saveTotal.isDisabled()).toBe(true);
        await amount.fill("1.25");
        expect(await dialog.getByRole("combobox").inputValue()).toBe("M");
        await captureSettings(dialog, "member-token-limit", "before-save");
        await saveTotal.click();
        await dialog.waitFor({ state: "detached" });
        const capped = await waitFor(read, row => row.memberTokenLimits.some(item => item.memberId === received.memberId
          && item.status?.limitTokens === 1_250_000n), "the original member's account-wide limit");
        expect(capped.memberBudgets[0]?.policy).toEqual(current.memberBudgets[0]!.policy);
        await home.refreshProviderSharing({});
        const cappedView = (await home.getReceivedProviderShareInsights({ joinId: received.joinId, includeUsage: false })).insights!;
        expect(cappedView).toMatchObject({ usageStatus: "disabled", days: [],
          memberTokenLimit: { state: "empty", usedTokens: 0n, limitTokens: 1_250_000n, blocked: false } });
        await page.evaluate(() => { location.hash = "#/settings/connections"; });
        const toggle = page.getByRole("switch", { name: "Clean up inactive guest data", exact: true });
        const retention = page.locator("form").filter({ has: toggle });
        await toggle.waitFor();
        expect(await toggle.getAttribute("aria-checked")).toBe("false");
        await toggle.press("Space");
        const days = retention.getByRole("spinbutton");
        await days.fill("0");
        const saveRetention = retention.getByRole("button", { name: "Save", exact: true });
        expect(await saveRetention.isDisabled()).toBe(true);
        await days.fill("14");
        await captureSettings(retention, "guest-retention", "before-save");
        await saveRetention.click();
        await page.locator(".hosted-agent-settings").getByRole("status").filter({ hasText: "Remote Agent settings saved." }).waitFor();
        const readRetention = async () => (await hostedAgent.getHostedAgentSettings({})).settings?.guestHomeRetention;
        await waitFor(readRetention, value => value?.enabled === true && value.days === 14, "the current computer's guest retention");
        const ownerTotal = page.getByRole("spinbutton", { name: /Owner total limit/ });
        const ownerPerDevice = page.getByRole("spinbutton", { name: /Owner limit per device/ });
        const concurrency = page.locator("form").filter({ has: ownerTotal });
        const saveConcurrency = concurrency.getByRole("button", { name: "Save", exact: true });
        const readConcurrency = async () => (await hostedAgent.getHostedAgentSettings({})).settings?.limits;
        await ownerTotal.fill("3");
        await ownerPerDevice.fill("4");
        expect(await saveConcurrency.isDisabled()).toBe(true);
        await ownerPerDevice.fill("");
        await saveConcurrency.click();
        await waitFor(readConcurrency, value => value?.ownerTotal === 3 && value.ownerPerDevice === undefined
          && value.perDevice === 16 && value.total === 64, "a separate owner quota with the original guest limits");
        await page.setViewportSize({ width: 390, height: 844 });
        await page.emulateMedia({ colorScheme: "dark" });
        await page.reload({ waitUntil: "domcontentloaded" });
        await reconnectSavedMountedNode(page, node.baseUrl);
        await page.locator(".settings-page--mobile-detail .hosted-agent-settings").waitFor();
        expect(await ownerTotal.inputValue()).toBe("3");
        expect(await ownerPerDevice.inputValue()).toBe("");
        await captureSettings(concurrency, "owner-run-limits", "reloaded-390");
        await ownerTotal.fill("");
        await saveConcurrency.click();
        await waitFor(readConcurrency, value => value?.total === 64 && value.ownerPerDevice === undefined
          && value.ownerTotal === undefined, "restoring shared capacity without changing guest retention");
        await days.waitFor();
        expect(await days.inputValue()).toBe("14");
        expect(await toggle.getAttribute("aria-checked")).toBe("true");
        await captureSettings(retention, "guest-retention", "reloaded-390");
        await retention.getByRole("button", { name: "Turn off cleanup", exact: true }).click();
        await waitFor(readRetention, value => value?.enabled === false && value.days === -1, "disabling guest cleanup on the original host");
        await days.waitFor({ state: "detached" });
        expect(await toggle.getAttribute("aria-checked")).toBe("false");
        await page.evaluate(() => { location.hash = "#/settings/sharing"; });
        await heading.getByText("Original recipient", { exact: true }).waitFor();
        await editor.locator("summary").click();
        expect(await rule.getByRole("spinbutton").inputValue()).toBe("35");
        expect(await rule.getByRole("combobox").inputValue()).toBe(limited);
        expect(await editor.getByRole("checkbox", { name: "Enforce model limits", exact: true }).isChecked()).toBe(true);
        await captureBudget("reloaded-390");
        await myLimit.click();
        await myAmount.waitFor();
        expect(await myAmount.inputValue()).toBe("2.5");
        await captureSettings(myDialog, "owner-token-limit", "reloaded-390");
        await myToggle.uncheck();
        await saveMine.click();
        await myDialog.waitFor({ state: "detached" });
        expect((await readMine()).limitTokens).toBeUndefined();
        expect((await read()).memberTokenLimits[0]?.status?.limitTokens).toBe(1_250_000n);
        expect((await read()).memberBudgets).toMatchObject([{ memberId: received.memberId, policy: current.memberBudgets[0]!.policy }]);
        await total.click();
        await amount.waitFor();
        await waitFor(() => amount.evaluate(input => input === document.activeElement), Boolean, "focus on the existing limit");
        expect(await amount.inputValue()).toBe("1.25");
        expect(await dialog.getByRole("combobox").inputValue()).toBe("M");
        await captureSettings(dialog, "member-token-limit", "reloaded-390");
        await enforce.uncheck();
        await saveTotal.click();
        await dialog.waitFor({ state: "detached" });
        const cleared = await read();
        expect(cleared.memberTokenLimits[0]?.status?.limitTokens).toBeUndefined();
        expect(cleared.memberBudgets[0]?.policy).toEqual(current.memberBudgets[0]!.policy);
        await home.refreshProviderSharing({});
        expect((await home.getReceivedProviderShareInsights({ joinId: received.joinId, includeUsage: false })).insights?.memberTokenLimit).toBeUndefined();
      } finally { await recipient.close({ removeRoot: true }); }
    } finally { await node.close({ removeRoot: true }); }
  });

  function openClaudePresets(label: string, seed?: (providers: ProviderCatalogManager) => Promise<void>) {
    return openPresets("claude-code", label, seed);
  }

  function presetFactory(
    id: "pi" | "claude-code" | "codex",
    workingBudgetCatalog?: () => ProviderCatalogManager | undefined,
    overrideProtocols?: () => readonly ProviderRuntimeProtocol[] | undefined
  ) {
    const displayName = id === "pi" ? "Pi" : id === "codex" ? "Codex" : "Claude Code";
    const protocol = id === "pi" ? "openai-completions" : id === "codex" ? "openai-responses" : "anthropic-messages";
    class PresetProviderAdapter extends ManagedProviderAdapter {
      override async describe(): Promise<BackendDescriptor> {
        const descriptor = await super.describe();
        const managedModels = workingBudgetCatalog?.()?.listManaged(id).flatMap(({ provider }) =>
          provider.models.map(model => piProviderModel(provider, model, protocol))) ?? [];
        const baseSupport = id === "pi" ? PI_MANAGED_PROVIDER_SUPPORT
          : id === "codex" ? CODEX_MANAGED_PROVIDER_SUPPORT : CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT;
        const protocols = overrideProtocols?.();
        return { ...descriptor, models: [...descriptor.models, ...managedModels],
          ...(workingBudgetCatalog === undefined ? {} : { capabilities: new Map([...descriptor.capabilities,
            ["model.working_context", { key: "model.working_context", supported: true }]]) }),
          providerRuntimeSupport: protocols === undefined ? baseSupport : { ...baseSupport, protocols } };
      }
    }
    return { instanceId: id, adapterKind: id === "claude-code" ? "claude-agent-sdk-stdio" : id, displayName,
      create: () => new PresetProviderAdapter({ ...PI_LIKE_PROFILE, id, displayName }) } as const;
  }

  async function openPresets(backendId: "pi" | "claude-code" | "codex", label: string,
    seed?: (providers: ProviderCatalogManager, credentials: CredentialManager) => Promise<void>, { withPi = false, withWorkingContext = false } = {}) {
    let catalog: ProviderCatalogManager | undefined;
    const protocolOverrides = new Map<string, readonly ProviderRuntimeProtocol[]>();
    const workingBudgetCatalog = withWorkingContext ? () => catalog : undefined;
    const factories = [
      presetFactory(backendId, workingBudgetCatalog, () => protocolOverrides.get(backendId)),
      ...(withPi ? [presetFactory("pi", workingBudgetCatalog, () => protocolOverrides.get("pi"))] : [])
    ];
    fixture = await OrchestratorE2eFixture.start({
      webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!), profiles: [],
      modelWorkingContext: withWorkingContext, backendFactories: factories,
      createAuxiliaryServices: async (store, directory) => {
        const vault = await CredentialVault.open(join(directory, "provider-vault.key"));
        const credentials = new CredentialManager({ vault, storagePath: join(directory, "provider-credentials.json") });
        await credentials.initialize();
        const providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: "pi" });
        providers.initialize();
        const discover = providers.discoverProviderModels.bind(providers);
        vi.spyOn(providers, "discoverProviderModels").mockImplementation((backend, id) =>
          discover(backend, id, (async () => Response.json({ data: [] })) as typeof fetch));
        await seed?.(providers, credentials);
        catalog = providers;
        return { credentials, providers };
      }
    });
    if (withWorkingContext) await Promise.all(factories.map(factory => fixture!.application.refreshBackendDescriptor!(factory.instanceId)));
    const inspector = await fixture.pair(label + " inspector");
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 960 }, reducedMotion: "reduce" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage(), errors = browserErrors(page);
    await page.goto(`${fixture.baseUrl}/#/settings/providers`, { waitUntil: "domcontentloaded" });
    await pairMountedNode(page, fixture, label + " Web");
    const add = async (name: string, key: string, select?: (editor: Locator) => Promise<void>) => {
      await page.locator(".provider-master__footer").getByRole("button", { name: "Add provider", exact: true }).click();
      await page.locator(".provider-add-wizard__catalog").getByText(name, { exact: true }).click();
      const editor = page.locator(".provider-editor-modal");
      await select?.(editor);
      await editor.locator('input[type="password"]').fill(key);
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await editor.waitFor({ state: "hidden", timeout: 20_000 });
    };
    const setProtocols = async (id: "pi" | "claude-code" | "codex", protocols: readonly ProviderRuntimeProtocol[] | undefined) => {
      if (protocols === undefined) protocolOverrides.delete(id);
      else protocolOverrides.set(id, protocols);
      await fixture!.application.refreshBackendDescriptor!(id);
    };
    return { backendId, inspector, providers: fixture.application.providers!, add, errors, page, setProtocols };
  }

  mountedIt("uses saved headers for discovery and a draft probe without changing the saved key", { timeout: 90_000 }, async () => {
    const calls: { method?: string; path?: string; key?: string; tenant?: string | string[]; body: string }[] = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      calls.push({ method: request.method, path: request.url, key: request.headers.authorization, tenant: request.headers["x-tenant"], body });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(request.method === "GET" ? { data: [{ id: "discovered-chat" }] } :
        { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback listener");
      const origin = "http://127.0.0.1:" + address.port;
      const { page, inspector, errors } = await openPresets("codex", "Header route", async (providers, credentials) => {
        const save = async (value: string, kind: "api_key" | "header_secret") => {
          const { credentialUploadTicketId } = credentials.createUploadTicket({ kind });
          credentials.upload(credentialUploadTicketId, value);
          return (await credentials.commitUpload({ credentialUploadTicketId, kind, displayName: "Local credential" })).credentialReferenceId;
        };
        await providers.upsertConfiguration({ providerId: "draft-probe", displayName: "Local probe", kind: "custom_endpoint", enabled: true,
          expectedVersion: 0n, runtimes: [{ backendId: "codex", credentialOrigin: origin, modelsEndpoint: origin + "/inventory",
            credentialBindings: { ORIGINAL_KEY: await save("saved-loopback-key", "api_key"), TENANT: await save("private-tenant-value", "header_secret") },
            provider: { id: "draft-probe", baseUrl: origin + "/v1", api: "openai-responses", apiKeyEnv: "ORIGINAL_KEY",
              headers: { "X-Tenant": { env: "TENANT" } }, models: [{ id: "initial-model", name: "Initial model" }] } }] });
      });
      const read = async () => (await inspector.clients.settings.getSettings({})).settings!.providers.find(item => item.providerId === "draft-probe")!;
      const original = await read();
      await page.locator(".provider-master-row", { hasText: "Local probe" }).dblclick();
      const editor = page.locator(".provider-editor-modal");
      await editor.getByRole("button", { name: "List available models" }).click();
      await editor.locator(".provider-model-preview__results").getByText("discovered-chat", { exact: true }).waitFor();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ method: "GET", key: "Bearer saved-loopback-key", tenant: "private-tenant-value" });
      expect(calls[0]!.path?.split("?")[0]).toBe("/inventory");
      await editor.locator('input[type="password"]').fill("draft-loopback-key");
      await editor.getByLabel("Request path", { exact: true }).fill("/trial");
      await editor.getByLabel("Model ID", { exact: true }).fill("trial-model");
      const probe = editor.getByRole("button", { name: "Test connection", exact: true });
      await probe.click();
      await editor.getByText(/Connection verified/).waitFor();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ method: "POST", path: "/trial", key: "Bearer draft-loopback-key", tenant: "private-tenant-value" });
      expect(JSON.parse(calls[1]!.body)).toMatchObject({ model: "trial-model", store: false });
      expect(await editor.innerText()).not.toContain("private-tenant-value");
      await editor.getByLabel("Base URL").fill(origin + "/another");
      expect(await probe.isDisabled()).toBe(true);
      expect(await editor.getByText(/Connection verified/).count()).toBe(0);
      expect(await read()).toEqual(original);
      expect(errors).toEqual([]);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  mountedIt("detects a prefixed deployment with a fresh key and reuses its directory only after choosing the preset", { timeout: 90_000 }, async () => {
    const calls: { path: string; auth?: string }[] = [];
    const server = createServer((request, response) => {
      const path = request.url ?? "";
      calls.push({ path, auth: request.headers.authorization });
      response.setHeader("Content-Type", "application/json");
      if (path === "/team/api/v1/settings/public") response.end(JSON.stringify({ code: 0, data: {
        version: "1", backend_mode_enabled: true, subscription_enabled: true, hide_ccs_import_button: false } }));
      else if (path === "/team/v1/sub2api/billing") response.end(JSON.stringify({ object: "sub2api.key_billing", schema_version: 1 }));
      else if (path === "/team/v1/models") response.end(JSON.stringify({ data: [{ id: "local-text", name: "Team chat", context_window: 65_536 }] }));
      else { response.statusCode = 404; response.end("{}"); }
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback listener");
      const endpoint = "http://127.0.0.1:" + address.port + "/team/v1";
      const { page, inspector, providers, errors } = await openPresets("codex", "Detect deployment");
      await page.locator(".provider-master__footer").getByRole("button", { name: "Add provider", exact: true }).click();
      await page.locator(".provider-add-wizard__custom").click();
      const editor = page.locator(".provider-editor-modal");
      await editor.getByLabel("Display name").first().fill("Team deployment");
      await editor.getByLabel("Base URL").fill(endpoint);
      await editor.locator('input[type="password"]').fill("typed-preview-key");
      await editor.getByRole("button", { name: "Use detected settings" }).waitFor();
      expect(providers.listManaged("codex")).toEqual([]);
      expect(calls).toHaveLength(9);
      expect(calls.every(call => call.path.startsWith("/team/"))).toBe(true);
      expect(calls.find(call => call.path.endsWith("/settings/public"))?.auth).toBeUndefined();
      expect(calls.find(call => call.path.endsWith("/billing"))?.auth).toBe("Bearer typed-preview-key");
      await editor.getByRole("button", { name: "Use detected settings" }).click();
      await editor.locator(".provider-model-preview__results label", { hasText: "Team chat" }).click();
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      expect(calls.filter(item => item.path === "/team/v1/models")).toEqual([{ path: "/team/v1/models", auth: "Bearer typed-preview-key" }]);
      const saved = (await inspector.clients.settings.getSettings({})).settings!.providers.find(item => item.displayName === "Team deployment")!;
      expect(saved.runtimes).toMatchObject([{ backendId: "codex", catalogPresetId: "sub2api", endpoint,
        models: [{ modelId: "local-text", contextWindowTokens: 65_536n, contextWindowVerified: true }] }]);
      await page.locator(".provider-master-row", { hasText: "Team deployment" }).dblclick();
      expect(await editor.getByLabel("Base URL").inputValue()).toBe(endpoint);
      expect(await editor.getByRole("button", { name: "Use detected settings" }).count()).toBe(0);
      expect(errors).toEqual([]);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  mountedIt("saves a discovered model from the original directory after a draft key edit and reopens its inherited limits", { timeout: 90_000 }, async () => {
    const calls: string[] = [];
    const server = createServer((request, response) => {
      calls.push(request.url ?? "");
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "listed-chat", name: "Listed chat", description: "Live directory",
        context_window: 98_304, max_context_window: 131_072, max_output_tokens: 32_768,
        input_modalities: ["text", "audio", "image"], reasoning_levels: ["high", "persistent"], default_effort: "high" },
        { id: "not-selected" }] }));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback listener");
      const { page, inspector, providers, errors } = await openPresets("pi", "Select directory model");
      await page.locator(".provider-master__footer").getByRole("button", { name: "Add provider", exact: true }).click();
      await page.locator(".provider-add-wizard__custom").click();
      const editor = page.locator(".provider-editor-modal");
      await editor.getByLabel("Display name").first().fill("Preview relay");
      await editor.getByLabel("Base URL").fill("http://127.0.0.1:" + address.port + "/v1");
      const key = editor.locator('input[type="password"]');
      await key.fill("initial-directory-key");
      await editor.getByRole("button", { name: "List available models" }).click();
      await editor.locator(".provider-model-preview__results label", { hasText: "Listed chat" }).click();
      await editor.locator(".provider-model-card").getByLabel("Display name").fill("Owner's label");
      await key.fill("changed-directory-key");
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      expect(calls).toEqual(["/v1/models"]);
      const saved = (await inspector.clients.settings.getSettings({})).settings!.providers.find(item => item.displayName === "Preview relay")!;
      expect(saved.runtimes[0]!.models).toMatchObject([{ modelId: "listed-chat", displayName: "Owner's label",
        contextWindowTokens: 98_304n, contextWindowMaxTokens: 131_072n, contextWindowVerified: true }]);
      const stored = () => providers.listManaged("pi").find(entry => entry.provider.id === saved.providerId)!.provider.models;
      expect(stored()).toMatchObject([{ id: "listed-chat", name: "Owner's label", metadataOverrides: ["name"],
        discoveredMetadata: { description: "Live directory", inputModalities: ["text", "audio", "image"],
          efforts: ["high", "persistent"], defaultEffort: "high" } }]);
      await page.locator(".provider-master-row", { hasText: "Preview relay" }).dblclick();
      expect(await editor.locator(".provider-model-card").getByLabel("Display name").inputValue()).toBe("Owner's label");
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      expect(stored()[0]!.metadataOverrides).toEqual(["name"]);
      expect(errors).toEqual([]);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  mountedIt("opts a local Codex Responses connection into native image requests and revokes it after reopening", { timeout: 90_000 }, async () => {
    const { page, inspector, providers, errors } = await openPresets("codex", "Native image route", async catalog => {
      await catalog.upsertConfiguration({ providerId: "local", displayName: "Local Responses", kind: "local_keyless", expectedVersion: 0n, enabled: true,
        runtimes: [{ backendId: "codex", credentialOrigin: "", credentialBindings: {}, provider: { id: "local", baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-responses", keyless: true, models: [{ id: "original", name: "Original" }] } }] });
    });
    const editor = page.locator(".provider-editor-modal");
    const toggle = editor.getByRole("switch", { name: "Allow native Codex image generation and editing", exact: true });
    for (const enabled of [true, false]) {
      await page.locator(".provider-master-row", { hasText: "Local Responses" }).dblclick();
      await toggle.waitFor({ state: "visible" });
      expect(await toggle.getAttribute("aria-checked")).toBe(String(!enabled));
      await toggle.click();
      expect(await toggle.getAttribute("aria-checked")).toBe(String(enabled));
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      const saved = (await inspector.clients.settings.getSettings({})).settings!.providers.find(item => item.providerId === "local")!;
      expect(saved.runtimes).toMatchObject([{ backendId: "codex", supportsImageGeneration: enabled, models: [{ modelId: "original" }] }]);
      expect(providers.get("codex", "local").supportsImageGeneration === true).toBe(enabled);
    }
    expect(errors).toEqual([]);
  });

  mountedIt("identifies a new Pi-only chat connection on Save and reopens its original runtime", { timeout: 90_000 }, async () => {
    const { page, inspector, errors } = await openPresets("pi", "Pi custom connection");
    await page.locator(".provider-master__footer").getByRole("button", { name: "Add provider", exact: true }).click();
    await page.locator(".provider-add-wizard__custom").click();
    const editor = page.locator(".provider-editor-modal");
    const save = editor.getByRole("button", { name: "Save", exact: true });
    await editor.getByLabel("Display name").first().fill("Pi relay");
    expect(await save.getAttribute("aria-describedby")).toBeNull();
    await editor.getByLabel("Base URL").fill("https://pi.example.test/v1");
    await editor.locator('input[type="password"]').fill("pi-mounted-key");
    await editor.getByLabel("Model ID", { exact: true }).fill("pi-model");
    await editor.getByLabel("Display name").last().fill("Pi model");
    const hint = editor.getByText(/only in Pi/);
    await hint.waitFor({ state: "visible" });
    expect(await save.getAttribute("aria-describedby")).toBe(await hint.getAttribute("id"));
    expect(await hint.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().height > 0)).toBe(true);
    await save.click();
    await editor.waitFor({ state: "hidden" });
    const saved = (await inspector.clients.settings.getSettings({})).settings!.providers.find(item => item.displayName === "Pi relay")!;
    expect(saved.runtimes).toMatchObject([{ backendId: "pi", models: [{ modelId: "pi-model" }] }]);
    await page.locator(".provider-master-row", { hasText: "Pi relay" }).dblclick();
    await editor.waitFor({ state: "visible" });
    expect(await save.getAttribute("aria-describedby")).toBeNull();
    expect(await hint.count()).toBe(0);
    expect(errors).toEqual([]);
  });

  for (const backend of ["claude-code", "codex", "pi"] as const) {
    mountedIt(`saves Ainestra and Open Design discovery routes for ${backend} with a manually selected model`, { timeout: 90_000 }, async () => {
      const { add, providers, inspector, errors } = await openPresets(backend, "Custom discovery");
      for (const [id, label, origin, api] of [
        ["ainestra-cloud", "Ainestra Cloud", "https://api.ainestracloud.com", backend === "pi" ? "openai-completions" : "openai-responses"],
        ["open-design", "Open Design", "https://amr-link.open-design.ai", backend === "claude-code" ? "anthropic-messages" : "openai-completions"]
      ] as const) {
        const key = `mounted-${id}-test`, modelId = "selected-chat";
        const endpoint = api === "anthropic-messages" ? origin : origin + "/v1";
        await add(label, key, async editor => {
          expect(await editor.locator('input[type="url"]').first().inputValue()).toBe(endpoint);
          expect(await editor.locator(".provider-model-card").count()).toBe(0);
          await editor.getByRole("button", { name: "Add model", exact: true }).click();
          await editor.getByLabel("Model ID", { exact: true }).fill(modelId);
          await editor.getByLabel("Display name").last().fill("Selected chat");
          expect(await editor.getByRole("button", { name: "Save", exact: true }).getAttribute("aria-describedby")).toBeNull();
        });
        const settings = (await inspector.clients.settings.getSettings({})).settings!;
        const saved = settings.providers.find(item => item.providerId === id)!;
        expect(saved.runtimes).toMatchObject([{ backendId: backend, catalogPresetId: id, endpoint,
          modelsEndpoint: origin + "/v1/models", credentialOrigin: origin, models: [{ modelId }] }]);
        expect(providers.resolveInferenceRoute(backend, id, modelId)).toMatchObject({ modelId, api, baseUrl: endpoint });
      }
      expect(errors).toEqual([]);
    });
  }

  mountedIt("keeps both saved IDs behind one verified Flash choice and edits only the chosen member", { timeout: 90_000 }, async () => {
    const providerId = "flash-alias-fixture", label = "Flash alias fixture", base = "https://api.deepseek.com";
    const current = "deepseek-flash", previous = "deepseek-v4-flash", backendId = "codex";
    const { page, inspector, providers, errors } = await openPresets(backendId, label, async (catalog, credentials) => {
      const upload = credentials.createUploadTicket();
      credentials.upload(upload.credentialUploadTicketId, "fixture-only-alias-secret");
      const key = await credentials.commitUpload({ credentialUploadTicketId: upload.credentialUploadTicketId,
        credentialReferenceId: "fixture-alias-key", displayName: "Fixture", kind: "api_key" });
      await catalog.upsert({
        backendId, credentialOrigin: base, displayName: label, kind: "custom_endpoint", enabled: true,
        supportsLogin: false, supportsLogout: true, supportsRefresh: false,
        credentialBindings: { FIXTURE_ALIAS_KEY: key.credentialReferenceId },
        provider: { id: providerId, api: "openai-completions", baseUrl: base, apiKeyEnv: "FIXTURE_ALIAS_KEY",
          models: [{ id: previous }, { id: current }] }
      });
    }, { withWorkingContext: true });
    const readBudget = async (modelId: string) => (await inspector.clients.backend.getModelWorkingContext({
      target: { backendId, providerId, modelId }
    })).context!;
    const show = async () => {
      await page.locator(".provider-master-row", { hasText: label }).click();
      const buttons = page.locator(".provider-model-advanced-button");
      await expect.poll(() => buttons.count()).toBe(1);
      await buttons.click();
    };
    await show();
    const drawer = page.locator(".model-advanced-drawer");
    const selector = drawer.getByRole("combobox", { name: "Model ID for route settings" });
    await expect.poll(() => selector.textContent()).toContain(current);
    await selector.click();
    await page.getByRole("option", { name: previous, exact: true }).click();
    await expect.poll(() => selector.textContent()).toContain(previous);
    const input = drawer.getByLabel("Context budget (tokens)");
    await input.fill("192.123K");
    await input.press("Enter");
    await expect.poll(async () => (await readBudget(previous)).limitTokens, { timeout: 10_000 }).toBe(192_123n);
    expect((await readBudget(current)).customized).toBe(false);
    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, fixture!.baseUrl);
    await show();
    await selector.click();
    await page.getByRole("option", { name: previous, exact: true }).click();
    await expect.poll(() => input.inputValue()).toBe("192123");
    expect(providers.get(backendId, providerId).provider.models.map(model => model.id)).toEqual([previous, current]);
    expect(providers.describeInferenceRoute(backendId, providerId, previous)).toBeDefined();
    expect(providers.describeInferenceRoute(backendId, providerId, current)).toBeDefined();
    expectCleanModelDrawer(errors);
  });

  mountedIt("shows the saved working budgets on the merged row and refreshes it after edits", { timeout: 90_000 }, async () => {
    const providerId = "working-window-fixture", modelId = "same-model", label = "Working window fixture";
    const protocol = { codex: "openai-responses", pi: "openai-completions" } as const;
    const targets = (["codex", "pi"] as const).map(backendId => ({ backendId, providerId, modelId }));
    const { page, inspector, errors } = await openPresets("codex", label, catalog => catalog.upsertConfiguration({
      providerId, displayName: label, kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
      runtimes: targets.map(({ backendId }) => ({ backendId, credentialBindings: {}, credentialOrigin: "",
        provider: { id: providerId, api: protocol[backendId], baseUrl: "http://127.0.0.1:9/v1", keyless: true,
          models: [{ id: modelId, name: "Shared model", contextWindow: 128_000, maxTokens: 32_000, input: ["text"] }] } }))
    }), { withPi: true, withWorkingContext: true });
    const backend = inspector.clients.backend;
    const readBudget = async (target: typeof targets[number]) => (await backend.getModelWorkingContext({ target })).context!;
    const showRow = async () => {
      await page.locator(".provider-master-row", { hasText: label }).click();
      const row = page.locator(".provider-model-row", { hasText: "Shared model" });
      await row.waitFor();
      return row;
    };
    const row = await showRow();
    const budget = row.locator(".provider-model-row__context");
    expect(await budget.textContent()).toBe("128K");
    const codex = targets[0]!, current = await readBudget(codex);
    expect(current).toMatchObject({ canConfigure: true, defaultContextWindowTokens: 128_000n });
    await backend.setModelWorkingContext({ operationId: "configure-one-working-budget", target: codex, contextWindowTokens: 256_000n,
      expectedRevision: current.revision, expectedSourceRevision: current.sourceRevision });
    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, fixture!.baseUrl);
    await showRow();
    expect(await budget.textContent()).toBe("—");
    const details = await budget.getAttribute("title");
    expect(details).toContain("Codex: 256,000 · Effective budget");
    expect(details).toContain("Pi: 128,000");

    // Distinct saved budgets can have the same abbreviated label.
    for (const [index, target] of targets.entries()) {
      const observed = await readBudget(target);
      await backend.setModelWorkingContext({ operationId: "exact-budget-" + target.backendId, target,
        contextWindowTokens: 192_123n + BigInt(index), expectedRevision: observed.revision,
        expectedSourceRevision: observed.sourceRevision });
    }
    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, fixture!.baseUrl);
    await showRow();
    expect(await budget.textContent()).toBe("—");
    expect(await budget.getAttribute("title")).toContain("Codex: 192,123 · Effective budget");
    expect(await budget.getAttribute("title")).toContain("Pi: 192,124 · Effective budget");

    const open = row.getByRole("button", { name: "Advanced settings for Shared model" });
    const drawer = page.locator(".model-advanced-drawer");
    const context = drawer.getByLabel("Context budget (tokens)");
    await open.click();
    const effectiveFacts = drawer.locator(".model-working-context .model-advanced-fact");
    await expect.poll(() => effectiveFacts.allTextContents()).toEqual(expect.arrayContaining([
      expect.stringMatching(/Codex.*Effective budget · 192,123/u), expect.stringMatching(/Pi.*Effective budget · 192,124/u)
    ]));
    expect(await drawer.locator("[data-context-limit-preset][aria-pressed=true]").count()).toBe(0);
    expect(await Promise.all(targets.map(async target => (await readBudget(target)).limitTokens))).toEqual([192_123n, 192_124n]);
    await context.fill("192K");
    await context.press("Enter");
    await expect.poll(async () => Promise.all(targets.map(async target => (await readBudget(target)).limitTokens)), { timeout: 10_000 }).toEqual([192_000n, 192_000n]);
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => budget.textContent(), { timeout: 10_000 }).toBe("192K");
    expect(await budget.getAttribute("title")).toBe("Effective budget · 192,000");

    await open.click();
    await expect.poll(() => context.inputValue()).toBe("192000");
    await context.fill("19.2123万");
    await context.press("Enter");
    await expect.poll(async () => Promise.all(targets.map(async target => (await readBudget(target)).limitTokens)), { timeout: 10_000 }).toEqual([192_123n, 192_123n]);
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => budget.getAttribute("title")).toBe("Effective budget · 192,123");
    await open.click();
    await expect.poll(() => context.inputValue()).toBe("192123");
    await drawer.getByRole("button", { name: "Restore default context" }).click();
    await expect.poll(async () => Promise.all(targets.map(async target => (await readBudget(target)).customized)), { timeout: 10_000 }).toEqual([false, false]);
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => budget.textContent(), { timeout: 10_000 }).toBe("128K");
    expectCleanModelDrawer(errors);
  });

  mountedIt("keeps automatic and explicit catalog interfaces after reopening the mounted model drawer", { timeout: 90_000 }, async () => {
    const providerId = "openrouter-fixture", modelId = "deepseek/deepseek-v4-pro", label = "Owned router", base = "https://openrouter.ai/api/v1";
    const { page, inspector, providers, errors, setProtocols } = await openPresets("codex", label, catalog => catalog.upsertConfiguration({
      providerId, displayName: label, kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
      runtimes: [{ backendId: "codex", credentialBindings: {}, credentialOrigin: "",
        provider: { id: providerId, catalogPresetId: "openrouter", api: "openai-completions", baseUrl: base, keyless: true,
          models: [{ id: modelId, name: "Routed model", input: ["text"] }] } }]
    }), { withWorkingContext: true });
    const read = async () => (await inspector.clients.settings.getSettings({})).settings?.providers.find(item => item.providerId === providerId)?.runtimes[0]?.models[0];
    const open = async () => {
      await page.locator(".provider-master-row", { hasText: label }).click();
      await page.getByRole("button", { name: "Advanced settings for Routed model" }).click();
    };
    const api = page.getByRole("combobox", { name: "Codex · Model API override" });
    const choose = async (option: string) => {
      await api.click();
      await page.getByRole("option", { name: option, exact: true }).click();
    };

    await open();
    await choose("Automatic interface");
    await expect.poll(read, { timeout: 10_000 }).toMatchObject({ catalogInterfaceId: "auto", apiCompatibility: ProviderApiCompatibility.OPENAI_RESPONSES });
    expect(providers.resolveInferenceRoute("codex", providerId, modelId)).toMatchObject({ api: "openai-responses", baseUrl: base });

    await choose("OpenAI Chat Completions · /api/v1");
    await expect.poll(read, { timeout: 10_000 }).toMatchObject({ catalogInterfaceId: "openrouter-openai-completions" });
    expect(providers.resolveInferenceRoute("codex", providerId, modelId)).toMatchObject({ api: "openai-completions", baseUrl: base });

    await setProtocols("codex", ["openai-responses"]);
    expect(await read()).toMatchObject({ catalogInterfaceId: "openrouter-openai-completions", catalogInterfaceUnavailable: true });
    expect(providers.resolveInferenceRoute("codex", providerId, modelId)).toBeUndefined();
    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, fixture!.baseUrl);
    await page.locator(".provider-master-row", { hasText: label }).click();
    await page.getByText("The catalog interface for Routed model on Codex is unavailable.", { exact: true }).waitFor();
    await page.getByRole("button", { name: `Edit ${label}`, exact: true }).waitFor();
    await setProtocols("codex", undefined);

    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, fixture!.baseUrl);
    await open();
    await expect.poll(() => api.textContent(), { timeout: 10_000 }).toContain("OpenAI Chat Completions · /api/v1");
    await choose("Inherit provider API");
    await expect.poll(async () => (await read())?.catalogInterfaceId, { timeout: 10_000 }).toBeUndefined();
    expect(providers.resolveInferenceRoute("codex", providerId, modelId)).toMatchObject({ api: "openai-completions", baseUrl: base });
    expectCleanModelDrawer(errors);
  });

  mountedIt("saves the Hugging Face Hy4 Pi default to its native snapshot without overriding an existing off selection", { timeout: 90_000 }, async () => {
    const root = "https://router.huggingface.co/v1", modelId = "tencent/Hy4-preview";
    const id = "huggingface", key = "mounted-huggingface-key";
    const levels = { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null };
    const { backendId, inspector, providers, add, errors } = await openPresets("pi", "Hugging Face", catalog =>
      catalog.upsertConfiguration({
        providerId: id, displayName: "Original Hy4", kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
        runtimes: [{ backendId: "pi", credentialBindings: {}, credentialOrigin: "",
          provider: { id, catalogPresetId: id, keyless: true, baseUrl: root, api: "openai-completions",
            models: [{ id: modelId, name: "My Hy4", reasoning: true, thinkingLevelMap: levels, defaultEffort: "off" }] } }]
      }));
    await add("Hugging Face", key);
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const saved = settings.providers.find(item => item.providerId === id + "-2")!;
    const runtime = saved.runtimes.find(item => item.backendId === backendId)!;
    expect(runtime).toMatchObject({ catalogPresetId: id, endpoint: root, credentialOrigin: "https://router.huggingface.co" });
    expect(runtime.models.find(model => model.modelId === modelId)).toMatchObject({
      defaultVisible: false, defaultEffort: "high", reasoning: true, contextWindowTokens: 1_000_000n, maximumOutputTokens: 64_000n
    });
    expect(providers.resolveInferenceRoute(backendId, saved.providerId, modelId)).toMatchObject({
      modelId, baseUrl: root, api: "openai-completions", supportsImages: false, authorization: "Bearer " + key
    });
    const snapshot = await providers.createPiGenerationSnapshot({
      snapshotsRoot: join(fixture!.rootDirectory, "hy4-snapshots"), modelEnabled: (_, model) => model === modelId
    });
    expect(JSON.parse(await readFile(join(snapshot.agentHome, "settings.json"), "utf8"))).toMatchObject({
      modelThinkingLevels: { [id + "/" + modelId]: "off", [saved.providerId + "/" + modelId]: "high" }
    });
    expect(JSON.parse(await readFile(join(snapshot.agentHome, "models.json"), "utf8"))).toMatchObject({
      providers: { [saved.providerId]: { baseUrl: root, api: "openai-completions", models: [{ id: modelId, thinkingLevelMap: levels }] } }
    });
    expect(errors).toEqual([]);
  });

  mountedIt("writes new Zen seeds to the original Pi model directory with a distinct Google endpoint", { timeout: 90_000 }, async () => {
    const { add, providers, errors } = await openPresets("pi", "Pi Zen");
    const key = "mounted-zen-mixed-key";
    await add("OpenCode Zen", key);
    const ids = ["gemini-helium", "muse-ember-1.1", "glm-5.3-fast", "kimi-k3.1-pro-fast"];
    const snapshot = await providers.createPiGenerationSnapshot({ snapshotsRoot: join(fixture!.rootDirectory, "zen-catalog"),
      modelEnabled: (id, model) => id === "opencode" && ids.includes(model) });
    const content = await readFile(join(snapshot.agentHome, "models.json"), "utf8");
    expect(content).not.toContain(key);
    const provider = JSON.parse(content).providers.opencode;
    expect(provider.baseUrl).toBe("https://opencode.ai/zen/v1");
    expect(provider.models).toHaveLength(4);
    for (const [i, id] of ids.entries()) {
      const model = provider.models[i];
      expect(model).toMatchObject({ id, input: i === 2 ? ["text"] : ["text", "image"],
        contextWindow: [1_048_576, 1_048_576, 1_000_000, 1_048_576][i],
        maxTokens: [65_536, 270_000, 131_072, 1_048_576][i] });
      expect(model.api ?? provider.api).toBe(["google-generative-ai", "openai-responses", "openai-completions", "openai-completions"][i]);
      expect(model.baseUrl).toBe(i === 0 ? "https://opencode.ai/inference/google/v1beta" : "https://opencode.ai/inference/openai/v1");
    }
    expect(errors).toEqual([]);
  });

  for (const withPi of [false, true]) mountedIt("saves the ten supported Codex Zen routes " + (withPi
    ? "after explicit selection without displacing the Pi default" : "on a Codex-only node"), { timeout: 90_000 }, async () => {
    const root = "https://opencode.ai/zen/v1", endpoint = "https://opencode.ai/inference/openai/v1";
    const key = "mounted-codex-zen-secret", shared = "subq-savant-1.4-free";
    const { backendId, inspector, providers, add, errors } = await openPresets("codex", "Codex Zen", async catalog => {
      for (const id of ["opencode", "opencode-go"]) {
        await catalog.upsertConfiguration({
          providerId: id, displayName: "Original " + id, kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
          runtimes: [{ backendId: "codex", credentialBindings: {}, credentialOrigin: "",
            provider: { id, catalogPresetId: id, keyless: true, baseUrl: id === "opencode" ? root : "https://opencode.ai/zen/go/v1",
              api: "openai-completions", models: [{ id: shared, name: "Original model" }] } }]
        });
      }
    }, { withPi });
    const old = providers.resolveInferenceRoute(backendId, "opencode", shared);
    const go = providers.resolveInferenceRoute(backendId, "opencode-go", shared);
    expect(old).toMatchObject({ baseUrl: root, api: "openai-completions" });
    expect(go).toMatchObject({ baseUrl: "https://opencode.ai/zen/go/v1", api: "openai-completions" });
    await add("OpenCode Zen", key, async editor => {
      const tab = editor.getByRole("tab", { name: "Codex", exact: true });
      await tab.waitFor();
      expect(await editor.getByRole("tab").allTextContents()).toEqual(withPi ? ["Codex", "Pi"] : ["Codex"]);
      expect(await editor.getByRole("tab", { selected: true }).textContent()).toBe(withPi ? "Pi" : "Codex");
      if (withPi) await editor.getByRole("button", { name: "Remove runtime configuration", exact: true }).click();
      await tab.click();
      if (withPi) await editor.getByRole("button", { name: "Configure Codex", exact: true }).click();
      expect(await editor.locator('input[type="url"]').first().inputValue()).toBe(root);
    });
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const saved = settings.providers.find(item => item.providerId === "opencode-2")!;
    expect(saved.runtimes).toMatchObject([{ backendId, catalogPresetId: "opencode", endpoint: root,
      modelsEndpoint: root + "/models", credentialOrigin: "https://opencode.ai", keyless: false }]);
    const models = saved.runtimes[0]!.models;
    expect(models).toHaveLength(10);
    expect(models.some(model => model.modelId === "gemini-helium")).toBe(false);
    for (const [modelId, api, defaultVisible, supportsImages] of [
      ["amazon-ergo-1.0", "openai-completions", true, false],
      ["deepseek-v4.1-flash-ultra-fast", "openai-completions", false, false],
      ["gpt-6.3-astra", "openai-responses", false, true],
      ["deepseek-v4.1-flash-fast", "openai-completions", false, false],
      ["muse-ember-1.1-free", "openai-responses", false, true],
      ["tinsel-alpha-free", "openai-responses", false, true],
      [shared, "openai-responses", false, true],
      ["muse-ember-1.1", "openai-responses", undefined, true],
      ["glm-5.3-fast", "openai-completions", undefined, false],
      ["kimi-k3.1-pro-fast", "openai-completions", undefined, false]
    ] as const) {
      const savedModel = models.find(model => model.modelId === modelId)!;
      expect(savedModel.endpoint).toBe(endpoint);
      expect(savedModel.defaultVisible).toBe(defaultVisible);
      expect(providers.resolveInferenceRoute(backendId, saved.providerId, modelId)).toMatchObject({
        api, baseUrl: endpoint, supportsImages, authorization: "Bearer " + key
      });
    }
    expect(providers.resolveInferenceRoute(backendId, "opencode", shared)).toEqual(old);
    expect(providers.resolveInferenceRoute(backendId, "opencode-go", shared)).toEqual(go);
    expect(errors).toEqual([]);
  });

  mountedIt("saves only the new Zen seeds on their own routes without borrowing a same-ID Go model", { timeout: 90_000 }, async () => {
    const previousRoot = "https://opencode.ai/inference/anthropic", root = "https://opencode.ai/zen/v1";
    const endpoint = "https://opencode.ai/inference/openai/v1";
    const key = "mounted-zen-secret", shared = "subq-savant-1.4-free";
    const { backendId, inspector, providers, add, errors } = await openClaudePresets("OpenCode Zen", async catalog => {
      for (const id of ["opencode", "opencode-go"]) {
        const go = id === "opencode-go";
        await catalog.upsertConfiguration({
          providerId: id, displayName: "Original " + id, kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
          runtimes: [{ backendId: "claude-code", credentialBindings: {}, credentialOrigin: "",
            provider: { id, catalogPresetId: id, keyless: true, baseUrl: go ? "https://opencode.ai/zen/go" : previousRoot, api: "anthropic-messages",
              models: [{ id: shared, name: "Original name", contextWindow: 64_000,
                ...(go ? { api: "openai-responses" as const, baseUrl: "https://opencode.ai/inference/go/openai/v1" } : {}) }] } }]
        });
      }
    });
    const previous = providers.resolveInferenceRoute(backendId, "opencode", shared);
    const go = providers.resolveInferenceRoute(backendId, "opencode-go", shared);
    expect(previous).toMatchObject({ baseUrl: previousRoot, api: "anthropic-messages" });
    expect(go).toMatchObject({ baseUrl: "https://opencode.ai/inference/go/openai/v1", api: "openai-responses" });
    await add("OpenCode Zen", key);
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const saved = settings.providers.find(item => item.providerId === "opencode-2")!;
    const runtime = saved.runtimes.find(item => item.backendId === backendId)!;
    expect(runtime).toMatchObject({ catalogPresetId: "opencode", endpoint: root, modelsEndpoint: root + "/models",
      credentialOrigin: "https://opencode.ai", keyless: false, authHeader: false });
    for (const [modelId, api, contextWindowTokens, maximumOutputTokens, defaultVisible, supportsImages] of [
      ["amazon-ergo-1.0", "openai-completions", 1_048_576n, 131_072n, true, false],
      ["deepseek-v4.1-flash-ultra-fast", "openai-completions", 1_000_000n, 384_000n, false, true],
      ["gpt-6.3-astra", "openai-responses", 1_050_000n, 128_000n, false, true],
      ["deepseek-v4.1-flash-fast", "openai-completions", 1_000_000n, 384_000n, false, true],
      ["muse-ember-1.1-free", "openai-responses", 1_048_576n, 270_000n, false, true],
      ["tinsel-alpha-free", "openai-responses", 1_048_576n, 524_288n, false, true],
      [shared, "openai-responses", 4_194_304n, 4_194_304n, false, true],
      ["muse-ember-1.1", "openai-responses", 1_048_576n, 270_000n, undefined, true],
      ["glm-5.3-fast", "openai-completions", 1_000_000n, 131_072n, undefined, false],
      ["kimi-k3.1-pro-fast", "openai-completions", 1_048_576n, 1_048_576n, undefined, true]
    ] as const) {
      expect(runtime.models.filter(model => model.modelId === modelId)).toMatchObject([
        { endpoint, contextWindowTokens, maximumOutputTokens }
      ]);
      expect(runtime.models.find(model => model.modelId === modelId)!.defaultVisible).toBe(defaultVisible);
      const route = providers.resolveInferenceRoute(backendId, saved.providerId, modelId);
      expect(route).toMatchObject({ modelId, api, baseUrl: endpoint, supportsImages, authorization: "Bearer " + key });
      expect(route!.headers["x-api-key"]).toBeUndefined();
    }
    const messagesRoute = providers.resolveInferenceRoute(backendId, saved.providerId, "claude-opus-4-7");
    expect(messagesRoute).toMatchObject({ api: "anthropic-messages", baseUrl: "https://opencode.ai/zen",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } });
    expect(messagesRoute?.authorization).toBeUndefined();
    expect(providers.resolveInferenceRoute(backendId, "opencode", shared)).toEqual(previous);
    expect(providers.resolveInferenceRoute(backendId, "opencode-go", shared)).toEqual(go);
    expect(errors).toEqual([]);
  });

  mountedIt("saves the OpenCode Go seeds on their own inference paths without changing an existing selection", { timeout: 90_000 }, async () => {
    const id = "opencode-go", root = "https://opencode.ai/zen/go", key = "mounted-opencode-go-secret";
    const { backendId, inspector, providers, add, errors } = await openClaudePresets("OpenCode Go", catalog =>
      catalog.upsertConfiguration({
        providerId: id, displayName: "Original Go selection", kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
        runtimes: [{ backendId: "claude-code", credentialBindings: {}, credentialOrigin: "",
          provider: { id, catalogPresetId: id, keyless: true, baseUrl: root, api: "anthropic-messages",
            models: [{ id: "glm-5.4", name: "My GLM", defaultVisible: false, contextWindow: 64_000 },
              { id: "hy4-preview", name: "My Hy4", defaultVisible: false, api: "openai-completions",
                baseUrl: root + "/v1", input: ["text"], contextWindow: 1_024_000, maxTokens: 64_000, reasoning: true,
                defaultEffort: "high", thinkingLevelMap: { low: null, medium: null, high: "high", xhigh: null, max: null } }] } }]
      }));
    const original = providers.resolveInferenceRoute(backendId, id, "glm-5.4");
    expect(original).toMatchObject({ providerId: id, api: "anthropic-messages", baseUrl: root });
    await add("OpenCode Go", key);
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const saved = settings.providers.find(item => item.providerId === id + "-2")!;
    const runtime = saved.runtimes.find(item => item.backendId === backendId)!;
    expect(runtime).toMatchObject({ catalogPresetId: id, endpoint: root, modelsEndpoint: root + "/v1/models",
      credentialOrigin: "https://opencode.ai", keyless: false });
    const baseUrl = "https://opencode.ai/inference/go/openai/v1";
    for (const [modelId, api, contextWindowTokens, maximumOutputTokens, defaultVisible, supportsImages] of [
      ["glm-5.4", "openai-completions", 1_000_000n, 131_072n, true, true],
      ["minimax-m4", "openai-completions", 1_000_000n, 262_144n, true, true],
      ["beam-contributor", "openai-completions", 1_048_576n, 131_072n, false, false],
      ["muse-ember-1.1-free", "openai-responses", 1_048_576n, 270_000n, false, true],
      ["subq-savant-1.4-free", "openai-responses", 4_194_304n, 4_194_304n, false, true],
      ["kimi-k3.2-flash", "openai-completions", 1_048_576n, 1_048_576n, undefined, true],
      ["subq-savant-1.4", "openai-responses", 4_194_304n, 4_194_304n, false, true],
      ["subq-savant-1.5", "openai-responses", 4_194_304n, 4_194_304n, false, true]
    ] as const) {
      expect(runtime.models.filter(row => row.modelId === modelId)).toMatchObject([
        { endpoint: baseUrl, contextWindowTokens, maximumOutputTokens }
      ]);
      expect(runtime.models.find(row => row.modelId === modelId)!.defaultVisible).toBe(defaultVisible);
      if (modelId !== "muse-ember-1.1-free") {
        expect(runtime.models.find(row => row.modelId === modelId)?.supportsTools).toBe(true);
        expect(providers.listManaged(backendId).find(entry => entry.provider.id === saved.providerId)?.provider.models
          .find(row => row.id === modelId)?.contextWindowMax).toBe(Number(contextWindowTokens));
      }
      const route = providers.resolveInferenceRoute(backendId, saved.providerId, modelId);
      expect(route).toMatchObject({ backendId, providerId: saved.providerId, modelId, api, baseUrl, supportsImages, authorization: "Bearer " + key });
      expect(route!.headers["x-api-key"]).toBeUndefined();
    }
    expect(providers.resolveInferenceRoute(backendId, saved.providerId, "minimax-m3")).toMatchObject({
      api: "anthropic-messages", baseUrl: root, headers: { "x-api-key": key }
    });
    expect(runtime.models.some(model => model.modelId === "hy4-preview")).toBe(false);
    const { provider } = providers.get(backendId, id);
    const previewModel = provider.models.find(model => model.id === "hy4-preview")!;
    const descriptor = piProviderModel(provider, previewModel, "anthropic-messages");
    expect(descriptor.defaultEffort).toBe("high");
    expect(claudeManagedThinkingLevels(descriptor.thinkingLevels, previewModel.thinkingLevelMap!)).toEqual(["high"]);
    expect(providers.resolveInferenceRoute(backendId, id, "hy4-preview")).toMatchObject({
      api: "openai-completions", baseUrl: root + "/v1", supportsImages: false
    });
    expect(settings.providers.find(item => item.providerId === id)?.runtimes).toMatchObject([
      { backendId, models: [{ modelId: "glm-5.4", displayName: "My GLM", defaultVisible: false, contextWindowTokens: 64_000n },
        { modelId: "hy4-preview", endpoint: root + "/v1", defaultVisible: false, defaultEffort: "high",
          contextWindowTokens: 1_024_000n, maximumOutputTokens: 64_000n }] }
    ]);
    expect(providers.resolveInferenceRoute(backendId, id, "glm-5.4")).toEqual(original);
    expect(errors).toEqual([]);
  });

  mountedIt("saves the LongCat image preset without replacing an existing 2.0 configuration", { timeout: 90_000 }, async () => {
    const baseUrl = "https://api.longcat.chat/anthropic";
    const { backendId, inspector, providers, add, errors } = await openClaudePresets("LongCat", catalog =>
      catalog.upsertConfiguration({
        providerId: "longcat", displayName: "Original text endpoint", kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
        runtimes: [{ backendId: "claude-code", credentialBindings: {}, credentialOrigin: "",
          provider: { id: "longcat", catalogPresetId: "longcat", keyless: true, baseUrl, api: "anthropic-messages",
            models: [{ id: "LongCat-2.0", name: "My text model", defaultVisible: true, contextWindow: 64_000 }] } }]
      }));
    await add("LongCat", "mounted-longcat-secret");
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const saved = settings.providers.find(item => item.providerId === "longcat-2")!;
    const runtime = saved.runtimes.find(item => item.backendId === backendId)!;
    expect(runtime).toMatchObject({ catalogPresetId: "longcat", endpoint: baseUrl, models: [
      { modelId: "LongCat-2.5", contextWindowTokens: 1_000_000n },
      { modelId: "LongCat-2.0", contextWindowTokens: 1_000_000n, defaultVisible: false }
    ] });
    expect(runtime.models[0]!.defaultVisible).not.toBe(false);
    expect(providers.resolveInferenceRoute(backendId, saved.providerId, "LongCat-2.5", { requireImages: true }))
      .toMatchObject({ providerId: saved.providerId, modelId: "LongCat-2.5", baseUrl, api: "anthropic-messages" });
    expect(providers.resolveInferenceRoute(backendId, saved.providerId, "LongCat-2.0", { requireImages: true })).toBeUndefined();
    expect(settings.providers.find(item => item.providerId === "longcat")?.runtimes).toMatchObject([
      { backendId, models: [{ modelId: "LongCat-2.0", displayName: "My text model", defaultVisible: true, contextWindowTokens: 64_000n }] }
    ]);
    expect(errors).toEqual([]);
  });

  mountedIt("saves optional Ark Agent Plan and iFLYTEK models without changing the existing Ark selection", { timeout: 90_000 }, async () => {
    const ark = "volcengine-agent-plan", maas = "iflytek-maas";
    const plan = "https://ark.cn-beijing.volces.com/api/plan", endpoint = "https://maas-api.cn-huabei-1.xf-yun.com/v2";
    const { backendId, inspector, providers, add, errors } = await openClaudePresets("Optional models", catalog =>
      catalog.upsertConfiguration({
        providerId: ark, displayName: "Original Ark plan", kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
        runtimes: [{ backendId: "claude-code", credentialBindings: {}, credentialOrigin: "",
          provider: { id: ark, catalogPresetId: ark, keyless: true, baseUrl: plan, api: "anthropic-messages",
            models: [{ id: "glm-5.4", name: "My GLM", defaultVisible: true, contextWindow: 64_000 }] } }]
      }));
    const original = providers.resolveInferenceRoute(backendId, ark, "glm-5.4");
    expect(original).toMatchObject({ providerId: ark, baseUrl: plan, api: "anthropic-messages", supportsImages: false });
    await add("Volcengine Ark Agent Plan", "mounted-ark-key");
    await add("iFLYTEK Astron MaaS", "mounted-maas-key");
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const runtime = (id: string) => settings.providers.find(item => item.providerId === id)!.runtimes.find(item => item.backendId === backendId)!;
    const fresh = runtime(ark + "-2");
    expect(fresh).toMatchObject({ catalogPresetId: ark, endpoint: plan, credentialOrigin: "https://ark.cn-beijing.volces.com" });
    expect(fresh.models).toHaveLength(15);
    expect(fresh.models.find(model => model.modelId === "minimax-m4")?.maximumOutputTokens).toBe(256_000n);
    expect(fresh.models.filter(model => model.defaultVisible !== false).map(model => model.modelId)).toEqual(["ark-code-latest"]);
    for (const [modelId, contextWindowTokens, supportsImages] of [
      ["doubao-seed-2.0-mini", 262_144n, true], ["glm-5.4", 1_048_576n, true], ["deepseek-v4-pro", 1_048_576n, false], ["minimax-m4", 1_049_000n, true]
    ] as const) {
      expect(fresh.models.find(model => model.modelId === modelId)).toMatchObject({ contextWindowTokens, defaultVisible: false });
      expect(providers.resolveInferenceRoute(backendId, ark + "-2", modelId)).toMatchObject({
        modelId, baseUrl: plan, api: "anthropic-messages", supportsImages, headers: { "x-api-key": "mounted-ark-key" }
      });
    }
    expect(runtime(maas)).toMatchObject({ catalogPresetId: maas, endpoint, credentialOrigin: "https://maas-api.cn-huabei-1.xf-yun.com", models: [
      { modelId: "spark-x2.6" },
      { modelId: "spark-x2.6-preview", contextWindowTokens: 262_144n, defaultVisible: false },
      { modelId: "xop3qwencodernext", contextWindowTokens: 262_144n, defaultVisible: false }
    ] });
    for (const modelId of ["spark-x2.6-preview", "xop3qwencodernext"]) {
      expect(providers.resolveInferenceRoute(backendId, maas, modelId)).toMatchObject({
        modelId, baseUrl: endpoint, api: "openai-completions", supportsImages: false, authorization: "Bearer mounted-maas-key"
      });
    }
    expect(runtime(ark).models).toMatchObject([{ modelId: "glm-5.4", displayName: "My GLM", defaultVisible: true, contextWindowTokens: 64_000n }]);
    expect(providers.resolveInferenceRoute(backendId, ark, "glm-5.4")).toEqual(original);
    expect(errors).toEqual([]);
  });

  for (const [label, providerId, modelId, api, baseUrl, maximumOutputTokens] of [
    ["Google Gemini API", "google-gemini-api", "gemini-helium", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta", 65_536n],
    ["Kimi Code (coding plan)", "moonshot-kimi-code", "k3.2-flash", "anthropic-messages", "https://api.kimi.com/coding", 1_048_576n]
  ] as const) mountedIt("saves the ordered Pi catalog and original native route for " + modelId, { timeout: 90_000 }, async () => {
    const { add, inspector, providers, errors } = await openPresets("pi", providerId);
    await add(label, "mounted-preset-key");
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const saved = settings.providers.find(item => item.providerId === providerId)!;
    const runtime = saved.runtimes.find(row => row.backendId === "pi")!;
    expect(runtime.catalogPresetId).toBe(providerId);
    if (providerId === "google-gemini-api") {
      expect(runtime.models.slice(0, 5).map(row => row.modelId)).toEqual([
        "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-helium", "gemini-4-hydrogen"
      ]);
      expect(runtime.models[4]?.defaultVisible).toBe(false);
    } else {
      expect(runtime.models[0]?.modelId).toBe(modelId);
    }
    expect(runtime.models.find(row => row.modelId === modelId)).toMatchObject({
      contextWindowTokens: 1_048_576n, maximumOutputTokens, defaultEffort: "high", reasoning: true
    });
    const snapshot = await providers.createPiGenerationSnapshot({
      snapshotsRoot: join(fixture!.rootDirectory, "ordered-catalog"), modelEnabled: (id, model) => id === providerId && model === modelId
    });
    const content = await readFile(join(snapshot.agentHome, "models.json"), "utf8");
    expect(content).not.toContain("mounted-preset-key");
    const native = JSON.parse(content).providers[providerId];
    expect(native.models).toMatchObject([{ id: modelId, input: ["text", "image"], contextWindow: 1_048_576 }]);
    expect(native.models[0].api ?? native.api).toBe(api);
    expect(native.models[0].baseUrl ?? native.baseUrl).toBe(baseUrl);
    expect(errors).toEqual([]);
  });

  for (const id of ["codex", "pi"] as const) mountedIt("saves Tencent Cloud TokenHub on its selected Chat runtime " + id, { timeout: 90_000 }, async () => {
    const { add, inspector, providers, errors } = await openPresets(id, "TokenHub");
    await add("Tencent Cloud TokenHub", "mounted-tokenhub-key");
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const saved = settings.providers.find(item => item.providerId === "tencent-tokenhub")!;
    const baseUrl = "https://tokenhub.tencentmaas.com/v1";
    expect(saved.runtimes).toMatchObject([{ backendId: id, catalogPresetId: saved.providerId, endpoint: baseUrl,
      models: [{ modelId: "hy4-flash" }, { modelId: "deepseek-v4.1-flash" }] }]);
    for (const modelId of ["hy4-flash", "deepseek-v4.1-flash"]) {
      expect(providers.resolveInferenceRoute(id, saved.providerId, modelId)).toMatchObject({
        modelId, baseUrl, api: "openai-completions", authorization: "Bearer mounted-tokenhub-key", supportsImages: false
      });
    }
    expect(errors).toEqual([]);
  });

  mountedIt("saves Tencent Code Latest by default without hiding a previously enabled GLM-5", { timeout: 90_000 }, async () => {
    const providerId = "tencentcloud-coding-plan";
    const baseUrl = "https://api.lkeap.cloud.tencent.com/coding/anthropic";
    const { backendId, inspector, providers, add, errors } = await openClaudePresets("Tencent", catalog =>
      catalog.upsertConfiguration({
        providerId, displayName: "Original GLM selection", kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
        runtimes: [{ backendId: "claude-code", credentialBindings: {}, credentialOrigin: "",
          provider: { id: providerId, catalogPresetId: providerId, keyless: true, baseUrl, api: "anthropic-messages",
            models: [{ id: "glm-5", name: "My GLM-5", defaultVisible: true }] } }]
      }));
    const selected = providers.resolveInferenceRoute(backendId, providerId, "glm-5");
    expect(selected).toMatchObject({ providerId, modelId: "glm-5", api: "anthropic-messages", baseUrl });
    await add("Tencent Cloud Coding Plan", "mounted-tencent-secret");
    const settings = (await inspector.clients.settings.getSettings({})).settings!;
    const saved = settings.providers.find(item => item.providerId === providerId + "-2")!;
    const runtime = saved.runtimes.find(item => item.backendId === backendId)!;
    expect(runtime).toMatchObject({ catalogPresetId: providerId, endpoint: baseUrl, models: [
      { modelId: "tc-code-latest", displayName: "Tencent Code Latest" },
      { modelId: "glm-5", displayName: "GLM-5", defaultVisible: false }
    ] });
    expect(runtime.models[0]!.defaultVisible).not.toBe(false);
    expect(providers.resolveInferenceRoute(backendId, saved.providerId, "tc-code-latest"))
      .toMatchObject({ providerId: saved.providerId, modelId: "tc-code-latest", api: "anthropic-messages", baseUrl });
    expect(settings.providers.find(item => item.providerId === providerId)?.runtimes).toMatchObject([
      { backendId, models: [{ modelId: "glm-5", displayName: "My GLM-5", defaultVisible: true }] }
    ]);
    expect(providers.resolveInferenceRoute(backendId, providerId, "glm-5")).toEqual(selected);
    expect(errors).toEqual([]);
  });

  mountedIt("saves each Bailian preset's Claude model override without rerouting its other models", { timeout: 90_000 }, async () => {
    const { backendId, inspector, providers, add, errors } = await openClaudePresets("Bailian");
    const origin = "https://token-plan.cn-beijing.maas.aliyuncs.com";
    const modelId = "deepseek-v4.1-flash";
    for (const [providerId, edition] of [["aliyun-bailian-token-plan-cn", "Personal"], ["aliyun-bailian-token-plan-team-cn", "Team"]] as const) {
      const key = `mounted-bailian-${edition}-secret`;
      await add(`Alibaba Cloud Bailian Token Plan (${edition})`, key);

      const saved = (await inspector.clients.settings.getSettings({})).settings!.providers.find(item => item.providerId === providerId)!;
      const runtime = saved.runtimes.find(item => item.backendId === backendId)!;
      expect(runtime).toMatchObject({ catalogPresetId: providerId, endpoint: origin + "/apps/anthropic" });
      expect(runtime.models.find(item => item.modelId === modelId)).toMatchObject({
        endpoint: origin + "/compatible-mode/v1", reasoning: true, defaultEffort: "high",
        thinkingLevels: [...["low", "high", "max"].map(effortId => ({ effortId, nativeLevel: effortId })), { effortId: "medium" }]
      });
      // Check the effective Claude projection from this saved model, not just its Settings mappings.
      const { provider } = providers.get(backendId, providerId);
      const model = provider.models.find(item => item.id === modelId)!;
      expect(model.thinkingLevelMap).toEqual({ low: "low", high: "high", max: "max", medium: null });
      const descriptor = piProviderModel(provider, model, "anthropic-messages");
      expect(descriptor.defaultEffort).toBe("high");
      expect(claudeManagedThinkingLevels(descriptor.thinkingLevels, model.thinkingLevelMap!)).toEqual(["low", "high", "max"]);
      const route = providers.resolveInferenceRoute(backendId, providerId, modelId, { requireImages: true });
      expect(route).toMatchObject({ backendId, providerId, modelId, api: "openai-completions",
        baseUrl: origin + "/compatible-mode/v1", authorization: "Bearer " + key });
      expect(route!.headers["x-api-key"]).toBeUndefined();
      expect(runtime.models.some(model => model.modelId === "kimi-k3.1-pro")).toBe(edition === "Team");
      for (const id of edition === "Team" ? ["glm-5.4", "kimi-k3.1-pro"] : ["glm-5.4"]) {
        expect(runtime.models.find(model => model.modelId === id)).toMatchObject({ defaultVisible: false });
        expect(providers.resolveInferenceRoute(backendId, providerId, id, { requireImages: true })).toMatchObject({
          api: "anthropic-messages", baseUrl: origin + "/apps/anthropic", headers: { "x-api-key": key }
        });
      }
      const sibling = providers.resolveInferenceRoute(backendId, providerId, "qwen3.8-max");
      expect(sibling).toMatchObject({ backendId, providerId, modelId: "qwen3.8-max", api: "anthropic-messages",
        baseUrl: origin + "/apps/anthropic", headers: { "x-api-key": key } });
      expect(sibling!.authorization).toBeUndefined();
    }
    expect(errors).toEqual([]);
  });

  mountedIt("reads the selected official account, keeps exact decimal balances, and retires the expanded view", { timeout: 90_000 }, async () => {
    const backendId = PI_LIKE_PROFILE.id; let fetches = 0;
    fixture = await OrchestratorE2eFixture.start({ webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!), profiles: [PI_LIKE_PROFILE], createAdapter: profile => new ManagedProviderAdapter(profile),
      createAuxiliaryServices: async (store, directory) => {
        const vault = await CredentialVault.open(join(directory, "balance-vault.key")), credentials = new CredentialManager({ vault, storagePath: join(directory, "balance-credentials.json") });
        await credentials.initialize(); const providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: backendId }); providers.initialize();
        const discoverModels = providers.discoverProviderModels.bind(providers);
        vi.spyOn(providers, "discoverProviderModels").mockImplementation((targetBackendId, providerId) =>
          discoverModels(targetBackendId, providerId, (async (url, init) => {
            expect(url).toBe("https://api.deepseek.com/v1/models");
            expect(new Headers(init?.headers).get("authorization")).toBe("Bearer mounted-balance-secret");
            return Response.json({ data: [] });
          }) as typeof fetch));
        const ticket = credentials.createUploadTicket({ kind: "api_key" }); credentials.upload(ticket.credentialUploadTicketId, "mounted-balance-secret");
        await credentials.commitUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId, credentialReferenceId: "balance-key", displayName: "Balance key", kind: "api_key" });
        await providers.upsert({ backendId, credentialOrigin: "https://api.deepseek.com", provider: { id: "deepseek", baseUrl: "https://api.deepseek.com/v1", api: "openai-completions", apiKeyEnv: "BALANCE_KEY", models: [{ id: "balance-fixture", defaultVisible: false }] },
          displayName: "Official balance", kind: "api_key", credentialBindings: { BALANCE_KEY: "balance-key" }, enabled: true, supportsLogin: false, supportsLogout: true, supportsRefresh: false });
        const providerAccountBalance = new ProviderAccountBalanceProvider(providers, (async (url, init) => {
          expect(url).toBe("https://api.deepseek.com/user/balance"); expect(new Headers(init?.headers).get("authorization")).toBe("Bearer mounted-balance-secret"); fetches++;
          return Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "7.123456789", granted_balance: "1", topped_up_balance: "6.123456789" }] });
        }) as typeof fetch); return { credentials, providers, providerAccountBalance };
      } });
    const challenge = (await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Balance Web" })).challenge!;
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, reducedMotion: "reduce" }), page = await context.newPage();
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const errors = browserErrors(page);
    await page.goto(`${fixture.baseUrl}/#/settings/providers`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click(); await page.locator("details.device-authorization__manual > summary").click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl); await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId)); await page.getByLabel("Device name").fill("Balance Web");
    await page.locator("form.pair-form button[type=submit]").click();
    await page.locator(".provider-master-row", { hasText: "Official balance" }).click();
    expect(await page.getByRole("button", { name: "Model groups", exact: true }).count()).toBe(0);
    const toggle = page.getByRole("button", { name: "Account balance / plan usage", exact: true });
    await toggle.waitFor({ state: "visible", timeout: 20_000 }); expect(fetches).toBe(0);
    await toggle.focus(); await page.keyboard.press("Enter");
    const region = page.getByRole("region", { name: "Account balance / plan usage" });
    await region.getByText("Total balance: 7.123456789", { exact: true }).waitFor({ state: "visible" });
    expect(await region.getByRole("link", { name: "Open official usage dashboard" }).getAttribute("href")).toBe("https://platform.deepseek.com/usage");
    expect(await region.textContent()).not.toContain("mounted-balance-secret"); expect(fetches).toBe(1);
    await region.getByRole("button", { name: "Refresh", exact: true }).click(); expect(fetches).toBe(1);
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" }); await page.setViewportSize({ width: 390, height: 844 });
    await region.getByText("Total balance: 7.123456789", { exact: true }).waitFor({ state: "visible" });
    expect(fetches).toBe(1);
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    await toggle.click(); expect(await region.count()).toBe(0); expect(errors).toEqual([]);
  });

  mountedIt("creates independent runtimes, reviews an overwrite, and fences a stale window after credential upload", { timeout: 150_000 }, async () => {
    const alphaId = "managed-alpha";
    const betaId = "managed-beta";
    fixture = await OrchestratorE2eFixture.start({
      webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!),
      taskModelGroups: true,
      profiles: [],
      backendFactories: [{ id: alphaId, displayName: "Alpha runtime" }, { id: betaId, displayName: "Beta runtime" }].map(profile => ({
        instanceId: profile.id, adapterKind: "pi", displayName: profile.displayName,
        create: () => new ManagedProviderAdapter({ ...PI_LIKE_PROFILE, ...profile })
      })),
      createAuxiliaryServices: async (store, directory) => {
        const vault = await CredentialVault.open(join(directory, "provider-vault.key"));
        const credentials = new CredentialManager({ vault, storagePath: join(directory, "provider-credentials.json") });
        await credentials.initialize();
        const providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: alphaId });
        providers.initialize();
        return { credentials, providers };
      }
    });
    const inspector = await fixture.pair("Provider inspector");
    const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Provider Web" });
    if (challenge.challenge === undefined) throw new Error("Provider pairing returned no challenge.");

    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const first = await context.newPage();
    const firstErrors = browserErrors(first);
    await first.goto(`${fixture.baseUrl}/#/settings/providers`, { waitUntil: "domcontentloaded" });
    await first.locator(".connection-tabs > button").nth(2).click();
    await first.locator('details.device-authorization__manual > summary').click();
    await first.getByLabel("Joko node address").fill(fixture.baseUrl);
    await first.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challenge.challengeId));
    await first.getByLabel("Device name").fill("Provider Web");
    await first.locator("form.pair-form button[type=submit]").click();
    const addProvider = first.locator(".provider-master__footer").getByRole("button", { name: "Add provider", exact: true });
    await addProvider.waitFor({ state: "visible", timeout: 20_000 });
    firstErrors.splice(0);

    await addProvider.click();
    await first.locator(".provider-add-wizard__custom").click();
    let editor = first.locator(".provider-editor-modal");
    await editor.getByLabel("Display name").first().fill("Mounted Route");
    await editor.getByRole("tab", { name: "Alpha runtime" }).click();
    await editor.getByLabel("Base URL").fill("https://alpha.example.test/v1");
    await editor.locator('input[type="password"]').fill("alpha-mounted-secret");
    await editor.getByLabel("Model ID").fill("alpha-model");
    await editor.getByLabel("Display name").last().fill("Alpha model");
    const contextField = editor.getByLabel("Context window tokens", { exact: true });
    expect(await contextField.inputValue()).toBe("");
    await editor.getByRole("button", { name: "Edit context window · alpha-model" }).click();
    expect(await contextField.evaluate(element => element === document.activeElement)).toBe(true);
    await contextField.fill("1.2345678M");
    expect(await editor.getByRole("button", { name: "Save", exact: true }).isDisabled()).toBe(true);
    await contextField.fill("1.048576M");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await editor.waitFor({ state: "hidden", timeout: 20_000 });
    const read = async () => (await inspector.clients.settings.getSettings({})).settings!.providers.find((item) => item.providerId === "mounted-route")!;
    const firstSaved = await read();
    expect(firstSaved.runtimes.map((item) => item.backendId)).toEqual([alphaId]);
    expect(firstSaved.runtimes[0]!.credentialReferenceId).toBeTruthy();
    expect(firstSaved.runtimes[0]!.models[0]).toMatchObject({ contextWindowTokens: 1_048_576n, contextWindowVerified: true });
    expect(fixture.application.credentials!.resolve(firstSaved.runtimes[0]!.credentialReferenceId)).toBe("alpha-mounted-secret");

    await first.locator(".provider-master-row", { hasText: "Mounted Route" }).dblclick();
    editor = first.locator(".provider-editor-modal");
    await editor.getByRole("tab", { name: "Beta runtime" }).click();
    await editor.getByRole("button", { name: "Configure Beta runtime" }).click();
    await editor.getByLabel("Base URL").fill("https://beta.example.test/v1");
    await editor.locator('input[type="password"]').fill("beta-mounted-secret");
    await editor.getByLabel("Model ID").fill("beta-model");
    await editor.getByLabel("Display name").last().fill("Beta model");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await editor.waitFor({ state: "hidden", timeout: 20_000 });
    const independent = await read();
    const alpha = independent.runtimes.find((item) => item.backendId === alphaId)!;
    const beta = independent.runtimes.find((item) => item.backendId === betaId)!;
    expect(alpha.endpoint).toBe("https://alpha.example.test/v1");
    expect(beta.endpoint).toBe("https://beta.example.test/v1");
    expect(beta.models[0]).toMatchObject({ contextWindowTokens: 0n, contextWindowVerified: false });
    expect(beta.credentialReferenceId).not.toBe(alpha.credentialReferenceId);
    expect(fixture.application.credentials!.resolve(beta.credentialReferenceId)).toBe("beta-mounted-secret");

    const second = await context.newPage();
    const secondErrors = browserErrors(second);
    await second.goto(`${fixture.baseUrl}/#/settings/providers`, { waitUntil: "domcontentloaded" });
    await second.locator(".profile-card", { hasText: "Provider Web" }).getByRole("button", { name: "Connect" }).click();
    await second.locator(".provider-master-row", { hasText: "Mounted Route" }).waitFor({ state: "visible", timeout: 20_000 });
    secondErrors.splice(0);
    await second.locator(".provider-master-row", { hasText: "Mounted Route" }).dblclick();
    const staleEditor = second.locator(".provider-editor-modal");
    await staleEditor.getByRole("tab", { name: "Beta runtime" }).click();
    await staleEditor.getByRole("button", { name: "Edit context window · beta-model" }).waitFor({ state: "visible" });
    expect(await staleEditor.getByLabel("Context window tokens", { exact: true }).inputValue()).toBe("");
    await staleEditor.locator('input[type="password"]').fill("stale-mounted-secret");

    await first.locator(".provider-master-row", { hasText: "Mounted Route" }).dblclick();
    editor = first.locator(".provider-editor-modal");
    await editor.getByRole("tab", { name: "Alpha runtime" }).click();
    await editor.getByRole("button", { name: "Copy to other runtimes" }).click();
    const transfer = first.locator(".provider-transfer-modal");
    await transfer.getByLabel("Beta runtime · Endpoint, protocol, and request path").click();
    await transfer.getByLabel("Beta runtime · Model declarations").click();
    await transfer.getByLabel("Beta runtime · Authentication and API key").click();
    expect(await transfer.textContent()).not.toContain("alpha-mounted-secret");
    expect(await transfer.textContent()).not.toContain("beta-mounted-secret");
    await transfer.getByRole("button", { name: "Review overwrite" }).click();
    await transfer.getByRole("heading", { name: "Confirm configuration overwrite" }).waitFor({ state: "visible" });
    expect((await read()).version?.revision?.value).toBe(independent.version?.revision?.value);
    await transfer.getByRole("button", { name: "Confirm and apply to draft" }).click();
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await editor.waitFor({ state: "hidden", timeout: 20_000 });
    const copied = await read();
    const copiedBeta = copied.runtimes.find((item) => item.backendId === betaId)!;
    expect(copiedBeta.endpoint).toBe(alpha.endpoint);
    expect(copiedBeta.models.map((model) => model.modelId)).toEqual(alpha.models.map((model) => model.modelId));
    expect(copiedBeta.credentialReferenceId).toBe(alpha.credentialReferenceId);
    expect(copiedBeta.models[0]).toMatchObject({ contextWindowTokens: 1_048_576n, contextWindowVerified: true });

    await second.setViewportSize({ width: 390, height: 844 });
    expect(await overflow(second)).toBeLessThanOrEqual(1);
    await staleEditor.getByRole("button", { name: "Save", exact: true }).click();
    await staleEditor.getByText("The credential was saved, but the provider could not be saved.", { exact: false }).waitFor({ state: "visible", timeout: 20_000 });
    expect(await staleEditor.locator('input[type="password"]').inputValue()).toBe("");
    expect(await staleEditor.getByLabel("Display name").first().inputValue()).toBe("Mounted Route");
    const credentialCount = fixture.application.credentials!.list().length;
    await staleEditor.getByRole("button", { name: "Save", exact: true }).click();
    await staleEditor.getByText("Could not confirm the save.", { exact: false }).waitFor({ state: "visible", timeout: 20_000 });
    expect(fixture.application.credentials!.list()).toHaveLength(credentialCount);
    expect((await read()).version?.revision?.value).toBe(copied.version?.revision?.value);
    expect(await overflow(first)).toBeLessThanOrEqual(1);
    expect(await overflow(second)).toBeLessThanOrEqual(1);
    expect(firstErrors.filter((error) => !error.includes("409 (Conflict)"))).toEqual([]);
    expect(secondErrors.filter((error) => !error.includes("409 (Conflict)"))).toEqual([]);

    await first.locator(".provider-master-row", { hasText: "Mounted Route" }).dblclick();
    editor = first.locator(".provider-editor-modal");
    await editor.getByRole("tab", { name: "Alpha runtime" }).click();
    await editor.getByRole("button", { name: "Add model", exact: true }).click();
    const video = editor.locator(".provider-model-card").last();
    await video.getByLabel("Model ID").fill("original-video-model");
    await video.getByLabel("Display name").fill("Original video model");
    await video.getByText("Advanced model options", { exact: true }).click();
    const purposeLabel = "Video generation (xAI compatible)";
    await video.getByRole("combobox", { name: "Model purpose" }).click();
    await first.getByRole("option", { name: purposeLabel, exact: true }).click();
    expect(await video.getByLabel("Context window tokens").count()).toBe(0);
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await editor.waitFor({ state: "hidden", timeout: 20_000 });
    const withVideo = await read();
    const savedVideo = withVideo.runtimes.find((runtime) => runtime.backendId === alphaId)?.models
      .find((model) => model.modelId === "original-video-model");
    expect(savedVideo?.mode).toBe("xai_video");
    expect(fixture.application.providers!.resolveInferenceRoute(alphaId, "mounted-route", "original-video-model")).toBeUndefined();
    expect(fixture.application.providers!.resolveInferenceRoute(alphaId, "mounted-route", "original-video-model", { purpose: "xai_video" }))
      .toMatchObject({ modelId: "original-video-model", baseUrl: alpha.endpoint });

    await first.getByRole("button", { name: "Model groups", exact: true }).click();
    const groups = first.getByRole("region", { name: "Model groups", exact: true });
    await groups.getByRole("button", { name: "Add model group", exact: true }).click();
    const groupName = groups.getByRole("textbox", { name: "Group name", exact: true });
    await groupName.fill("Mounted models");
    const source = groups.getByRole("combobox", { name: "Add a model source", exact: true });
    const catalogSource = fixture.application.providerGroups!.taskModels.list().sources.find(({ source, available }) =>
      available && source?.backendId === alphaId && source.providerId === "test" && source.modelId === "text")?.source;
    if (catalogSource === undefined) throw new Error("The Alpha text model is missing from the task model group catalog.");
    await source.selectOption(JSON.stringify([catalogSource.sourceKey, catalogSource.backendId, catalogSource.providerId, catalogSource.modelId]));
    await groups.getByRole("button", { name: "Save group", exact: true }).click();
    await groups.getByText("Group saved.", { exact: true }).waitFor();
    expect(fixture.application.providerGroups!.taskModels.list().config?.groups[0]).toMatchObject({
      name: "Mounted models", candidates: [{ source: { backendId: alphaId, providerId: "test", modelId: "text" } }]
    });
    await first.setViewportSize({ width: 390, height: 844 });
    await groupName.waitFor({ state: "visible" });
    expect(await overflow(first)).toBeLessThanOrEqual(1);
    await first.setViewportSize({ width: 1440, height: 960 });

    const ordinaryTask = sessionIdFrom(await submit(inspector.clients.operation, inspector.connectionId, createSessionMutation({
      backendId: alphaId, targetId: fixture.targetId(alphaId), providerId: "vision", modelId: "multimodal", displayName: "Existing task with a group"
    })));
    await first.goto(`${fixture.baseUrl}/#/tasks/${ordinaryTask}`, { waitUntil: "domcontentloaded" });
    await first.locator(".composer__controls .model-picker-trigger").click({ timeout: 20_000 });
    const chooseGroup = first.getByRole("combobox", { name: "Model groups", exact: true });
    await chooseGroup.selectOption({ label: "Mounted models" });
    await expect.poll(() => fixture!.application.store.getSession(ordinaryTask).descriptor.modelId).toBe("text");
    expect(fixture.application.providerGroups!.taskModels.binding(ordinaryTask)?.source).toMatchObject({ providerId: "test", modelId: "text" });
    await first.goto(`${fixture.baseUrl}/#/settings/providers`, { waitUntil: "domcontentloaded" });

    await first.locator(".provider-master-row", { hasText: "Mounted Route" }).dblclick();
    editor = first.locator(".provider-editor-modal");
    await editor.getByRole("tab", { name: "Alpha runtime" }).click();
    const reopenedVideo = editor.locator(".provider-model-card", { hasText: "Original video model" });
    await reopenedVideo.getByText("Advanced model options", { exact: true }).click();
    expect(await reopenedVideo.getByRole("combobox", { name: "Model purpose" }).textContent()).toContain(purposeLabel);
    await editor.getByRole("button", { name: "Copy to other runtimes" }).click();
    await first.locator(".provider-transfer-modal").waitFor({ state: "visible" });
    const webConnection = fixture.application.store.listConnections().find((item) => item.id !== inspector.connectionId);
    if (webConnection === undefined) throw new Error("Mounted Provider connection was not recorded.");
    fixture.application.connections.revoke(webConnection.id);
    await first.locator(".connection-card").waitFor({ state: "visible", timeout: 20_000 });
    expect(await first.locator(".provider-transfer-modal").count()).toBe(0);
    expect((await read()).version?.revision?.value).toBe(withVideo.version?.revision?.value);
  });
});

function browserErrors(page: Page): string[] {
  const errors: string[] = [];
  const location = (value: string): string => { try { const url = new URL(value); return url.origin + url.pathname; } catch { return "unknown"; } };
  page.on("pageerror", (error) => errors.push(`pageerror:${error.message}`));
  page.on("console", (message) => { if (message.type() === "error") errors.push(`console:${message.text()}:${location(message.location().url)}`); });
  return errors;
}

function expectCleanModelDrawer(errors: readonly string[]): void {
  // The fixture omits the optional handoff badge and the separate image-settings service.
  const fixtureServices = [
    ["404 (Not Found)", "/joko.v1.InputHandoffService/ListInputHandoffTasks"],
    ["501 (Not Implemented)", "/joko.v1.BackendService/GetModelImageInputOverride"]
  ] as const;
  expect(errors.filter(error => !fixtureServices.some(([status, method]) =>
    error.startsWith(`console:Failed to load resource: the server responded with a status of ${status}:`) && error.endsWith(method)))).toEqual([]);
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}
