import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fromBinary } from "@bufbuild/protobuf";
import { chromium, type Browser, type Page, type Response } from "playwright-core";
import {
  DingTalkGroupActivation,
  DiscordEmojiReactions,
  DiscordGroupActivation,
  DiscordReplyQuoteMode,
  FeishuEmojiReactions,
  FeishuGroupActivation,
  FeishuReplyQuoteMode,
  IMessageGroupActivation,
  MessagingChannel,
  PermissionMode,
  TelegramEmojiReactions,
  TelegramGroupActivation,
  TelegramReplyQuoteMode,
  UpdateDiscordMessagingConfigurationRequestSchema,
  UpdateDiscordMessagingConfigurationResponseSchema,
  UpdateFeishuMessagingConfigurationRequestSchema,
  UpdateFeishuMessagingConfigurationResponseSchema,
  type MessagingConnection
} from "@joko/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { waitFor } from "./fixture.js";
import {
  DINGTALK_SYSTEM_APP_KEY,
  DINGTALK_SYSTEM_APP_SECRET,
  DINGTALK_SYSTEM_GROUP_ID,
  DingTalkSystemFixture
} from "./dingtalk-system-fixture.js";
import {
  DISCORD_SYSTEM_DM_ID,
  DISCORD_SYSTEM_GUILD_ID,
  DISCORD_SYSTEM_OWNER_ID,
  DISCORD_SYSTEM_ROOT_CHANNEL_ID,
  DISCORD_SYSTEM_TOKEN,
  DiscordSystemFixture
} from "./discord-system-fixture.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";
import { IMESSAGE_SYSTEM_DIRECT, IMESSAGE_SYSTEM_GROUP, IMESSAGE_SYSTEM_OWNER, IMESSAGE_SYSTEM_PASSWORD,
  startIMessageSystemFixture } from "./imessage-system-fixture.js";
import {
  FEISHU_SYSTEM_APP_ID,
  FEISHU_SYSTEM_APP_SECRET,
  FEISHU_SYSTEM_GROUP_ID,
  LARK_SYSTEM_APP_ID,
  LARK_SYSTEM_APP_SECRET,
  FeishuSystemFixture
} from "./feishu-system-fixture.js";
import {
  TELEGRAM_SYSTEM_OWNER_ID,
  TELEGRAM_SYSTEM_TOKEN,
  TelegramSystemFixture
} from "./telegram-system-fixture.js";
import {
  WECOM_SYSTEM_BOT_ID,
  WECOM_SYSTEM_BOT_SECRET,
  WeComSystemFixture
} from "./wecom-system-fixture.js";

const MOUNTED_CHAIN_ENABLED = nonBlankEnvironment("JOKO_BROWSER_EXECUTABLE") !== undefined
  && nonBlankEnvironment("JOKO_MOUNTED_WEB_DIR") !== undefined;
const mountedIt = MOUNTED_CHAIN_ENABLED ? it : it.skip;

describe("mounted Messaging Settings product chain", () => {
  let fixture: RealPiSystemFixture | undefined;
  let telegram: TelegramSystemFixture | undefined;
  let discord: DiscordSystemFixture | undefined;
  let dingtalk: DingTalkSystemFixture | undefined;
  let feishu: FeishuSystemFixture | undefined;
  let wecom: WeComSystemFixture | undefined;
  let blueBubbles: Awaited<ReturnType<typeof startIMessageSystemFixture>> | undefined;
  let browser: Browser | undefined;

  afterEach(async () => {
    await browser?.close();
    browser = undefined;
    await fixture?.close({ removeRoot: true });
    fixture = undefined;
    await blueBubbles?.close();
    blueBubbles = undefined;
    await telegram?.close();
    telegram = undefined;
    await discord?.close();
    discord = undefined;
    await dingtalk?.close();
    dingtalk = undefined;
    feishu = undefined;
    wecom = undefined;
  });

  mountedIt("configures the complete Telegram, Discord, DingTalk, Feishu, Lark, and WeCom matrix through wide and narrow production Web", { timeout: 180_000 }, async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const webDirectory = requiredEnvironment("JOKO_MOUNTED_WEB_DIR");
    telegram = await TelegramSystemFixture.start();
    discord = await DiscordSystemFixture.start();
    dingtalk = await DingTalkSystemFixture.start();
    feishu = new FeishuSystemFixture();
    wecom = new WeComSystemFixture();
    fixture = await RealPiSystemFixture.start({
      webDirectory,
      telegramApiBaseUrl: telegram.baseUrl,
      discordApiBaseUrl: discord.apiBaseUrl,
      dingTalkApiBaseUrl: dingtalk.baseUrl,
      dingTalkOapiBaseUrl: dingtalk.baseUrl,
      createFeishuTransport: feishu.createTransport,
      createWeComTransport: wecom.createTransport,
      messagingPollTimeoutSeconds: 1,
      messagingRetryDelayMs: 250
    });
    const inspector = await fixture.pair("Mounted Messaging inspector");
    const challenge = await fixture.anonymous.connection.beginPairing({
      deviceDisplayName: "Mounted Messaging Web"
    });
    const challengeId = required(challenge.challenge?.challengeId, "mounted Messaging challenge");
    const pairingCode = fixture.pairingCode(challengeId);

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    const browserErrors = observeBrowserErrors(page);
    await page.goto(`${fixture.baseUrl}/#/settings/messaging`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(pairingCode);
    await page.getByLabel("Device name").fill("Mounted Messaging Web");
    await page.locator("form.pair-form button[type=submit]").click();

    const settings = page.locator(".messaging-settings");
    await settings.getByRole("heading", { name: "Messaging", exact: true }).waitFor({
      state: "visible",
      timeout: 30_000
    });
    browserErrors.clear();
    expect(await settings.locator(".messaging-channel").count()).toBe(9);
    expect(await settings.locator(".messaging-channel.is-available").count()).toBe(9);
    await settings.getByText("Telegram", { exact: true }).first().waitFor({ state: "visible" });
    await settings.getByText("Discord", { exact: true }).waitFor({ state: "visible" });
    await settings.getByText("DingTalk", { exact: true }).first().waitFor({ state: "visible" });
    await settings.getByText("Feishu", { exact: true }).first().waitFor({ state: "visible" });
    await settings.getByText("Lark", { exact: true }).first().waitFor({ state: "visible" });
    await settings.getByText("WeCom", { exact: true }).first().waitFor({ state: "visible" });
    await settings.getByText("Slack", { exact: true }).waitFor({ state: "visible" });

    await settings.getByRole("button", { name: "Set route", exact: true }).click();
    const routeDialog = page.getByRole("dialog", { name: "Default route" });
    await routeDialog.getByText("Route changes affect new conversations only", { exact: false }).waitFor({ state: "visible" });
    await routeDialog.getByRole("button", { name: "Save", exact: true }).click();
    await routeDialog.waitFor({ state: "hidden" });
    await settings.getByText("Real Pi E2E workspace", { exact: true }).waitFor({ state: "visible" });

    await settings.getByRole("button", { name: "Add Telegram", exact: true }).first().click();
    const createDialog = page.getByRole("dialog", { name: "Add Telegram" });
    await createDialog.getByLabel("Telegram owner user ID").fill(String(TELEGRAM_SYSTEM_OWNER_ID));
    await createDialog.getByRole("button", { name: "Continue", exact: true }).click();
    const credentialDialog = page.getByRole("dialog", { name: "Add token" });
    await credentialDialog.getByLabel("Bot token").fill(TELEGRAM_SYSTEM_TOKEN);
    expect(await credentialDialog.getByLabel("Connect after saving").isChecked()).toBe(true);
    await credentialDialog.getByRole("button", { name: "Save", exact: true }).click();
    await credentialDialog.waitFor({ state: "hidden" });
    expect(await page.locator("body").innerText()).not.toContain(TELEGRAM_SYSTEM_TOKEN);

    const card = settings.locator(".messaging-connection-card").filter({ hasText: "Telegram" });
    await card.getByText("Connected", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    await card.getByText("@joko_system_bot", { exact: true }).waitFor({ state: "visible" });
    await card.getByRole("button", { name: "Test", exact: true }).click();
    await card.getByText("Connected as @joko_system_bot.", { exact: true }).waitFor({
      state: "visible",
      timeout: 15_000
    });

    await card.getByRole("button", { name: "Configure", exact: true }).click();
    let configurationDialog = page.getByRole("dialog", { name: "Telegram behavior" });
    await choose(page, configurationDialog, "Acknowledgement reactions", "Expressive");
    await choose(page, configurationDialog, "Direct-message replies", "Quote first part");
    await choose(page, configurationDialog, "Group replies", "Quote every part");
    await configurationDialog.getByLabel("Group activation rules").fill("-100123=always\n-100456=disabled");
    await configurationDialog.getByRole("button", { name: "Save", exact: true }).click();
    await configurationDialog.waitFor({ state: "hidden" });

    const persisted = await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.telegramConfiguration?.emojiReactions === TelegramEmojiReactions.EXPRESSIVE
        && connection.telegramConfiguration.replyQuoteDm === TelegramReplyQuoteMode.FIRST
        && connection.telegramConfiguration.replyQuoteGroup === TelegramReplyQuoteMode.ALL
        && connection.telegramConfiguration.groupActivationRules.some((rule) =>
          rule.chatId === "-100123" && rule.activation === TelegramGroupActivation.ALWAYS)
        && connection.telegramConfiguration.groupActivationRules.some((rule) =>
          rule.chatId === "-100456" && rule.activation === TelegramGroupActivation.DISABLED)),
      "the mounted Telegram behavior matrix",
      15_000
    );
    expect(persisted.routes).toHaveLength(1);
    expect(persisted.routes[0]?.targetId).toBe("workspace-real-pi");
    expect(persisted.connections).toHaveLength(1);

    await card.getByRole("button", { name: "Configure", exact: true }).click();
    configurationDialog = page.getByRole("dialog", { name: "Telegram behavior" });
    expect((await configurationDialog.getByLabel("Acknowledgement reactions").textContent())?.trim()).toBe("Expressive");
    expect((await configurationDialog.getByLabel("Direct-message replies").textContent())?.trim()).toBe("Quote first part");
    expect((await configurationDialog.getByLabel("Group replies").textContent())?.trim()).toBe("Quote every part");
    expect(await configurationDialog.getByLabel("Group activation rules").inputValue())
      .toBe("-100123=always\n-100456=disabled");
    await page.keyboard.press("Escape");
    await configurationDialog.waitFor({ state: "hidden" });

    await settings.getByRole("button", { name: "Add Discord", exact: true }).first().click();
    const discordCreateDialog = page.getByRole("dialog", { name: "Add Discord" });
    await discordCreateDialog.getByLabel("Discord owner user ID").fill(DISCORD_SYSTEM_OWNER_ID);
    await discordCreateDialog.getByRole("button", { name: "Continue", exact: true }).click();
    const discordCredentialDialog = page.getByRole("dialog", { name: "Add token" });
    await discordCredentialDialog.getByLabel("Bot token").fill(DISCORD_SYSTEM_TOKEN);
    await discordCredentialDialog.getByRole("button", { name: "Save", exact: true }).click();
    await discordCredentialDialog.waitFor({ state: "hidden" });
    expect(await page.locator("body").innerText()).not.toContain(DISCORD_SYSTEM_TOKEN);

    const discordCard = settings.locator(".messaging-connection-card").filter({ hasText: "Discord" });
    await discordCard.getByText("Connected", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    await discordCard.getByText("@joko-system-bot", { exact: true }).waitFor({ state: "visible" });
    await discordCard.getByRole("button", { name: "Test", exact: true }).click();
    await discordCard.getByText("Connected as @joko-system-bot.", { exact: true }).waitFor({
      state: "visible",
      timeout: 15_000
    });

    await discordCard.getByRole("button", { name: "Configure", exact: true }).click();
    let discordConfigurationDialog = page.getByRole("dialog", { name: "Discord behavior" });
    expect(await discordConfigurationDialog.getByLabel("Lifecycle announcements").isChecked()).toBe(false);
    await choose(page, discordConfigurationDialog, "Acknowledgement reactions", "Expressive");
    await choose(page, discordConfigurationDialog, "Direct-message replies", "Quote first part");
    await choose(page, discordConfigurationDialog, "Group replies", "Quote every part");
    await discordConfigurationDialog.getByLabel("Server channel activation rules").fill(
      `${DISCORD_SYSTEM_GUILD_ID}/${DISCORD_SYSTEM_ROOT_CHANNEL_ID}=always\n${DISCORD_SYSTEM_GUILD_ID}/676767676767676767=disabled`
    );
    await discordConfigurationDialog.getByRole("button", { name: "Save", exact: true }).click();
    await discordConfigurationDialog.waitFor({ state: "hidden" });

    const persistedDiscord = await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.discordConfiguration?.lifecycleAnnouncements === false
        && connection.discordConfiguration.emojiReactions === DiscordEmojiReactions.EXPRESSIVE
        && connection.discordConfiguration.replyQuoteDm === DiscordReplyQuoteMode.FIRST
        && connection.discordConfiguration.replyQuoteGroup === DiscordReplyQuoteMode.ALL
        && connection.discordConfiguration.groupActivationRules.some((rule) =>
          rule.guildId === DISCORD_SYSTEM_GUILD_ID
          && rule.channelId === DISCORD_SYSTEM_ROOT_CHANNEL_ID
          && rule.activation === DiscordGroupActivation.ALWAYS)
        && connection.discordConfiguration.groupActivationRules.some((rule) =>
          rule.guildId === DISCORD_SYSTEM_GUILD_ID
          && rule.channelId === "676767676767676767"
          && rule.activation === DiscordGroupActivation.DISABLED)),
      "the mounted Discord behavior matrix",
      15_000
    );
    await browserErrors.verifyConfigurationRecovery("discord", persistedDiscord.connections);

    await settings.getByRole("button", { name: "Add WeCom", exact: true }).first().click();
    const wecomCreateDialog = page.getByRole("dialog", { name: "Add WeCom" });
    await wecomCreateDialog.getByLabel("WeCom Bot ID").fill(WECOM_SYSTEM_BOT_ID);
    await wecomCreateDialog.getByRole("button", { name: "Continue", exact: true }).click();
    const wecomCredentialDialog = page.getByRole("dialog", { name: "Add Bot Secret" });
    await wecomCredentialDialog.getByLabel("WeCom Bot Secret").fill(WECOM_SYSTEM_BOT_SECRET);
    await wecomCredentialDialog.getByRole("button", { name: "Save", exact: true }).click();
    await wecomCredentialDialog.waitFor({ state: "hidden" });
    expect(await page.locator("body").innerText()).not.toContain(WECOM_SYSTEM_BOT_SECRET);

    const wecomCard = settings.locator(".messaging-connection-card").filter({
      has: page.getByRole("heading", { name: "WeCom", exact: true })
    });
    await wecomCard.getByText("Connected", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    const wecomBotIdFact = wecomCard.locator(".messaging-connection-card__facts span")
      .filter({ hasText: WECOM_SYSTEM_BOT_ID });
    await wecomBotIdFact.waitFor({ state: "visible" });
    expect(await wecomBotIdFact.textContent()).toContain(WECOM_SYSTEM_BOT_ID);
    await wecomCard.getByText("Waiting for first direct message", { exact: true }).first().waitFor({ state: "visible" });
    await wecomCard.getByRole("button", { name: "Test", exact: true }).click();
    await wecomCard.getByText("Connected as Joko WeCom system bot.", { exact: true }).waitFor({
      state: "visible",
      timeout: 15_000
    });

    await wecomCard.getByRole("button", { name: "Configure", exact: true }).click();
    let wecomConfigurationDialog = page.getByRole("dialog", { name: "WeCom identity" });
    expect(await wecomConfigurationDialog.getByLabel("WeCom Bot ID").inputValue()).toBe(WECOM_SYSTEM_BOT_ID);
    await wecomConfigurationDialog.getByRole("button", { name: "Save", exact: true }).click();
    await wecomConfigurationDialog.waitFor({ state: "hidden" });
    await wecomCard.getByRole("button", { name: "Configure", exact: true }).click();
    wecomConfigurationDialog = page.getByRole("dialog", { name: "WeCom identity" });
    expect(await wecomConfigurationDialog.getByLabel("WeCom Bot ID").inputValue()).toBe(WECOM_SYSTEM_BOT_ID);
    await page.keyboard.press("Escape");
    await wecomConfigurationDialog.waitFor({ state: "hidden" });

    await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.channel === MessagingChannel.WECOM
        && connection.wecomConfiguration?.botId === WECOM_SYSTEM_BOT_ID
        && connection.ownerProviderUserId === undefined
        && connection.credentialConfigured
        && connection.enabled),
      "the mounted WeCom identity and provisional owner state",
      15_000
    );

    await discordCard.getByRole("button", { name: "Configure", exact: true }).click();
    discordConfigurationDialog = page.getByRole("dialog", { name: "Discord behavior" });
    expect(await discordConfigurationDialog.getByLabel("Lifecycle announcements").isChecked()).toBe(false);
    expect((await discordConfigurationDialog.getByLabel("Acknowledgement reactions").textContent())?.trim()).toBe("Expressive");
    expect((await discordConfigurationDialog.getByLabel("Direct-message replies").textContent())?.trim()).toBe("Quote first part");
    expect((await discordConfigurationDialog.getByLabel("Group replies").textContent())?.trim()).toBe("Quote every part");
    expect(await discordConfigurationDialog.getByLabel("Server channel activation rules").inputValue())
      .toBe(`${DISCORD_SYSTEM_GUILD_ID}/${DISCORD_SYSTEM_ROOT_CHANNEL_ID}=always\n${DISCORD_SYSTEM_GUILD_ID}/676767676767676767=disabled`);
    await page.keyboard.press("Escape");
    await discordConfigurationDialog.waitFor({ state: "hidden" });

    const ownerNotices = () => discord!.outboundMessages.filter(message => message.channelId === DISCORD_SYSTEM_DM_ID)
      .map(message => message.text);
    const linked = "Discord is linked to Joko. Send a message to get started.";
    const online = "Joko is connected and ready on Discord.";
    expect(ownerNotices()).toEqual([linked]);
    const reconnect = discordCard.getByRole("button", { name: "Reconnect", exact: true });
    const connected = discordCard.getByText("Connected", { exact: true });
    const configureNotices = async (value: boolean) => {
      await connected.waitFor({ timeout: 15_000 });
      await discordCard.getByRole("button", { name: "Configure", exact: true }).click();
      const toggle = discordConfigurationDialog.getByLabel("Lifecycle announcements");
      expect(await toggle.isChecked()).toBe(!value);
      await toggle.setChecked(value);
      await discordConfigurationDialog.getByRole("button", { name: "Save", exact: true }).click();
      await discordConfigurationDialog.waitFor({ state: "hidden" });
      await connected.waitFor({ timeout: 15_000 });
    };
    const manualReconnect = async () => {
      const current = async () => required((await inspector.clients.messaging.getMessagingSettings({})).connections
        .find(row => row.channel === MessagingChannel.DISCORD), "original Discord connection");
      const before = await current();
      const response = page.waitForResponse(item => new URL(item.url()).pathname === "/joko.v1.MessagingService/ReconnectDiscordMessagingConnection");
      await reconnect.focus();
      await reconnect.press("Enter");
      expect((await response).status()).toBe(200);
      await connected.waitFor({ timeout: 15_000 });
      const after = await current();
      expect(after).toMatchObject({ connectionId: before.connectionId, generation: before.generation, enabled: true, credentialConfigured: true });
      expect(after.revision!.value).toBeGreaterThan(before.revision!.value);
    };
    await configureNotices(true);
    expect(ownerNotices()).toEqual([linked]);
    await manualReconnect();
    await waitFor(async () => ownerNotices(), items => items.includes(online), "the owner's manual Discord reconnect notice");
    expect(ownerNotices()).toEqual([linked, online]);
    await page.setViewportSize({ width: 390, height: 844 });
    await reconnect.focus();
    expect(await discordCard.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    if (process.env.RUNNER_TEMP) {
      const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "discord");
      await mkdir(directory, { recursive: true });
      await discordCard.screenshot({ animations: "disabled", path: join(directory, "reconnected-390.png") });
    }
    await configureNotices(false);
    await manualReconnect();
    expect(ownerNotices()).toEqual([linked, online]);
    await page.setViewportSize({ width: 1440, height: 960 });

    await settings.getByRole("button", { name: "Add DingTalk", exact: true }).first().click();
    const dingtalkCreateDialog = page.getByRole("dialog", { name: "Add DingTalk" });
    await dingtalkCreateDialog.getByLabel("DingTalk AppKey").fill(DINGTALK_SYSTEM_APP_KEY);
    await dingtalkCreateDialog.getByRole("button", { name: "Continue", exact: true }).click();
    const dingtalkCredentialDialog = page.getByRole("dialog", { name: "Add AppSecret" });
    await dingtalkCredentialDialog.getByLabel("DingTalk AppSecret").fill(DINGTALK_SYSTEM_APP_SECRET);
    await dingtalkCredentialDialog.getByRole("button", { name: "Save", exact: true }).click();
    await dingtalkCredentialDialog.waitFor({ state: "hidden" });
    expect(await page.locator("body").innerText()).not.toContain(DINGTALK_SYSTEM_APP_SECRET);

    const dingtalkCard = settings.locator(".messaging-connection-card").filter({ hasText: "DingTalk" });
    await dingtalkCard.getByText("Connected", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    await dingtalkCard.getByText("Waiting for first direct message", { exact: true }).first().waitFor({ state: "visible" });
    await dingtalkCard.getByRole("button", { name: "Test", exact: true }).click();
    await dingtalkCard.getByText("Connected as DingTalk bot.", { exact: true }).waitFor({
      state: "visible",
      timeout: 15_000
    });

    await dingtalkCard.getByRole("button", { name: "Configure", exact: true }).click();
    let dingtalkConfigurationDialog = page.getByRole("dialog", { name: "DingTalk behavior" });
    expect(await dingtalkConfigurationDialog.getByLabel("DingTalk AppKey").inputValue())
      .toBe(DINGTALK_SYSTEM_APP_KEY);
    await dingtalkConfigurationDialog.getByLabel("Group conversation activation rules").fill(
      `${DINGTALK_SYSTEM_GROUP_ID}=always\ncid-ding-muted=disabled`
    );
    await dingtalkConfigurationDialog.getByRole("button", { name: "Save", exact: true }).click();
    await dingtalkConfigurationDialog.waitFor({ state: "hidden" });

    await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.dingtalkConfiguration?.appKey === DINGTALK_SYSTEM_APP_KEY
        && connection.ownerProviderUserId === undefined
        && connection.dingtalkConfiguration.groupActivationRules.some((rule) =>
          rule.conversationId === DINGTALK_SYSTEM_GROUP_ID
          && rule.activation === DingTalkGroupActivation.ALWAYS)
        && connection.dingtalkConfiguration.groupActivationRules.some((rule) =>
          rule.conversationId === "cid-ding-muted"
          && rule.activation === DingTalkGroupActivation.DISABLED)),
      "the mounted DingTalk behavior matrix",
      15_000
    );

    await wecomCard.getByRole("button", { name: "Clear Bot Secret", exact: true }).click();
    const wecomClearDialog = page.getByRole("alertdialog", { name: "Clear WeCom Bot Secret?" });
    await wecomClearDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await wecomClearDialog.waitFor({ state: "hidden" });
    await wecomCard.getByText("Connected", { exact: true }).waitFor({ state: "visible" });
    await wecomCard.getByRole("button", { name: "Clear Bot Secret", exact: true }).click();
    const confirmedWeComClearDialog = page.getByRole("alertdialog", { name: "Clear WeCom Bot Secret?" });
    await confirmedWeComClearDialog.getByRole("button", { name: "Clear Bot Secret", exact: true }).click();
    await confirmedWeComClearDialog.waitFor({ state: "hidden" });
    await wecomCard.getByText("Needs Bot Secret", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.channel === MessagingChannel.WECOM
        && connection.ownerProviderUserId === undefined
        && !connection.credentialConfigured
        && !connection.enabled),
      "the mounted WeCom credential and provisional owner clear",
      15_000
    );

    await dingtalkCard.getByRole("button", { name: "Configure", exact: true }).click();
    dingtalkConfigurationDialog = page.getByRole("dialog", { name: "DingTalk behavior" });
    expect(await dingtalkConfigurationDialog.getByLabel("DingTalk AppKey").inputValue())
      .toBe(DINGTALK_SYSTEM_APP_KEY);
    expect(await dingtalkConfigurationDialog.getByLabel("Group conversation activation rules").inputValue())
      .toBe(`${DINGTALK_SYSTEM_GROUP_ID}=always\ncid-ding-muted=disabled`);
    await page.keyboard.press("Escape");
    await dingtalkConfigurationDialog.waitFor({ state: "hidden" });

    await settings.getByRole("button", { name: "Add Feishu", exact: true }).first().click();
    const feishuCreateDialog = page.getByRole("dialog", { name: "Add Feishu" });
    await feishuCreateDialog.getByLabel("App ID").fill(FEISHU_SYSTEM_APP_ID);
    await feishuCreateDialog.getByRole("button", { name: "Continue", exact: true }).click();
    const feishuCredentialDialog = page.getByRole("dialog", { name: "Add App Secret" });
    await feishuCredentialDialog.getByLabel("App Secret").fill(FEISHU_SYSTEM_APP_SECRET);
    await feishuCredentialDialog.getByRole("button", { name: "Save", exact: true }).click();
    await feishuCredentialDialog.waitFor({ state: "hidden" });
    expect(await page.locator("body").innerText()).not.toContain(FEISHU_SYSTEM_APP_SECRET);

    const feishuCard = settings.locator(".messaging-connection-card").filter({
      has: page.getByRole("heading", { name: "Feishu", exact: true })
    });
    await feishuCard.getByText("Connected", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    await feishuCard.getByText("Waiting for first direct message", { exact: true }).first().waitFor({ state: "visible" });
    await feishuCard.getByRole("button", { name: "Test", exact: true }).click();
    await feishuCard.getByText("Connected as Joko Feishu bot.", { exact: true }).waitFor({
      state: "visible",
      timeout: 15_000
    });

    await feishuCard.getByRole("button", { name: "Configure", exact: true }).click();
    let feishuConfigurationDialog = page.getByRole("dialog", { name: "Feishu behavior" });
    expect(await feishuConfigurationDialog.getByLabel("App ID").inputValue()).toBe(FEISHU_SYSTEM_APP_ID);
    await feishuConfigurationDialog.getByLabel("Lifecycle announcements").uncheck();
    await choose(page, feishuConfigurationDialog, "Acknowledgement reactions", "Expressive");
    await choose(page, feishuConfigurationDialog, "Direct-message replies", "Quote first part");
    await choose(page, feishuConfigurationDialog, "Group replies", "Quote first part");
    await choose(page, feishuConfigurationDialog, "Group execution permission", "Bypass permissions");
    await feishuConfigurationDialog.getByLabel("Group chat activation rules").fill(
      `${FEISHU_SYSTEM_GROUP_ID}=always\noc-feishu-muted=disabled`
    );
    await feishuConfigurationDialog.getByRole("button", { name: "Save", exact: true }).click();
    await feishuConfigurationDialog.waitFor({ state: "hidden" });

    await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.channel === MessagingChannel.FEISHU
        && connection.feishuConfiguration?.appId === FEISHU_SYSTEM_APP_ID
        && !connection.feishuConfiguration.lifecycleAnnouncements
        && connection.feishuConfiguration.emojiReactions === FeishuEmojiReactions.EXPRESSIVE
        && connection.feishuConfiguration.replyQuoteDm === FeishuReplyQuoteMode.FIRST
        && connection.feishuConfiguration.replyQuoteGroup === FeishuReplyQuoteMode.FIRST
        && connection.feishuConfiguration.groupPermissionMode === PermissionMode.BYPASS_PERMISSIONS
        && connection.feishuConfiguration.groupActivationRules.some((rule) =>
          rule.chatId === FEISHU_SYSTEM_GROUP_ID && rule.activation === FeishuGroupActivation.ALWAYS)
        && connection.feishuConfiguration.groupActivationRules.some((rule) =>
          rule.chatId === "oc-feishu-muted" && rule.activation === FeishuGroupActivation.DISABLED)),
      "the mounted Feishu behavior matrix",
      15_000
    );

    await feishuCard.getByRole("button", { name: "Configure", exact: true }).click();
    feishuConfigurationDialog = page.getByRole("dialog", { name: "Feishu behavior" });
    expect(await feishuConfigurationDialog.getByLabel("Lifecycle announcements").isChecked()).toBe(false);
    expect((await feishuConfigurationDialog.getByLabel("Group execution permission").textContent())?.trim())
      .toBe("Bypass permissions");
    expect(await feishuConfigurationDialog.getByLabel("Group chat activation rules").inputValue())
      .toBe(`${FEISHU_SYSTEM_GROUP_ID}=always\noc-feishu-muted=disabled`);
    await page.keyboard.press("Escape");
    await feishuConfigurationDialog.waitFor({ state: "hidden" });

    await settings.getByRole("button", { name: "Add Lark", exact: true }).first().click();
    const larkCreateDialog = page.getByRole("dialog", { name: "Add Lark" });
    await larkCreateDialog.getByLabel("App ID").fill(LARK_SYSTEM_APP_ID);
    await larkCreateDialog.getByRole("button", { name: "Continue", exact: true }).click();
    const larkCredentialDialog = page.getByRole("dialog", { name: "Add App Secret" });
    await larkCredentialDialog.getByLabel("App Secret").fill(LARK_SYSTEM_APP_SECRET);
    await larkCredentialDialog.getByRole("button", { name: "Save", exact: true }).click();
    await larkCredentialDialog.waitFor({ state: "hidden" });
    expect(await page.locator("body").innerText()).not.toContain(LARK_SYSTEM_APP_SECRET);

    const larkCard = settings.locator(".messaging-connection-card").filter({
      has: page.getByRole("heading", { name: "Lark", exact: true })
    });
    await larkCard.getByText("Connected", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    await larkCard.getByRole("button", { name: "Test", exact: true }).click();
    await larkCard.getByText("Connected as Joko Lark bot.", { exact: true }).waitFor({
      state: "visible",
      timeout: 15_000
    });
    await larkCard.getByRole("button", { name: "Configure", exact: true }).click();
    const larkConfigurationDialog = page.getByRole("dialog", { name: "Lark behavior" });
    expect(await larkConfigurationDialog.getByLabel("App ID").inputValue()).toBe(LARK_SYSTEM_APP_ID);
    await larkConfigurationDialog.getByLabel("Group chat activation rules").fill("oc-lark-approved=mention");
    await larkConfigurationDialog.getByRole("button", { name: "Save", exact: true }).click();
    await larkConfigurationDialog.waitFor({ state: "hidden" });

    const persistedFeishuAndLark = await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.channel === MessagingChannel.LARK
        && connection.feishuConfiguration?.appId === LARK_SYSTEM_APP_ID
        && connection.feishuConfiguration.groupActivationRules.some((rule) =>
          rule.chatId === "oc-lark-approved" && rule.activation === FeishuGroupActivation.MENTION)),
      "the mounted Lark behavior matrix",
      15_000
    );
    await browserErrors.verifyConfigurationRecovery("feishu", persistedFeishuAndLark.connections);

    await card.getByRole("button", { name: "Clear token", exact: true }).click();
    const clearDialog = page.getByRole("alertdialog", { name: "Clear bot token?" });
    await clearDialog.getByText("The connection goes offline immediately", { exact: false }).waitFor({ state: "visible" });
    await clearDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await clearDialog.waitFor({ state: "hidden" });

    await discordCard.getByRole("button", { name: "Clear token", exact: true }).click();
    const discordClearDialog = page.getByRole("alertdialog", { name: "Clear bot token?" });
    await discordClearDialog.getByRole("button", { name: "Clear token", exact: true }).click();
    await discordClearDialog.waitFor({ state: "hidden" });
    await discordCard.getByText("Needs token", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    expect(await reconnect.count()).toBe(0);
    expect(ownerNotices()).toEqual([linked, online, "Joko is disconnecting because its Discord credential was cleared."]);
    await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.channel === MessagingChannel.DISCORD && !connection.credentialConfigured && !connection.enabled),
      "the mounted Discord credential clear",
      15_000
    );

    await dingtalkCard.getByRole("button", { name: "Clear AppSecret", exact: true }).click();
    const dingtalkClearDialog = page.getByRole("alertdialog", { name: "Clear DingTalk AppSecret?" });
    await dingtalkClearDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dingtalkClearDialog.waitFor({ state: "hidden" });
    await dingtalkCard.getByRole("button", { name: "Clear AppSecret", exact: true }).click();
    const confirmedDingTalkClearDialog = page.getByRole("alertdialog", { name: "Clear DingTalk AppSecret?" });
    await confirmedDingTalkClearDialog.getByRole("button", { name: "Clear AppSecret", exact: true }).click();
    await confirmedDingTalkClearDialog.waitFor({ state: "hidden" });
    await dingtalkCard.getByText("Needs AppSecret", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => value.connections.some((connection) =>
        connection.channel === MessagingChannel.DINGTALK
        && connection.ownerProviderUserId === undefined
        && !connection.credentialConfigured
        && !connection.enabled),
      "the mounted DingTalk credential and provisional owner clear",
      15_000
    );

    await feishuCard.getByRole("button", { name: "Clear App Secret", exact: true }).click();
    const feishuClearDialog = page.getByRole("alertdialog", { name: "Clear App Secret?" });
    await feishuClearDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await feishuClearDialog.waitFor({ state: "hidden" });
    await feishuCard.getByRole("button", { name: "Clear App Secret", exact: true }).click();
    const confirmedFeishuClearDialog = page.getByRole("alertdialog", { name: "Clear App Secret?" });
    await confirmedFeishuClearDialog.getByRole("button", { name: "Clear App Secret", exact: true }).click();
    await confirmedFeishuClearDialog.waitFor({ state: "hidden" });
    await feishuCard.getByText("Needs App Secret", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });

    await larkCard.getByRole("button", { name: "Clear App Secret", exact: true }).click();
    const larkClearDialog = page.getByRole("alertdialog", { name: "Clear App Secret?" });
    await larkClearDialog.getByRole("button", { name: "Clear App Secret", exact: true }).click();
    await larkClearDialog.waitFor({ state: "hidden" });
    await larkCard.getByText("Needs App Secret", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    await waitFor(
      () => inspector.clients.messaging.getMessagingSettings({}),
      (value) => {
        const connections = value.connections.filter((connection) =>
          connection.channel === MessagingChannel.FEISHU || connection.channel === MessagingChannel.LARK);
        return connections.length === 2
          && connections.every((connection) => !connection.credentialConfigured && !connection.enabled);
      },
      "the mounted Feishu and Lark credential clear",
      15_000
    );

    expect(await overflow(page)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 390, height: 844 });
    await card.getByRole("button", { name: "Configure", exact: true }).waitFor({ state: "visible" });
    await discordCard.getByRole("button", { name: "Configure", exact: true }).waitFor({ state: "visible" });
    await dingtalkCard.getByRole("button", { name: "Configure", exact: true }).waitFor({ state: "visible" });
    await feishuCard.getByRole("button", { name: "Configure", exact: true }).waitFor({ state: "visible" });
    await larkCard.getByRole("button", { name: "Configure", exact: true }).waitFor({ state: "visible" });
    await wecomCard.getByRole("button", { name: "Configure", exact: true }).waitFor({ state: "visible" });
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    expect(await card.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(await discordCard.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(await dingtalkCard.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(await feishuCard.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(await larkCard.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(await wecomCard.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(browserErrors.unexpected()).toEqual([]);

    const bridge = blueBubbles = await startIMessageSystemFixture();
    await settings.getByRole("button", { name: "Add iMessage", exact: true }).click();
    const iMessageSetup = page.getByRole("dialog", { name: "Add iMessage", exact: true });
    await iMessageSetup.getByLabel("BlueBubbles server URL").fill(bridge.origin);
    await iMessageSetup.getByLabel("Owner’s iMessage phone number or email address").fill(IMESSAGE_SYSTEM_OWNER);
    await iMessageSetup.getByLabel("Chat GUID").fill(IMESSAGE_SYSTEM_DIRECT);
    await iMessageSetup.getByRole("button", { name: "Add chat", exact: true }).click();
    await iMessageSetup.getByLabel("Chat GUID").nth(1).fill(IMESSAGE_SYSTEM_GROUP);
    await choose(page, iMessageSetup, "Group activation rules", "Every message");
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    await iMessageSetup.getByRole("button", { name: "Save", exact: true }).click();
    const iMessageSecret = page.getByRole("dialog", { name: "Add BlueBubbles password", exact: true });
    await iMessageSecret.getByLabel("BlueBubbles password", { exact: true }).fill(IMESSAGE_SYSTEM_PASSWORD);
    await iMessageSecret.getByRole("button", { name: "Save", exact: true }).click();
    const iMessageCard = settings.locator(".messaging-connection-card").filter({
      has: page.getByRole("heading", { name: "iMessage", exact: true })
    });
    await iMessageCard.getByText("Connected", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    const iMessageSettings = (await inspector.clients.messaging.getMessagingSettings({})).connections.find(
      connection => connection.channel === MessagingChannel.IMESSAGE);
    expect(iMessageSettings).toMatchObject({ ownerProviderUserId: IMESSAGE_SYSTEM_OWNER, credentialConfigured: true,
      imessageConfiguration: { serverOrigin: bridge.origin, chats: [{ chatGuid: IMESSAGE_SYSTEM_DIRECT },
        { chatGuid: IMESSAGE_SYSTEM_GROUP, activation: IMessageGroupActivation.ALWAYS }] } });
    await iMessageCard.getByRole("button", { name: "Clear BlueBubbles password", exact: true }).click();
    const clearIMessage = page.getByRole("alertdialog", { name: "Clear BlueBubbles password", exact: true });
    await clearIMessage.getByRole("button", { name: "Clear BlueBubbles password", exact: true }).click();
    await clearIMessage.waitFor({ state: "hidden" });
    expect(await page.locator("body").innerText()).not.toContain(IMESSAGE_SYSTEM_PASSWORD);

    const durableProjection = JSON.stringify({
      settings: fixture.application.store.listSettings(),
      connections: fixture.application.store.listMessagingConnections(),
      diagnostics: fixture.application.store.listDiagnostics({ limit: 200 })
    }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    expect(durableProjection).not.toContain(TELEGRAM_SYSTEM_TOKEN);
    expect(durableProjection).not.toContain(DISCORD_SYSTEM_TOKEN);
    expect(durableProjection).not.toContain(DINGTALK_SYSTEM_APP_SECRET);
    expect(durableProjection).not.toContain(FEISHU_SYSTEM_APP_SECRET);
    expect(durableProjection).not.toContain(LARK_SYSTEM_APP_SECRET);
    expect(durableProjection).not.toContain(WECOM_SYSTEM_BOT_SECRET);
  });
});

function observeBrowserErrors(page: Page) {
  const errors: string[] = [];
  const recovered: string[] = [];
  const configurationSaves: Record<"discord" | "feishu", Response[]> = { discord: [], feishu: [] };
  page.on("pageerror", (error) => errors.push(`pageerror:${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") {
      const location = message.location();
      errors.push(`console:${message.text()}:${location.url}:${location.lineNumber}`);
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(`response:${response.status()}:${response.url()}`);
    const path = new URL(response.url()).pathname;
    if (path === "/joko.v1.MessagingService/UpdateDiscordMessagingConfiguration") configurationSaves.discord.push(response);
    if (path === "/joko.v1.MessagingService/UpdateFeishuMessagingConfiguration") configurationSaves.feishu.push(response);
  });
  return {
    clear: () => { errors.splice(0); recovered.splice(0); configurationSaves.discord.splice(0); configurationSaves.feishu.splice(0); },
    verifyConfigurationRecovery: async (channel: "discord" | "feishu", persisted: readonly MessagingConnection[]) => {
      // Runtime cursor updates can race a save. Accept only an actual revision-only
      // retry with an unchanged payload, a successful receipt, and durable settings.
      const saves = configurationSaves[channel].map(response => {
        const request = response.request();
        expect(request.method()).toBe("POST");
        expect(request.headers()["content-type"]).toMatch(/^application\/proto/u);
        const bytes = required(request.postDataBuffer(), `${channel} configuration request`);
        expect(bytes.length).toBeLessThanOrEqual(64 * 1024);
        const input = channel === "discord" ? fromBinary(UpdateDiscordMessagingConfigurationRequestSchema, bytes)
          : fromBinary(UpdateFeishuMessagingConfigurationRequestSchema, bytes);
        return { response, input };
      });
      const verifiedConnections = new Set<string>();
      for (const [index, failed] of saves.entries()) {
        if (failed.response.status() !== 409) continue;
        expect(await failed.response.json()).toMatchObject({
          code: "aborted", message: "Messaging connection changed. Refresh and retry."
        });
        expect(verifiedConnections.has(failed.input.connectionId)).toBe(false);
        const retry = required(saves.slice(index + 1).find(save =>
          save.input.connectionId === failed.input.connectionId), `successful ${channel} revision retry`);
        expect(retry.response.status()).toBe(200);
        expect(retry.input.expectedGeneration).toBe(failed.input.expectedGeneration);
        expect(retry.input.configuration).toEqual(required(failed.input.configuration, `original ${channel} configuration`));
        if ("ownerProviderUserId" in failed.input && "ownerProviderUserId" in retry.input) {
          expect(retry.input.ownerProviderUserId).toBe(failed.input.ownerProviderUserId);
        }
        expect(required(retry.input.expectedRevision, "retry revision").value)
          .toBeGreaterThan(required(failed.input.expectedRevision, "original revision").value);
        const body = await retry.response.body();
        const response = channel === "discord" ? fromBinary(UpdateDiscordMessagingConfigurationResponseSchema, body)
          : fromBinary(UpdateFeishuMessagingConfigurationResponseSchema, body);
        const receipt = required(response.connection, `${channel} save receipt`);
        const receiptConfiguration = channel === "discord" ? receipt.discordConfiguration : receipt.feishuConfiguration;
        expect(receipt.connectionId).toBe(failed.input.connectionId);
        expect(receipt.generation).toBe(retry.input.expectedGeneration + 1n);
        expect(receiptConfiguration).toEqual(retry.input.configuration);
        expect(required(receipt.revision, "saved revision").value)
          .toBeGreaterThan(required(retry.input.expectedRevision, "retry revision").value);
        const durable = required(persisted.find(connection => connection.connectionId === receipt.connectionId),
          `durable ${channel} settings`);
        expect(durable.generation).toBe(receipt.generation);
        expect(channel === "discord" ? durable.discordConfiguration : durable.feishuConfiguration).toEqual(receiptConfiguration);
        expect(required(durable.revision, "durable revision").value)
          .toBeGreaterThanOrEqual(required(receipt.revision, "saved revision").value);
        verifiedConnections.add(failed.input.connectionId);
        recovered.push(`response:409:${failed.response.url()}`,
          `console:Failed to load resource: the server responded with a status of 409 (Conflict):${failed.response.url()}:0`);
      }
    },
    unexpected: () => {
      const remaining = [...errors];
      for (const error of recovered) {
        const index = remaining.indexOf(error);
        if (index !== -1) remaining.splice(index, 1);
      }
      return remaining;
    }
  };
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

async function choose(page: Page, scope: ReturnType<Page["getByRole"]>, label: string, option: string): Promise<void> {
  await scope.getByLabel(label).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

function required<T>(value: T | null | undefined | "", label: string): T {
  if (value === undefined || value === null || value === "") throw new Error(`${label} is required.`);
  return value;
}

function nonBlankEnvironment(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function requiredEnvironment(name: string): string {
  return required(nonBlankEnvironment(name), `${name} for the mounted Messaging E3`);
}
