import { followGroupLink, publishGroupLink } from "./network-message-link-product.js";
import { create, fromBinary } from "@bufbuild/protobuf";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import { isExtensionUiRequest, PiAdapterError, PiRpcTransport } from "@joko/adapter-pi";
import {
  buildPublicTaskLink,
  CreatePartnerRequestSchema,
  decodePartnerPortrait,
  partnerPortraitSvg,
  PartnerCapabilitiesSchema,
  PartnerDelegationStatus,
  PartnerDraftSchema,
  PartnerGender,
  PartnerModelRouteSchema,
  ClaimPartnerNetworkRequestSchema,
  PublishPartnerNetworkActorRequestSchema,
  GetPartnerDelegationRequestSchema,
  GetPartnerDelegationResponseSchema,
  GetPartnerGlanceResponseSchema,
  CancelPartnerDelegationRequestSchema,
  CancelPartnerDelegationResponseSchema,
  CreatePartnerNetworkRequestSchema,
  InvitePartnerNetworkRequestSchema,
  InvitePartnerNetworkResponseSchema,
  JoinPartnerNetworkRequestSchema,
  JoinPartnerNetworkResponseSchema,
  ManagePartnerNetworkRequestSchema,
  PreviewPartnerNetworkResponseSchema,
  SendPartnerNetworkRequestSchema,
  SendPartnerNetworkResponseSchema,
  SettlePartnerNetworkRequestSchema,
  MessagingChannel,
  MessagingConnectionRuntimeStatus,
  TelegramEmojiReactions,
  TelegramGroupActivation,
  TelegramMessagingConfigurationSchema,
  TelegramReplyQuoteMode,
  OperationState,
  PermissionMode,
  RunState
} from "@joko/contracts";
import { chromium, type Browser, type Page, type Request, type Response, type Route } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSessionMutation, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import {
  REAL_PI_MODEL_ID,
  REAL_PI_PROVIDER_ID,
  RealPiSystemFixture,
  type CapturedProviderRequest,
  type RealPiProviderResponder
} from "./real-pi-fixture.js";
import { pairMountedNode, waitFor } from "./fixture.js";
import { verifyBundledPartner } from "./partner-import-product.js";
import { TELEGRAM_SYSTEM_OWNER_ID, TELEGRAM_SYSTEM_TOKEN, TelegramSystemFixture } from "./telegram-system-fixture.js";

const PRIVATE_COMMAND = "PARTNER_E3_SEND_PRIVATE";
const PRIVATE_MESSAGE = "PRIVATE_BOUNDARY_E3: verify the durable recovery fence.";
const PRIVATE_REPLY = "PRIVATE_REPLY_E3: the recovery fence is durable.";
const COMPLETE_COMMAND = "PARTNER_E3_DELEGATE_COMPLETE";
const COMPLETE_TITLE = "Mounted recovery audit";
const COMPLETE_OBJECTIVE = "CHILD_COMPLETE_E3: audit the recovery boundary and return one concrete result.";
const COMPLETE_REPLY = "DELEGATION_RESULT_E3: the recovery boundary is durable.";
const CANCEL_COMMAND = "PARTNER_E3_DELEGATE_CANCEL";
const CANCEL_TITLE = "Mounted cancellation audit";
const CANCEL_OBJECTIVE = "CHILD_CANCEL_E3: wait until the parent cancels this durable task.";
const ARTIFACT_FILE = "delegation-recovery-report.txt";

const MOUNTED_CHAIN_ENABLED = nonBlankEnvironment("JOKO_BROWSER_EXECUTABLE") !== undefined
  && nonBlankEnvironment("JOKO_MOUNTED_WEB_DIR") !== undefined;
const mountedIt = MOUNTED_CHAIN_ENABLED ? it : it.skip;

async function captureGlance(page: Page, label: string) {
  if (!process.env.RUNNER_TEMP) return;
  const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "partners");
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, "glance-" + label + ".png"), animations: "disabled",
    mask: [page.locator("input,textarea,.partner-glance__content p strong")] });
}

describe("mounted Partner collaboration product chain", () => {
  let fixture: RealPiSystemFixture | undefined;
  let pairedSource: RealPiSystemFixture | undefined;
  let browser: Browser | undefined;
  let telegramFixture: TelegramSystemFixture | undefined;
  let restoreNativeRpcObservation: (() => void) | undefined;

  afterEach(async ({ task }) => {
    restoreNativeRpcObservation?.(); restoreNativeRpcObservation = undefined;
    if (task.result?.state === "fail" && process.env.RUNNER_TEMP !== undefined) {
      try {
        const page = browser?.contexts()[0]?.pages()[0];
        if (page !== undefined) {
          const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "partners");
          await mkdir(directory, { recursive: true });
          await writeFile(join(directory, "product-chain-failed.json"), JSON.stringify({
            sourceCommit: process.env.GITHUB_SHA,
            connectionPageVisible: await page.locator(".connection-screen").isVisible(),
            dialogs: await page.getByRole("dialog").count(),
            alerts: await page.getByRole("alert").allTextContents(),
            workspaceStates: await page.locator(".partner-workspace-state").allTextContents(),
            reading: await page.evaluate(() => ({ visibility: document.visibilityState, focused: document.hasFocus(),
              activeElement: document.activeElement?.tagName, timelines: [...document.querySelectorAll<HTMLElement>(".timeline")].slice(0, 4).map(element => ({
                sessionId: element.dataset.timelineSessionId, height: element.clientHeight,
                distanceFromEnd: element.scrollHeight - element.scrollTop - element.clientHeight,
                focused: document.activeElement === element || element.contains(document.activeElement)
              })) })),
            pageText: (await page.locator("body").innerText({ timeout: 5_000 })).slice(-6_000)
          }, null, 2));
          await page.screenshot({ path: join(directory, "product-chain-failed.png"),
            mask: [page.locator("input,textarea")], fullPage: true, timeout: 5_000 });
        }
      } catch { console.error("Partner product-chain failure evidence was unavailable."); }
    }
    await browser?.close();
    browser = undefined;
    try { await fixture?.close({ removeRoot: true }); }
    finally {
      fixture = undefined;
      await pairedSource?.close({ removeRoot: true });
      pairedSource = undefined;
      await telegramFixture?.close();
      telegramFixture = undefined;
    }
  });

  mountedIt("applies a shuffled Partner portrait in both poses and restores the selected frame after dollar lenses", { timeout: 90_000 }, async () => {
    const node = fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR") });
    const manager = await node.pair("Portrait owner");
    const { partnerId } = await createPartner(node, manager, "Skye", "nightfall");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await pairPartnerBrowser(page, node, "Portrait Web");
    await page.locator(partnerCard(partnerId)).getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("tab", { name: "Profile settings", exact: true }).click();
    const customize = page.getByRole("button", { name: "Customize avatar", exact: true });
    await customize.click();
    const studio = page.getByRole("dialog", { name: "Avatar Studio", exact: true });
    const click = (name: string) => studio.getByRole("button", { name, exact: true }).click();
    const choice = (group: string, name: string) => studio.getByRole("group", { name: group, exact: true })
      .getByRole("button", { name, exact: true });
    const capture = async (label: string) => {
      await studio.locator("img").evaluateAll(images => Promise.all(images.map(image => (image as HTMLImageElement).decode())));
      expect(await studio.locator(".portrait-studio").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect(await studio.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect(await studio.evaluate(el => {
        const bounds = el.querySelector(".portrait-studio")!.getBoundingClientRect();
        return [...el.querySelectorAll(".portrait-studio__pair img")].every(image => {
          const rect = image.getBoundingClientRect();
          return rect.width >= 100 && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
        });
      })).toBe(true);
      if (process.env.RUNNER_TEMP) {
        const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "partners");
        await mkdir(directory, { recursive: true });
        await page.screenshot({ path: join(directory, "portrait-" + label + ".png"), animations: "disabled" });
      }
    };
    await click("Berry Pop");
    await choice("Frame color", "Jade").click();
    await click("Dollars");
    expect(await studio.getByRole("group", { name: "Frame color" }).count()).toBe(0);
    await click("Clear");
    expect(await choice("Frame color", "Jade").getAttribute("aria-pressed")).toBe("true");
    await capture("wide");
    await click("Lock Eyewear");
    await click("Lock Frame color");
    await click("Lock Lenses");
    await click("Shuffle");
    await click("Close-up");
    await page.getByRole("dialog", { name: "Close-up", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await studio.waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await choice("Frame color", "Jade").scrollIntoViewIfNeeded();
    expect(await studio.evaluate(el => el.contains(document.activeElement))).toBe(true);
    await capture("narrow");
    const pair = await studio.locator(".portrait-studio__pair img").evaluateAll(images => images.map(image => (image as HTMLImageElement).src));
    expect(pair).toHaveLength(2);
    await click("Use avatar");
    const saved = await waitFor(async () => (await manager.clients.partner.listPartners({})).partners
      .find(row => row.partnerId === partnerId)?.avatar?.value, value => value?.case === "presetId" && value.value !== "nightfall", "saved portrait");
    if (saved?.case !== "presetId") throw new Error("Missing saved portrait");
    expect(decodePartnerPortrait(saved.value)).toMatchObject({ glasses: "candy", frameColor: "jade", effect: "none" });
    expect(pair.map(uri => decodeURIComponent(uri.slice(uri.indexOf(",") + 1)))).toEqual([
      partnerPortraitSvg(saved.value), partnerPortraitSvg(saved.value, true)
    ]);
    await customize.click();
    await click("Payday");
    await studio.locator(".modal__actions").getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await customize.locator("img").getAttribute("src")).toBe(pair[0]);
    expect(errors).toEqual([]);
  });

  mountedIt("keeps companion failures in their original threads on narrow production Web", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const node = fixture, manager = await node.pair("Failure inspector");
    const partner = await createPartner(node, manager, "Nova", "mint-crane");
    const api = manager.clients.partnerNetwork;
    const room = required((await api.createPartnerNetwork({ operationId: "failure-room", name: "Failure review",
      displayName: "Owner" })).room, "the failure room");
    const currentRoom = async () => required((await api.getPartnerNetwork({ roomId: room.id })).snapshot?.room, "the current room");
    expect((await currentRoom()).unreadCount).toBe(0n);
    const notes = required((await api.sendPartnerNetwork({ roomId: room.id, operationId: "notes", text: "Review the notes" })).message, "notes thread");
    const report = required((await api.sendPartnerNetwork({ roomId: room.id, operationId: "report", text: "Review the report" })).message, "report thread");
    const joined = required((await api.managePartnerNetwork({ roomId: room.id, operationId: "add-nova",
      expectedRevision: (await currentRoom()).revision, action: "add-partner", actorId: partner.partnerId })).room, "the original room with its companion");
    const host = required(node.application.partnerNetwork, "the conversation runtime").options.host;
    const actor = required(joined.members.find(member => member.kind === "partner"), "the companion");
    const failIn = (threadRootId: string, operationId: string, text: string, failureCode: string) => {
      const source = host.send(create(SendPartnerNetworkRequestSchema, { roomId: room.id, operationId, threadRootId,
        text, mentions: [actor.id] }), room.selfId);
      const execution = required(host.claim(create(ClaimPartnerNetworkRequestSchema, { roomId: room.id, actorId: actor.id }), room.selfId).execution,
        "the original request lease");
      expect(execution.sourceMessageId).toBe(source.id);
      host.settle(create(SettlePartnerNetworkRequestSchema, { roomId: room.id, executionId: execution.id, lease: execution.lease,
        action: "fail", failureCode }), room.selfId);
      return { executionId: execution.id, lease: execution.lease, sourceMessageId: source.id, threadRootId };
    };
    const first = failIn(notes.id, "notes-input", "Check the original notes", "NETWORK_ERROR");
    const second = failIn(report.id, "report-input", "Check the original report", "RATE_LIMITED");
    const currentFailures = async () => (await api.readPartnerNetworkFailures({ roomId: room.id,
      sourceMessageIds: [first.sourceMessageId, second.sourceMessageId] })).executions;
    const exactFailures = [first, second].map(({ executionId, lease, sourceMessageId }) =>
      expect.objectContaining({ id: executionId, lease, sourceMessageId }));
    expect(await currentFailures()).toEqual(expect.arrayContaining(exactFailures));
    expect((await currentRoom()).unreadCount).toBe(0n);

    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "en-US", hasTouch: true,
      colorScheme: "dark", reducedMotion: "reduce" });
    await pairPartnerBrowser(page, node, "Failure review Web");
    const group = page.locator(".partner-network-section").getByRole("button", { name: /^Failure review Owner/u });
    await group.waitFor({ state: "visible" });
    const closeNavigation = page.locator(".sidebar").getByRole("button", { name: "Close navigation", exact: true });
    if (await closeNavigation.isVisible()) await closeNavigation.click();
    await group.click();
    const openReplies = async (id: string) => {
      const row = page.locator(`.partner-network-main [data-rendered-share-message-id="${id}"]`);
      await row.getByRole("button", { name: /^1 Thread\b/u }).click();
    };
    await page.locator(`.partner-network-main [data-rendered-share-message-id="${report.id}"]`).waitFor();
    expect(await page.getByRole("button", { name: /companion failure/iu }).count()).toBe(0);
    await openReplies(report.id);
    const topic = page.locator(".partner-network-thread");
    await topic.getByText("Check the original report", { exact: true }).waitFor({ state: "visible" });
    await topic.locator(`[data-network-execution-failure="${second.executionId}"][data-failure-lease="${second.lease}"]`).waitFor({ state: "visible" });
    expect(await topic.getByText("Check the original notes", { exact: true }).count()).toBe(0);
    await topic.getByText(/temporarily rate limited/u).waitFor();
    expect(await topic.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(await currentFailures()).toEqual(expect.arrayContaining(exactFailures));

    const main = page.locator(".partner-network-main");
    expect(await main.isVisible()).toBe(false);
    await expect.poll(async () => (await currentRoom()).readSequence, { timeout: 10_000 }).toBeGreaterThanOrEqual(report.sequence);
    const before = (await currentRoom()).readSequence;
    // Let the mounted but hidden main chat receive two separate polls.
    // The second arrival also bounds the check for a delayed acknowledgement of the first.
    const publish = async (operationId: string, text: string) => {
      const message = host.publish(create(PublishPartnerNetworkActorRequestSchema, {
        roomId: room.id, actorId: actor.id, operationId, text
      }), room.selfId);
      const row = main.locator(`[data-rendered-share-message-id="${message.id}"]`);
      await row.waitFor({ state: "attached" });
      expect(await row.textContent()).toContain(text);
      expect(await row.isVisible()).toBe(false);
      return message;
    };
    const hidden = await publish("hidden-note", "News from the main group");
    const latest = await publish("hidden-followup", "Second update to the group");
    expect(hidden.sequence).toBeGreaterThan(before);
    expect(latest.sequence).toBeGreaterThan(hidden.sequence);
    expect((await currentRoom()).readSequence).toBe(before);
    await topic.getByRole("button", { name: "Close", exact: true }).click();
    await main.getByText(latest.text, { exact: true }).waitFor({ state: "visible" });
    await expect.poll(async () => (await currentRoom()).readSequence, { timeout: 10_000 }).toBe(latest.sequence);
    await openReplies(notes.id);
    await topic.getByText("Check the original notes", { exact: true }).waitFor();
    await topic.locator(`[data-network-execution-failure="${first.executionId}"][data-failure-lease="${first.lease}"]`).waitFor();
    await topic.getByText(/could not connect to the model service/u).waitFor();
    expect(await topic.getByText("Check the original report", { exact: true }).count()).toBe(0);
    expect(await currentFailures()).toEqual(expect.arrayContaining(exactFailures));
    expect((await currentRoom()).unreadCount).toBe(0n);
  });

  for (const lock of ["Web Locks", "IndexedDB"]) {
    mountedIt(`recovers overlapping routine creations in two Chromium windows using ${lock}`, { timeout: 120_000 }, async () => {
      fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
      const node = fixture;
      const manager = await node.pair("Routine inspector");
      const partner = await createPartner(node, manager, "Rowan", "mint-crane");
      const device = "Routine Web";
      browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
      const context = await browser.newContext({ locale: "en-US" });
      const first = await context.newPage(), second = await context.newPage();
      const openRoutines = async (page: Page) => {
        if (lock === "IndexedDB") await page.evaluate(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
        else expect(await page.evaluate(() => typeof navigator.locks?.request)).toBe("function");
        await page.locator(partnerCard(partner.partnerId)).getByRole("button", { name: "Edit", exact: true }).click();
        await page.getByRole("tab", { name: "Profile settings", exact: true }).click();
        await page.getByRole("button", { name: "Routines", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Routines", exact: true });
        await dialog.getByLabel("Name", { exact: true }).waitFor();
        return dialog;
      };
      const receipts = (page = first) => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("joko.partner-routine-creation.v1:"))
        .map(key => localStorage.getItem(key)));
      await pairPartnerBrowser(first, node, device);
      const original = await openRoutines(first);
      await connectSavedPartnerBrowser(second, node, device);
      const other = await openRoutines(second);
      const submitRoutine = async (dialog: typeof original, name: string) => {
        await dialog.getByRole("button", { name: "New routine", exact: true }).click();
        await dialog.getByLabel("Name", { exact: true }).fill(name);
        await dialog.getByLabel("Instructions", { exact: true }).fill("Review the project.");
        await dialog.getByRole("button", { name: "Save", exact: true }).click();
      };
      let release!: () => void;
      const holdResponse = new Promise<void>(resolve => { release = resolve; });
      const saveRoute = "**/joko.v1.PartnerRoutineService/SavePartnerRoutine";
      const storedNames = async () => (await manager.clients.partnerRoutine.listPartnerRoutines({ partnerId: partner.partnerId }))
        .routines.filter(routine => !routine.builtin).map(routine => routine.definition?.name).sort();
      await first.route(saveRoute, async route => {
        const response = await route.fetch();
        await holdResponse;
        await route.fulfill({ response });
      });
      await second.route(saveRoute, async route => { await route.fetch(); await route.abort("failed"); });
      try {
        await submitRoutine(original, "First routine");
        await expect.poll(storedNames, { timeout: 10_000 }).toEqual(["First routine"]);
        const initial = await receipts();
        expect(initial).toEqual([expect.any(String)]);
        await other.getByRole("button", { name: "Refresh", exact: true }).click();
        await expect.poll(() => other.getByLabel("Name", { exact: true }).inputValue(), { timeout: 10_000 }).toBe("First routine");
        await submitRoutine(other, "Second routine");
        await other.getByRole("alert").filter({ hasText: "could not be confirmed" }).waitFor();
        const successor = await receipts(second);
        expect(successor).toEqual([expect.any(String)]);
        expect(successor).not.toEqual(initial);
        await expect.poll(() => receipts(), { timeout: 10_000 }).toEqual(successor);
        release();
        await expect.poll(() => original.getByRole("button", { name: "First routine", exact: true }).getAttribute("aria-pressed"), { timeout: 10_000 }).toBe("true");
        expect(await original.getByRole("alert").filter({ hasText: "could not be confirmed" }).count()).toBe(0);
        expect(await receipts()).toEqual(successor);
        await second.close();
        // Confirm that the original renderer receives the deletion of this
        // exact successor, independently of the recovering renderer's UI.
        const removed = await first.evaluateHandle(expected => {
          const events: string[] = [];
          window.addEventListener("storage", event => {
            if (event.storageArea === localStorage && event.key?.startsWith("joko.partner-routine-creation.v1:")
              && event.oldValue === expected && event.newValue === null && event.oldValue) events.push(event.oldValue);
          });
          return () => events;
        }, successor[0]);
        const reopened = await context.newPage();
        await connectSavedPartnerBrowser(reopened, node, device);
        const recovered = await openRoutines(reopened);
        await expect.poll(() => recovered.getByLabel("Name", { exact: true }).inputValue(), { timeout: 10_000 }).toBe("Second routine");
        expect(await receipts(reopened)).toEqual([]);
        await expect.poll(() => removed.evaluate(read => read()), { timeout: 10_000 }).toEqual(successor);
        expect(await receipts()).toEqual([]);
        expect(await storedNames()).toEqual(["First routine", "Second routine"]);
        await removed.dispose();
      } finally { release(); }
    });

    mountedIt(`recovers both committed group sends after two windows lose their replies using ${lock}`, { timeout: 120_000 }, async () => {
      fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
      const node = fixture, device = "Group Web";
      const manager = await node.pair("Group inspector");
      const room = required((await manager.clients.partnerNetwork.createPartnerNetwork({
        operationId: "group-window-recovery", name: "Window recovery", displayName: "Group owner"
      })).room, "the group");
      browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
      const context = await browser.newContext({ locale: "en-US", hasTouch: lock === "Web Locks" });
      if (lock === "IndexedDB") {
        await context.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
      }
      const openRoom = async (page: Page) => {
        await page.bringToFront();
        await page.locator(".partner-network-section").getByRole("button", { name: "Window recovery Group owner", exact: true }).click();
        await page.locator(".partner-network-main textarea:enabled").waitFor();
        expect(await page.evaluate(() => typeof navigator.locks?.request)).toBe(lock === "IndexedDB" ? "undefined" : "function");
      };
      const first = await context.newPage(), second = await context.newPage();
      await pairPartnerBrowser(first, node, device);
      await openRoom(first);
      await connectSavedPartnerBrowser(second, node, device);
      await openRoom(second);
      const path = "**/joko.v1.PartnerNetworkService/SendPartnerNetwork";
      const sent: { operationId: string; text: string }[] = [];
      const observe = (page: Page, drop: boolean, hold?: () => Promise<void>) => page.route(path, async route => {
        const { operationId, text } = fromBinary(SendPartnerNetworkRequestSchema, route.request().postDataBuffer()!);
        sent.push({ operationId, text });
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        if (hold) await hold();
        if (drop) await route.abort("failed");
        else await route.fulfill({ response });
      });
      const retry = (page: Page, text: string) => page.locator(".partner-network-main article")
        .filter({ hasText: text }).getByRole("button", { name: "Retry", exact: true });
      const messages = ["First window message", "Second window message"];
      for (const [page, text] of [[first, messages[0]!], [second, messages[1]!]] as const) {
        await observe(page, true);
        await page.bringToFront();
        await page.locator(".partner-network-main textarea").fill(text);
        await page.locator(".partner-network-main").getByRole("button", { name: "Send", exact: true }).click();
        await retry(page, text).waitFor();
      }
      const originals = [...sent];
      expect(originals.map(send => send.text)).toEqual(messages);
      expect(new Set(originals.map(send => send.operationId)).size).toBe(2);
      const hostedMessages = async () => (await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: room.id }))
        .snapshot!.messages.filter(message => messages.includes(message.text)).map(({ id, text }) => ({ id, text }));
      const committed = await hostedMessages();
      expect(committed.map(message => message.text)).toEqual(messages);
      await first.close();
      await second.close();
      const reopened = await context.newPage();
      await observe(reopened, false);
      await connectSavedPartnerBrowser(reopened, node, device);
      await openRoom(reopened);
      for (const text of messages) await retry(reopened, text).waitFor();
      expect(sent).toEqual(originals);
      const remainingIds = () => reopened.evaluate(() => {
        const key = Object.keys(localStorage).find(key => key.startsWith("joko.conversation-outbox.v1:"));
        if (!key) throw new Error("Missing group outbox after reopening the room.");
        const { entries } = JSON.parse(localStorage.getItem(key)!) as { entries: { request: string }[] };
        return entries.map(entry => (JSON.parse(entry.request) as { operationId: string }).operationId);
      });
      const ids = originals.map(send => send.operationId);
      expect(await remainingIds()).toEqual(ids);
      const peer = await context.newPage();
      await connectSavedPartnerBrowser(peer, node, device);
      await openRoom(peer);
      let received!: () => void, release!: () => void;
      const peerAccepted = new Promise<void>(resolve => { received = resolve; });
      const holdReply = new Promise<void>(resolve => { release = resolve; });
      await observe(peer, false, () => { received(); return holdReply; });
      const endpoint = "/joko.v1.PartnerNetworkService/SendPartnerNetwork";
      try {
        const shared = originals[0]!;
        await retry(peer, shared.text).click();
        await peerAccepted;
        await reopened.bringToFront();
        for (const [index, original] of originals.entries()) {
          const [response] = await Promise.all([reopened.waitForResponse(response => response.url().endsWith(endpoint)), retry(reopened, original.text).click()]);
          expect(response.ok()).toBe(true);
          expect(fromBinary(SendPartnerNetworkRequestSchema, response.request().postDataBuffer()!).operationId).toBe(original.operationId);
          expect(fromBinary(SendPartnerNetworkResponseSchema, await response.body()).message?.id).toBe(committed[index]!.id);
          await expect.poll(remainingIds, { timeout: 10_000 }).toEqual(ids.slice(index + 1));
        }
        await peer.bringToFront();
        const lateReply = peer.waitForResponse(response => response.url().endsWith(endpoint));
        release();
        expect(fromBinary(SendPartnerNetworkResponseSchema, await (await lateReply).body()).message?.id).toBe(committed[0]!.id);
        await expect.poll(() => peer.locator(".partner-network-main article:not([data-rendered-share-message-id])").count(), { timeout: 10_000 }).toBe(0);
        expect(await remainingIds()).toEqual([]);
        expect(sent).toEqual([...originals, shared, ...originals]);
        expect(await hostedMessages()).toEqual(committed);

        const actions = (page: Page) => page.locator(".partner-network-main article[data-rendered-share-message-id]")
          .filter({ hasText: messages[0]! }).locator(".partner-network-message-actions");
        await peer.mouse.move(0, 0);
        await actions(peer).waitFor();
        expect(await actions(peer).evaluate(node => getComputedStyle(node).opacity)).toBe("1");
        await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: node.baseUrl });
        const copy = actions(peer).getByRole("button", { name: "Copy message", exact: true });
        await copy.focus();
        expect(await copy.evaluate(node => node === document.activeElement)).toBe(true);
        await peer.keyboard.press("Enter");
        await actions(peer).getByRole("status").filter({ hasText: /^Copied$/u }).waitFor();
        expect(await peer.evaluate(() => navigator.clipboard.readText())).toBe(messages[0]);

        if (lock === "Web Locks") {
          await copy.evaluate(node => (node as HTMLButtonElement).blur());
          await peer.setViewportSize({ width: 390, height: 900 });
          const navigation = peer.locator(".sidebar.is-open");
          if (await navigation.count()) await navigation.getByRole("button", { name: "Close navigation", exact: true }).tap();
          await navigation.waitFor({ state: "detached" });
          expect(await peer.evaluate(() => matchMedia("(any-pointer: coarse)").matches)).toBe(true);
          expect(await actions(peer).evaluate(node => getComputedStyle(node).opacity)).toBe("1");
          const createThread = actions(peer).getByRole("button", { name: "Create thread", exact: true });
          await createThread.tap();
          await peer.locator(".partner-network-thread textarea").waitFor();
        }
      } finally { release(); }
    });
  }

  mountedIt("sends a split partner message through the other paired computer without replacing the active task", { timeout: 120_000 }, async () => {
    const local = fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const text = "Send only to the project computer";
    const answer = "Confirmed by the project computer";
    const prepareRemote = async () => {
      const node = pairedSource = await RealPiSystemFixture.start({ corsOrigins: [local.baseUrl], enableInternalServer: true,
        providerResponder: () => ({ kind: "text", text: answer }) });
      const owner = await node.pair("Studio owner");
      return { node, remote: await createPartner(node, owner, "Aster", "mint-crane") };
    };
    const [first, { node, remote }] = await Promise.all([
      local.pair("Workstation owner").then(owner => createPartner(local, owner, "Morgan", "nightfall")), prepareRemote()
    ]);
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1680, height: 900 } });
    const entry = (id: string) => page.locator(`.sidebar-partners [data-sidebar-partner-id="${id}"] .partner-group-directory-row`);
    await page.goto(`${local.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
    await pairMountedNode(page, node, "Studio");
    await page.locator(partnerCard(remote.partnerId)).waitFor();
    await entry(remote.partnerId).waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await pairMountedNode(page, local, "Workstation");
    await page.locator(partnerCard(first.partnerId)).waitFor();
    await entry(first.partnerId).click();
    const localPane = page.locator(`[data-session-split-pane="${first.canonicalSessionId}"]`);
    const localDraft = localPane.locator(".composer[aria-busy=false] .composer-rich-editor__content[contenteditable=true]");
    await localDraft.fill("Local private draft");
    const localSubmit = localPane.getByRole("button", { name: "Send", exact: true });
    await waitFor(() => localSubmit.isEnabled(), value => value, "original local composer accepted its private input");
    expect(await localDraft.innerText()).toContain("Local private draft");
    const original = page.url();
    const other = page.locator(".session-split-pane").filter({ has: page.locator(`.timeline[data-timeline-session-id="${remote.canonicalSessionId}"]`) });
    await page.locator(`.sidebar-partners [data-sidebar-partner-id="${remote.partnerId}"] .partner-group-directory-row[draggable=true]`).dragTo(localPane);
    await other.locator(".partner-conversation-identity").filter({ hasText: "Aster" }).waitFor({ timeout: 15_000 });
    expect(page.url()).toBe(original);
    expect(await localDraft.innerText()).toContain("Local private draft");
    const editor = other.locator(".composer[aria-busy=false] .composer-rich-editor__content[contenteditable=true]");
    expect(await editor.innerText()).not.toContain("Local private draft");
    await editor.fill(text);
    const submit = other.getByRole("button", { name: "Send", exact: true });
    await waitFor(() => submit.isEnabled(), value => value, "original remote editor ready to submit");
    await editor.press("Enter");
    await other.locator(".timeline").getByText(answer, { exact: true }).waitFor({ timeout: 20_000 });
    const assistant = other.locator(".message-assistant").filter({ hasText: answer });
    const address = buildPublicTaskLink({
      serverId: node.application.serverId, sessionId: remote.canonicalSessionId,
      messageId: required(await assistant.getAttribute("data-message-client-id"), "message"),
      messageEventId: required(await assistant.getAttribute("data-selection-quote-source-event-id"), "completion")
    });
    expect(node.providerRequests.some(request => latestUserText(request).includes(text))).toBe(true);
    expect(node.application.store.listRuns({ sessionId: remote.canonicalSessionId }).filter(run => run.descriptor.source === "user")).toHaveLength(1);
    expect(local.providerRequests).toHaveLength(0);
    expect(await localDraft.innerText()).toContain("Local private draft");
    expect(page.url()).toBe(original);
    await other.locator(".session-split-pane__header .icon-button").click();
    await other.waitFor({ state: "detached" });
    expect(await localDraft.innerText()).toContain("Local private draft");

    // The source is still paired. Only the original address belongs in the
    // local draft, even when the editor resolves the answer across machines.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: local.baseUrl });
    await localDraft.press("ControlOrMeta+End");
    await page.evaluate(value => navigator.clipboard.writeText(value), " " + address);
    await localDraft.press("ControlOrMeta+V");
    const chip = localDraft.locator(".composer-route-reference-chip");
    await chip.getByText(answer, { exact: true }).waitFor({ timeout: 10_000 });
    expect(await chip.getAttribute("data-serialized")).toBe(address);
    expect(await chip.getAttribute("data-semantic-text")).toBeNull();
    expect(await localDraft.innerText()).toContain("Local private draft");
    expect(local.providerRequests).toHaveLength(0);
    expect(page.url()).toBe(original);
  });

  mountedIt.each(["create", "update"] as const)("reviews settings between two paired computers and returns to the original partner for deletion (%s)", { timeout: 120_000 }, async mode => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const destination = fixture;
    const prepareTarget = async () => {
      const second = await destination.pair("Destination owner");
      if (mode === "create") {
        const { directory } = await second.clients.partner.getPartnerDirectory({});
        await second.clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory!.revision, capabilities: {
          modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
          permissionMode: PermissionMode.ASK, planMode: false } });
      }
      const other = await createPartner(destination, second, "Morgan", "mint-crane");
      return { second, other };
    };
    const prepareSource = async () => {
      pairedSource = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl], enableInternalServer: true });
      const first = await pairedSource.pair("Source owner");
      const original = await createPartner(pairedSource, first, "Aster", "mint-crane");
      return { source: pairedSource, first, original };
    };
    const [{ second, other }, { source, first, original }] = await Promise.all([prepareTarget(), prepareSource()]);
    const from = first.clients.partner, to = second.clients.partner;
    const sourceProfile = async () => required((await from.getPartner({ partnerId: original.partnerId })).partner, "source");
    const targetProfile = async () => required((await to.getPartner({ partnerId: other.partnerId })).partner, "destination");
    const [target, before] = await Promise.all([targetProfile(), sourceProfile()]);
    await from.updatePartner({ partnerId: original.partnerId, expectedRevision: before.revision,
      patch: { description: "Cross-node review", gender: PartnerGender.FEMALE, allowSchedulerFollow: true } });
    const [current, originalMemory] = await Promise.all([sourceProfile(), from.getPartnerMemoryPreferences({ partnerId: original.partnerId })]);
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const [page] = await Promise.all([
      browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } }),
      from.updatePartnerMemoryPreferences({ partnerId: original.partnerId, expectedPartnerRevision: current.revision,
        expectedRevision: originalMemory.preferences!.revision, userContext: "Review the weekly release together." }),
      from.importPartnerSkill({ partnerId: original.partnerId, expectedPartnerRevision: current.revision, slug: "reports",
        name: "Reports", description: "Summarize weekly results", body: "Read the totals.", enabled: false })
    ]);
    await page.goto(`${destination.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
    const pair = async (node: RealPiSystemFixture) => {
      const local = node === destination;
      await pairMountedNode(page, node, local ? "Workstation" : "Studio");
      await page.locator(partnerCard(local ? other.partnerId : original.partnerId)).waitFor();
    };
    const entry = (id: string) => page.locator(`.sidebar-partners [data-sidebar-partner-id="${id}"] .partner-group-directory-row`);
    await pair(mode === "create" ? source : destination);
    await entry(mode === "create" ? original.partnerId : other.partnerId).waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await pair(mode === "create" ? destination : source);
    await entry(other.partnerId).waitFor();
    await entry(original.partnerId).click({ button: "right" });
    const transfer = "Copy settings to another computer";
    await page.getByRole("menuitem", { name: transfer, exact: true }).click();
    const choose = page.getByRole("dialog", { name: transfer, exact: true });
    const candidates = choose.locator(".partner-group-form > button");
    expect(await candidates.count()).toBe(1);
    await candidates.click();
    const review = page.getByRole("dialog", { name: "Review partner settings", exact: true });
    const press = async (name: string) => review.getByRole("button", { name, exact: true }).click();
    const confirm = async (name: string, match: string) => {
      const accepted = page.waitForEvent("dialog").then(async dialog => {
        const message = dialog.message();
        if (!message.includes(match)) { await dialog.dismiss(); throw new Error("Unexpected confirmation for " + name); }
        await dialog.accept();
      });
      await Promise.all([accepted, press(name)]);
    };
    let recipientId = other.partnerId;
    if (mode === "create") {
      await press("Create a partner");
      const draft = page.getByRole("dialog", { name: "Create a partner", exact: true });
      expect(await draft.locator("input[required]").inputValue()).toBe("Aster");
      await draft.getByRole("button", { name: "Invite partner", exact: true }).click();
      await review.getByText(/^Settings saved on /u).waitFor();
      const recipients = (await to.listPartners({})).partners.filter(row => row.displayName === "Aster");
      expect(recipients).toHaveLength(1);
      const recipient = recipients[0]!;
      expect(recipient).toMatchObject({ description: current.description, identitySource: current.identitySource,
        gender: PartnerGender.FEMALE, allowSchedulerFollow: false, usesDirectoryDefaults: true,
        capabilities: { permissionMode: PermissionMode.ASK } });
      expect(recipient.partnerId).not.toBe(current.partnerId);
      expect(required(recipient.canonicalSessionId, "new task")).not.toBe(current.canonicalSessionId);
      expect(required(recipient.homeTargetId, "new Home")).not.toBe(current.homeTargetId);
      recipientId = recipient.partnerId;
    } else {
      await review.getByRole("combobox").click();
      await page.getByRole("option", { name: "Morgan · " + other.partnerId, exact: true }).click();
      await confirm("Save", "Morgan");
      await review.getByText(/^Settings saved on /u).waitFor();
      const updated = await targetProfile();
      expect(updated).toMatchObject({ partnerId: target.partnerId, canonicalSessionId: target.canonicalSessionId, homeTargetId: target.homeTargetId,
        displayName: "Morgan", identitySource: current.identitySource, description: "Cross-node review", gender: PartnerGender.FEMALE,
        allowSchedulerFollow: false, capabilities: target.capabilities });
    }
    const context = async () => (await to.getPartnerMemoryPreferences({ partnerId: recipientId })).preferences!;
    const skills = async () => (await to.listPartnerSkills({ partnerId: recipientId, limit: 50 })).skills;
    const [initialContext, initialSkills] = await Promise.all([context(), skills()]);
    expect(initialContext.userContext).toBe("");
    expect(initialSkills).toHaveLength(0);
    if (mode === "update") {
      await press("Review connections and switches");
      await review.getByText(/Prefer follow-up on scheduled tasks/u).waitFor();
      await confirm("Apply these settings", other.partnerId);
      await review.getByText("Connection and switch changes saved.", { exact: true }).waitFor();
      expect(await targetProfile()).toMatchObject({ allowSchedulerFollow: true, capabilities: target.capabilities });
      await press("Review user context");
      await review.getByText("Review the weekly release together.", { exact: true }).waitFor();
      await confirm("Replace user context", other.partnerId);
      await review.getByText("User context saved for the destination partner.", { exact: true }).waitFor();
      expect((await context()).userContext).toBe("Review the weekly release together.");
    }
    await press("Review personal skills");
    await review.locator("summary").filter({ hasText: "Reports (reports)" }).click();
    await review.getByText("Read the totals.", { exact: true }).waitFor();
    await confirm("Apply skill changes", recipientId);
    await review.getByText(/^Confirmed changes/u).waitFor();
    const [copied] = await skills();
    expect(copied).toMatchObject({ slug: "reports", enabled: false });
    expect((await to.readPartnerSkill({ partnerId: recipientId, skillId: copied!.id })).skill!.body.trim()).toBe("Read the totals.");
    await review.getByRole("button", { name: "Close", exact: true }).click();
    await review.waitFor({ state: "detached" });
    await entry(original.partnerId).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    const removal = page.getByRole("dialog", { name: "Delete Aster?", exact: true });
    await removal.getByRole("textbox").fill("Aster");
    expect(await removal.getByRole("button", { name: "Delete", exact: true }).isEnabled()).toBe(true);
    await removal.getByRole("button", { name: "Cancel", exact: true }).click();
    await removal.waitFor({ state: "detached" });
    const [remainingSource, remainingDestination] = await Promise.all([sourceProfile(), targetProfile()]);
    expect(remainingSource.canonicalSessionId).toBe(original.canonicalSessionId);
    expect(remainingDestination.canonicalSessionId).toBe(other.canonicalSessionId);
    if (mode === "create") {
      expect(remainingDestination.revision).toEqual(target.revision);
      expect((await context()).userContext).toBe("");
    }
  });

  mountedIt("follows a group question from an ordinary Pi task and labels the original reply without a task link", { timeout: 120_000 }, async () => {
    const name = "Review room", question = "Which plan?", answer = "Use plan B.";
    const results: unknown[] = [];
    let groupId = "", guestId = "";
    fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true, taskSharing: true, workspaceTrusted: true,
      providerResponder: async ({ request, requestNumber }) => {
        if (JSON.stringify(request.body).includes("You are a permission reviewer for one tool call"))
          return { kind: "text", text: JSON.stringify({ verdict: "allow", reason: "The owner asked this group once." }) };
        if (lastMessageRole(request) === "tool") {
          results.push(JSON.parse((request.body["messages"] as { content: string }[]).at(-1)!.content));
          return { kind: "text", text: "Question sent." };
        }
        if (latestUserText(request).includes(answer)) return { kind: "text", text: "Received the group reply." };
        return { kind: "tool", name: "mcp__joko_session_helper__call_tool", callId: `question-${requestNumber}`,
          arguments: { name: "send_group_message", args: { group_id: groupId, text: question, mention_actor_ids: [guestId], follow_replies: true } } };
      }
    });
    const node = fixture, owner = await node.pair("Question owner"), api = owner.clients.partnerNetwork;
    const guest = await RealPiSystemFixture.start({ taskSharing: true });
    try {
      const peer = (await guest.pair("Guest")).clients.partnerNetwork;
      const room = required((await api.createPartnerNetwork({ operationId: crypto.randomUUID(), name, displayName: "Host" })).room, "group");
      groupId = room.id;
      const { invitation } = await api.invitePartnerNetwork({ operationId: crypto.randomUUID(), roomId: room.id, expectedRevision: room.revision });
      const joined = required((await peer.joinPartnerNetwork({ operationId: crypto.randomUUID(), invitation, displayName: "Visitor" })).room, "membership");
      guestId = joined.selfId;
      const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", displayName: "Question owner", permissionMode: PermissionMode.AUTO,
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
      })));
      await sendPartnerPrompt(node, owner, sessionId, `Ask Visitor in ${name} once and follow replies. ${question}`);
      expect(results).toMatchObject([{ ok: true, data: { group_id: room.id, author_actor_id: room.selfId,
        follow_replies: { status: "following", max_deliveries: 5 } } }]);
      const questions = async () => (await api.getPartnerNetwork({ roomId: room.id })).snapshot!.messages.filter(row => row.text === question);
      const sent = await questions();
      expect(sent).toMatchObject([{ authorId: room.selfId, mentions: [guestId] }]);
      await peer.sendPartnerNetwork({ operationId: crypto.randomUUID(), roomId: room.id, joinId: joined.joinId,
        threadRootId: sent[0]!.id, text: answer });
      const deliveries = () => node.application.store.listQueueItems({ sessionId }).filter(row => row.operationId.startsWith("group-reply-"));
      await waitFor(async () => deliveries(), rows => rows[0]?.state === "completed", "original task consumes the group reply", 30_000);
      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]!.body.text).toContain(answer);
      expect(await questions()).toHaveLength(1);
      const sasha = await createPartner(node, owner, "Sasha", "mint-crane", {
        gender: PartnerGender.FEMALE, allowSchedulerFollow: true
      });
      browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
      await pairPartnerBrowser(page, node, "Question reader");
      const sidebar = page.locator(".sidebar-partners");
      const view = sidebar.getByRole("button", { name: "Partner list view" });
      const partner = sidebar.locator(`[data-sidebar-partner-id="${sasha.partnerId}"] .partner-group-directory-row`);
      const order = (first: string, last: string) => waitFor(
        () => sidebar.locator(".partner-group-directory-row strong").allTextContents(),
        names => names.length === 2 && names[0] === first && names[1] === last,
        "the two original conversations in sidebar order"
      );
      await partner.waitFor();
      await sidebar.getByRole("button", { name: "Pin " + name, exact: true }).click();
      await sidebar.getByRole("button", { name: "Unpin " + name, exact: true }).waitFor();
      await order(name, "Sasha");
      await partner.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Pin Sasha", exact: true }).click();
      await partner.locator(".sidebar-partner-pin").waitFor();
      await order("Sasha", name);
      const profile = async () => required((await owner.clients.partner.getPartner({ partnerId: sasha.partnerId })).partner, "Sasha");
      const pinnedAt = required((await profile()).pinnedAt, "Sasha's original pin");
      await page.reload({ waitUntil: "domcontentloaded" });
      await connectSavedPartnerBrowser(page, node, "Question reader");
      await partner.locator(".sidebar-partner-pin").waitFor();
      expect((await profile()).pinnedAt).toEqual(pinnedAt);
      await order("Sasha", name);
      await partner.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Hide from sidebar", exact: true }).click();
      await partner.waitFor({ state: "detached" });
      const hidden = await profile();
      expect(hidden.hiddenAt).toBeDefined();
      expect(hidden.pinnedAt).toEqual(pinnedAt);
      await sidebar.getByRole("button", { name: "Hidden partners", exact: true }).click();
      await page.getByRole("button", { name: /^Show Sasha in the sidebar · /u }).click();
      await order("Sasha", name);
      expect((await profile()).hiddenAt).toBeUndefined();
      await partner.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Unpin Sasha", exact: true }).click();
      await partner.locator(".sidebar-partner-pin").waitFor({ state: "detached" });
      await order(name, "Sasha");
      expect((await profile()).pinnedAt).toBeUndefined();
      const originalGroup = sidebar.locator(".partner-group-directory-row").filter({ hasText: name });
      await originalGroup.press("Shift+F10");
      await page.getByRole("menuitem", { name: "Hide on this device", exact: true }).click();
      await originalGroup.waitFor({ state: "detached" });
      expect((await api.listPartnerNetwork({})).rooms.find(value => value.id === room.id))
        .toMatchObject({ removedFromList: false, state: "active", selfId: room.selfId });
      await sidebar.getByRole("button", { name: "Groups hidden on this device", exact: true }).click();
      await page.getByRole("button", { name: "Show " + name + " on this device", exact: true }).click();
      await order(name, "Sasha");
      await sidebar.getByRole("button", { name: "Unpin " + name, exact: true }).click();
      await sidebar.getByRole("button", { name: "Pin " + name, exact: true }).waitFor();
      const compact = page.locator(".partner-groups-navigation.partner-compact .partner-group-directory-row").filter({ hasText: name });
      await view.click();
      await page.getByRole("menuitemradio", { name: "Compact list" }).click();
      await compact.locator("small").filter({ hasText: "Visitor" }).waitFor();
      await view.click();
      await page.getByRole("menuitemradio", { name: "Avatars" }).click();
      await page.locator(`.partner-strip .partner-group-directory-row[title="${name}"]`).waitFor();
      await page.getByRole("button", { name: "Show all conversations", exact: true }).click();
      await compact.waitFor();
      await page.goto(node.baseUrl + "/#/tasks/" + sessionId);
      const timeline = page.locator(`main[data-input-session-id="${sessionId}"] .timeline`);
      const reply = timeline.locator("[data-user-msg-id]").filter({ hasText: answer });
      await reply.getByText("From group Review room · Visitor", { exact: true }).waitFor();
      expect(await reply.locator("button.message-user__participant").count()).toBe(0);
      await timeline.getByText("Received the group reply.", { exact: true }).waitFor();
      await partner.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
      const review = page.getByRole("dialog", { name: "Delete Sasha?", exact: true });
      await review.waitFor();
      const remove = review.getByRole("button", { name: "Delete", exact: true });
      expect(await remove.isDisabled()).toBe(true);
      const keep = review.getByRole("checkbox", { name: "Keep the local folder as a regular project", exact: true });
      expect(await keep.isChecked()).toBe(false);
      await review.getByRole("textbox").fill("Sasha");
      await keep.click();
      expect(await keep.isChecked()).toBe(true);
      expect(await review.getByRole("textbox").inputValue()).toBe("");
      expect(await remove.isDisabled()).toBe(true);
      await review.getByRole("textbox").fill("Sasha");
      await review.locator("button:enabled").filter({ hasText: /^Delete$/u }).waitFor();
      await review.getByRole("button", { name: "Cancel", exact: true }).click();
      await review.waitFor({ state: "detached" });
      expect((await profile()).canonicalSessionId).toBe(sasha.canonicalSessionId);
      await partner.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Duplicate partner", exact: true }).click();
      const copy = page.getByRole("dialog", { name: "Duplicate partner", exact: true });
      await copy.locator("input[required]").waitFor();
      expect(await copy.locator("input[required]").inputValue()).toBe("Sasha-2");
      await copy.getByRole("button", { name: "Invite partner", exact: true }).click();
      await copy.waitFor({ state: "detached" });
      const settings = page.getByRole("dialog", { name: "Review the new partner’s settings", exact: true });
      await settings.getByRole("button", { name: "Review user context", exact: true }).click();
      await settings.getByText("Original partner’s user context", { exact: true }).waitFor();
      await settings.getByText("Destination partner’s user context", { exact: true }).waitFor();
      await settings.getByRole("button", { name: "Open", exact: true }).click();
      await settings.waitFor({ state: "detached" });
      const copies = (await owner.clients.partner.listPartners({})).partners.filter(row => row.displayName === "Sasha-2");
      expect(copies).toHaveLength(1);
      const duplicate = copies[0]!, original = await profile();
      expect(duplicate.partnerId).not.toBe(original.partnerId);
      for (const row of [original, duplicate]) {
        expect(row).toMatchObject({ gender: PartnerGender.FEMALE, allowSchedulerFollow: true });
      }
      expect(duplicate.identitySource).toBe(original.identitySource);
      expect(duplicate.capabilities).toEqual(original.capabilities);
      expect(duplicate.avatar).toEqual(original.avatar);
      expect(required(duplicate.canonicalSessionId, "copy session")).not.toBe(sasha.canonicalSessionId);
      expect(duplicate.homeTargetId).toBeTruthy();
      expect(duplicate.homeTargetId).not.toBe(original.homeTargetId);
      expect(duplicate.pinnedAt).toBeUndefined();
      expect(duplicate.hiddenAt).toBeUndefined();

      const workspace = page.getByRole("dialog", { name: "Sasha-2 workspace", exact: true });
      await workspace.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await workspace.waitFor({ state: "detached" });
      const home = node.application.store.getTarget(duplicate.homeTargetId).descriptor.workspaceRoot;
      const marker = join(home, "retained-file.txt");
      await writeFile(marker, "Local project");
      await sidebar.locator(`[data-sidebar-partner-id="${duplicate.partnerId}"] .partner-group-directory-row`).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
      const confirmation = page.getByRole("dialog", { name: "Delete Sasha-2?", exact: true });
      await confirmation.getByRole("checkbox", { name: "Keep the local folder as a regular project", exact: true }).click();
      await confirmation.getByRole("textbox").fill("Sasha-2");
      await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
      await confirmation.waitFor({ state: "detached" });
      await waitFor(() => owner.clients.partner.listPartners({}), result => !result.partners.some(row => row.partnerId === duplicate.partnerId)
        && !result.pendingDeletions.some(row => row.partnerId === duplicate.partnerId), "the copied Partner's deletion settled");
      const project = node.application.store.getTarget(duplicate.homeTargetId);
      expect(project.metadata).toEqual({ workspaceId: duplicate.homeTargetId });
      expect(project.descriptor).toMatchObject({ displayName: "Sasha-2", workspaceRoot: home, trusted: false, managed: false });
      expect(await readFile(marker, "utf8")).toBe("Local project");
      expect((await profile()).canonicalSessionId).toBe(sasha.canonicalSessionId);
    } finally { await guest.close({ removeRoot: true }); }
  });

  it("publishes as the current private Pi companion and reads back its original thread and reaction", { timeout: 120_000 }, async () => {
    const text = "Review the launch plan", reply = "The launch notes are ready";
    const results: { ok: boolean; data?: { message_id?: string } }[] = [];
    let group_id = "";
    fixture = await RealPiSystemFixture.start({ taskSharing: true, workspaceTrusted: true, enableInternalServer: true,
      providerResponder: async ({ request, requestNumber }) => {
        if (JSON.stringify(request.body).includes("You are a permission reviewer for one tool call"))
          return { kind: "text", text: JSON.stringify({ verdict: "allow", reason: "The owner asked this companion to publish." }) };
        if (lastMessageRole(request) === "tool") {
          const output = (request.body["messages"] as { content: string }[]).at(-1)!.content;
          try { results.push(JSON.parse(output)); }
          catch { results.push({ ok: false, ...independentTaskToolFailure(output) }); }
          if (!results.at(-1)?.ok) return { kind: "text", text: "Group operation declined." };
        } else if (!latestUserText(request).includes("Check our group")) return { kind: "text", text: "Ready." };
        const address = { group_id, as_teammate: true };
        const target = results[1]?.data?.message_id, detail = results[2]?.data?.message_id;
        const next = [
          { name: "get_group", args: { group_id } },
          { name: "send_group_message", args: { ...address, text } },
          { name: "reply_group_thread", args: { ...address, target_message_id: target, text: reply, also_share_to_main: true } },
          { name: "set_group_reaction", args: { ...address, message_id: detail, emoji: "⭐", present: true } },
          { name: "read_group_messages", args: { group_id, thread_root_id: target } }
        ][results.length];
        return next ? { kind: "tool", name: "mcp__joko_session_helper__call_tool", callId: `group-${requestNumber}`,
          arguments: next } : { kind: "text", text: "Confirmed on the original thread." };
      }
    });
    const node = fixture, owner = await node.pair("Companion owner"), api = owner.clients.partnerNetwork;
    const partner = await createPartner(node, owner, "Sasha", "mint-crane");
    const room = required((await api.createPartnerNetwork({ operationId: crypto.randomUUID(), name: "Launch",
      displayName: "Owner", partnerIds: [partner.partnerId] })).room, "group");
    group_id = room.id;
    const actor = required(room.members.find(member => member.partnerId === partner.partnerId), "companion member");
    await sendPartnerPrompt(node, owner, partner.canonicalSessionId,
      "Check our group Launch. Post as yourself, reply to your own thread, share the reply to the group, star it and read it back.");
    expect(results).toMatchObject([
      { ok: true, data: { group_id, members: expect.arrayContaining([expect.objectContaining({ actor_id: actor.id, is_owned: true, partner_id: partner.partnerId })]) } },
      { ok: true, data: { author_actor_id: actor.id, message_id: expect.any(String) } },
      { ok: true, data: { author_actor_id: actor.id, thread_root_id: results[1]?.data?.message_id, shared_to_main: true } },
      { ok: true, data: { actor_id: actor.id, message_id: results[2]?.data?.message_id, present: true } },
      { ok: true, data: { messages: [{ id: results[2]?.data?.message_id, text: reply, author_actor_id: actor.id,
        author_partner_id: partner.partnerId, author_kind: "partner", reactions: [{ emoji: "⭐", count: 1, actor_ids: [actor.id] }] }] } }
    ]);
    const root = required(results[1]?.data?.message_id, "original question");
    const main = (await api.getPartnerNetwork({ roomId: room.id })).snapshot!.messages;
    expect(main.filter(row => row.text === text)).toMatchObject([{ authorId: actor.id, id: root }]);
    expect(main.filter(row => row.kind === "thread-share")).toMatchObject([{ authorId: actor.id, threadShareId: results[2]?.data?.message_id }]);
    const thread = (await api.getPartnerNetwork({ roomId: room.id, threadRootId: root })).snapshot!.messages;
    expect(thread.filter(row => row.threadRootId === root)).toMatchObject([{ authorId: actor.id, text: reply,
      reactions: [{ emoji: "⭐", actorIds: [actor.id] }] }]);
  });

  it("resumes a joined Home group reply follow in fresh Pi service processes after offline replies", { timeout: 150_000 }, async () => {
    const host = fixture = await RealPiSystemFixture.start({ taskSharing: true });
    const api = (await host.pair("Room owner")).clients.partnerNetwork;
    const room = required((await api.createPartnerNetwork({ operationId: crypto.randomUUID(), name: "Remote review", displayName: "Host" })).room, "group");
    const { invitation } = await api.invitePartnerNetwork({ operationId: crypto.randomUUID(), roomId: room.id, expectedRevision: room.revision });
    const text = "What did the group decide?";
    let joinId = "";
    const results: unknown[] = [];
    const home = await RealPiSystemFixture.start({
      enableInternalServer: true, taskSharing: true, workspaceTrusted: true,
      providerResponder: async ({ request }) => {
        if (JSON.stringify(request.body).includes("You are a permission reviewer for one tool call"))
          return { kind: "text", text: JSON.stringify({ verdict: "allow", reason: "The owner asked this group once." }) };
        if (lastMessageRole(request) === "tool") {
          results.push(JSON.parse((request.body["messages"] as { content: string }[]).at(-1)!.content));
          return { kind: "text", text: "Asked the group." };
        }
        return { kind: "tool", name: "mcp__joko_session_helper__call_tool", callId: "ask-once",
          arguments: { name: "send_group_message", args: { group_id: room.id, join_id: joinId, text, follow_replies: true } } };
      }
    });
    try {
      const owner = await home.pair("Original Home");
      const joined = required((await owner.clients.partnerNetwork.joinPartnerNetwork({
        operationId: crypto.randomUUID(), invitation, displayName: "Guest"
      })).room, "membership");
      joinId = joined.joinId;
      const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", displayName: "Question from Home", permissionMode: PermissionMode.AUTO,
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
      })));
      await sendPartnerPrompt(home, owner, sessionId, `Ask in Remote review once and follow replies. ${text}`);
      expect(results).toMatchObject([{ ok: true, data: { author_actor_id: joined.selfId, follow_replies: { status: "following" } } }]);
      const questions = async () => (await api.getPartnerNetwork({ roomId: room.id })).snapshot!.messages.filter(m => m.text === text);
      const sent = await questions();
      expect(sent).toMatchObject([{ authorId: joined.selfId }]);
      const native = home.application.store.getSession(sessionId).descriptor.binding.nativeSessionId;
      expect(native).toBeTruthy();
      const ports = [new URL(home.baseUrl).port, String(home.application.config.internalPort), String(home.providerPort)];
      await home.close({ removeRoot: false });
      for (const [index, target] of [{ threadRootId: sent[0]!.id }, { quoteId: sent[0]!.id }].entries()) {
        const answer = "Offline decision " + crypto.randomUUID();
        await api.sendPartnerNetwork({ operationId: crypto.randomUUID(), roomId: room.id, text: answer, ...target });
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"),
          fileURLToPath(new URL("./group-follow-cold-process.ts", import.meta.url)), home.rootDirectory, ...ports,
          sessionId, native!, answer, String(index + 1)], { windowsHide: true, timeout: 50_000 });
        expect(stdout).toContain("Original Pi conversation consumed one new reply.");
        expect(await questions()).toHaveLength(1);
      }
    } finally {
      await home.close({ removeRoot: false });
      await rm(home.rootDirectory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  mountedIt("restores a hidden group from the mounted directory only after reviewing a concurrent rename", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const owner = (await fixture.pair("Group owner")).clients.partnerNetwork;
    const room = required((await owner.createPartnerNetwork({
      operationId: crypto.randomUUID(), name: "Original group", displayName: "Owner"
    })).room, "group");
    const manage = async (action: string, expectedRevision: bigint, profile?: { name: string; topic: string; description: string }) => required((await owner.managePartnerNetwork({
      operationId: crypto.randomUUID(), roomId: room.id, expectedRevision, action, profile
    })).room, "managed group");
    const hidden = await manage("remove-list", room.revision);
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US" });
    const requests: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/ManagePartnerNetwork")) {
        const row = fromBinary(ManagePartnerNetworkRequestSchema, request.postDataBuffer()!);
        requests.push([row.action, row.roomId, row.actorId, row.expectedRevision].join("/"));
      }
    });
    await pairPartnerBrowser(page, fixture, "Group recovery");
    const directory = page.locator(".partner-network-section");
    await directory.getByRole("button", { name: "Hidden groups", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Hidden groups", exact: true });
    const restore = (name: string) => dialog.getByRole("button", { name: "Restore to list · " + name, exact: true });
    await restore(room.name).waitFor();
    const renamed = await manage("update-profile", hidden.revision, { name: "Current group", topic: "Design", description: "New decisions" });
    await restore(room.name).click();
    await dialog.getByRole("alert").filter({ hasText: /group changed/i }).waitFor();
    await restore(renamed.name).waitFor();
    expect((await owner.listPartnerNetwork({})).rooms[0]?.removedFromList).toBe(true);
    await restore(renamed.name).click();
    await dialog.getByText("No hidden groups", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await directory.locator(".partner-group-directory-row").filter({ hasText: renamed.name }).waitFor();
    expect(requests).toEqual([hidden, renamed].map(row => ["restore-list", room.id, room.selfId, row.revision].join("/")));
    expect((await owner.listPartnerNetwork({})).rooms).toMatchObject([
      { id: room.id, name: renamed.name, topic: "Design", description: "New decisions",
        revision: renamed.revision + 1n, removedFromList: false, readSequence: hidden.readSequence }
    ]);
  });

  mountedIt("opens an exact group reply from another room and rejects a mismatched sequence", { timeout: 90_000 }, async () => {
    const node = fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const data = await publishGroupLink(await node.pair("Room owner"), node.application.serverId);
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await pairPartnerBrowser(page, node, "Link reader");
    await followGroupLink(page, data);
    expect(node.providerRequests).toHaveLength(0);
  });

  mountedIt("locates a personal mention from another Home and acknowledges only the exposed thread reply", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true, taskSharing: true });
    const peer = await RealPiSystemFixture.start({ taskSharing: true });
    try {
      const owner = (await fixture.pair("Mention reader")).clients.partnerNetwork;
      const guest = (await peer.pair("Mention writer")).clients.partnerNetwork;
      const room = required((await owner.createPartnerNetwork({ operationId: crypto.randomUUID(), name: "Team mentions",
        displayName: "Host" })).room, "group");
      const roomId = room.id;
      const { invitation } = await owner.invitePartnerNetwork({ roomId, operationId: crypto.randomUUID(), expectedRevision: room.revision });
      const joined = required((await guest.joinPartnerNetwork({ operationId: crypto.randomUUID(), invitation, displayName: "Visitor" })).room, "membership");
      const root = required((await owner.sendPartnerNetwork({ roomId, operationId: crypto.randomUUID(), text: "Friday proposal" })).message, "topic");
      const reply = required((await guest.sendPartnerNetwork({ roomId, joinId: joined.joinId, operationId: crypto.randomUUID(),
        text: "Review this decision", threadRootId: root.id, mentions: [room.selfId] })).message, "mention");
      browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
      const page = await browser.newPage({ locale: "en-US" });
      const reads: { roomId: string; operationId: string }[] = [];
      page.on("request", request => {
        if (request.method() !== "POST" || !request.url().endsWith("/ManagePartnerNetwork")) return;
        const row = fromBinary(ManagePartnerNetworkRequestSchema, request.postDataBuffer()!);
        if (row.action === "mark-mentions-read") reads.push(row);
      });
      await pairPartnerBrowser(page, fixture, "Original reader");
      await page.locator(".partner-network-section .partner-group-directory-row").filter({ hasText: room.name }).click();
      const composer = page.locator(".partner-network-main .partner-network-composer textarea");
      const hint = page.getByRole("button", { name: "Mentioned you · 1", exact: true });
      await hint.waitFor();
      await composer.fill("Preserved group draft");
      await page.getByRole("button", { name: "Dismiss mention alert", exact: true }).click();
      await hint.waitFor({ state: "detached" });
      expect(await composer.evaluate(node => document.activeElement === node)).toBe(true);
      expect(await composer.inputValue()).toBe("Preserved group draft");
      const original = page.locator(".partner-network-main article").filter({ hasText: "Friday proposal" });
      await original.getByRole("button", { name: "Sent", exact: true }).click();
      const readers = page.getByRole("dialog", { name: "Read by", exact: true });
      await readers.getByText("No one has read this yet", { exact: true }).waitFor();
      await guest.managePartnerNetwork({ roomId, joinId: joined.joinId, operationId: crypto.randomUUID(),
        action: "mark-read", throughSequence: root.sequence });
      await readers.getByText("Visitor", { exact: true }).waitFor();
      await readers.getByRole("button", { name: "Close", exact: true }).click();
      await original.getByRole("button", { name: "Read", exact: true }).waitFor();
      const entry = page.getByRole("button", { name: "Mentions of me", exact: true });
      await entry.click();
      const modal = page.getByRole("dialog", { name: "Mentions of me", exact: true });
      const locate = modal.getByRole("button", { name: "Unread · Visitor · Thread reply · Review this decision", exact: true });
      await locate.waitFor();
      const query = () => owner.getPartnerNetwork({ roomId, mentionQuery: { history: true } });
      expect((await query()).snapshot?.personalMentions?.unreadCount).toBe(1);
      expect(reads).toEqual([]);
      // A direct owner RPC can see the write before Playwright delivers the browser events.
      const [acknowledgment, after] = await Promise.all([
        page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/ManagePartnerNetwork")
          && fromBinary(ManagePartnerNetworkRequestSchema, response.request().postDataBuffer()!).action === "mark-mentions-read"),
        (async () => {
          await locate.click();
          const article = page.locator(".partner-network-thread article").filter({ hasText: "Review this decision" });
          await article.waitFor();
          expect(await article.getAttribute("data-rendered-share-message-id")).toBe(reply.id);
          return waitFor(query, value => value.snapshot?.personalMentions?.unreadCount === 0, "an exposed personal mention");
        })()
      ]);
      expect(acknowledgment.ok()).toBe(true);
      const write = fromBinary(ManagePartnerNetworkRequestSchema, acknowledgment.request().postDataBuffer()!);
      expect(write.operationId).toBeTruthy();
      expect(write.operationId).toBe(reads[0]?.operationId);
      expect(after.snapshot?.personalMentions?.items).toMatchObject([{ messageId: reply.id, threadRootId: root.id, unread: false }]);
      expect(reads).toMatchObject([{ roomId, seenMentions: [{ messageId: reply.id, revision: 1 }] }]);
      const article = page.locator(".partner-network-thread article").filter({ hasText: "Review this decision" });
      const measure = () => article.evaluate(node => {
        const timeline = node.closest(".partner-group-timeline")!;
        const box = node.getBoundingClientRect(), viewport = timeline.getBoundingClientRect();
        return { visible: box.top >= viewport.top && box.bottom <= viewport.bottom, offset: timeline.scrollTop,
          width: box.width, height: box.height, left: box.left, top: box.top };
      });
      const emphasis = page.locator(".partner-network-thread .partner-network-mention-target");
      await emphasis.waitFor({ state: "detached" });
      const initial = await measure();
      expect(initial.visible).toBe(true);
      await entry.click();
      await modal.getByText("No mentions", { exact: true }).waitFor();
      await modal.getByRole("button", { name: "Mention history", exact: true }).click();
      await modal.getByRole("button", { name: "Visitor · Thread reply · Review this decision", exact: true }).click();
      await emphasis.waitFor();
      expect(await emphasis.getAttribute("data-rendered-share-message-id")).toBe(reply.id);
      expect(await measure()).toEqual(initial);
      await emphasis.waitFor({ state: "detached" });
      expect(await measure()).toEqual(initial);
      expect(reads).toHaveLength(1);
    } finally { await peer.close({ removeRoot: true }); }
  });

  mountedIt("edits group history across devices and reopens the original deleted discussion as read-only", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const owner = (await fixture.pair("Message owner")).clients.partnerNetwork;
    const room = required((await owner.createPartnerNetwork({ operationId: crypto.randomUUID(),
      name: "Discussion review", displayName: "Owner" })).room, "group");
    const roomId = room.id;
    const source = required((await owner.sendPartnerNetwork({ operationId: crypto.randomUUID(), roomId, text: "First proposal" })).message, "source");
    const answer = required((await owner.sendPartnerNetwork({ operationId: crypto.randomUUID(), roomId,
      threadRootId: source.id, text: "Keep these notes" })).message, "reply");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US" });
    const writes: { action: string; roomId: string; operationId: string }[] = [];
    page.on("request", request => {
      if (request.method() !== "POST" || !request.url().endsWith("/ManagePartnerNetwork")) return;
      const row = fromBinary(ManagePartnerNetworkRequestSchema, request.postDataBuffer()!);
      if (row.action === "edit-message" || row.action === "delete-message") writes.push(row);
    });
    await pairPartnerBrowser(page, fixture, "Editing a proposal");
    await page.locator(".partner-network-section .partner-group-directory-row").filter({ hasText: room.name }).click();
    const card = page.locator("article.partner-group-message").filter({ hasText: "First proposal" });
    await card.getByRole("button", { name: "Edit message", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Edit message", exact: true });
    await editor.fill("Unsaved proposal");
    const live = required((await owner.getPartnerNetwork({ roomId })).snapshot?.room, "current room");
    await owner.managePartnerNetwork({ roomId, action: "edit-message", operationId: crypto.randomUUID(), expectedRevision: live.revision,
      messageTarget: { messageId: source.id, expectedRevision: 1, edit: { text: "Reviewed on another device" } } });
    const reload = page.getByRole("button", { name: "Load latest text", exact: true });
    await reload.waitFor();
    expect(await editor.inputValue()).toBe("Unsaved proposal");
    expect(writes).toEqual([]);
    await reload.click();
    expect(await editor.inputValue()).toBe("Reviewed on another device");
    await editor.fill("Agreed proposal");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const adjusted = page.locator("article.partner-group-message").filter({ hasText: "Agreed proposal" });
    await adjusted.getByText("Edited", { exact: true }).waitFor();
    const prompt = page.waitForEvent("dialog");
    const clicked = adjusted.getByRole("button", { name: "Delete message", exact: true }).click();
    const dialog = await prompt;
    const warning = dialog.message();
    await dialog.accept(); await clicked;
    expect(warning).toContain("read-only");
    const deleted = page.locator(".partner-group-divider").filter({ hasText: /^Message deleted\s*1 Thread$/u });
    await deleted.waitFor();
    await deleted.getByRole("button", { name: "1 Thread", exact: true }).click();
    const pane = page.locator(".partner-network-thread");
    await pane.getByText("Keep these notes", { exact: true }).waitFor();
    expect(await pane.getByRole("button", { name: "Send", exact: true }).isDisabled()).toBe(true);
    expect(await pane.getByRole("button", { name: "Edit message", exact: true }).count()).toBe(0);
    expect(writes).toMatchObject([
      { action: "edit-message", roomId, messageTarget: { messageId: source.id, expectedRevision: 2, edit: { text: "Agreed proposal" } } },
      { action: "delete-message", roomId, messageTarget: { messageId: source.id, expectedRevision: 3 } }
    ]);
    const result = required((await owner.getPartnerNetwork({ roomId, threadRootId: source.id })).snapshot, "read-only thread");
    expect(result.messages).toMatchObject([
      { id: source.id, sequence: source.sequence, deleted: true, revision: 4, text: "" },
      { id: answer.id, text: "Keep these notes", canEdit: false, canDelete: false }
    ]);
    expect(result.canContinue).toBe(false);
  });

  mountedIt("keeps the original group profile revision until the owner reviews concurrent changes and saves once", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const owner = (await fixture.pair("Profile owner")).clients.partnerNetwork;
    const room = required((await owner.createPartnerNetwork({ operationId: crypto.randomUUID(),
      name: "Original profile", displayName: "Owner" })).room, "group");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US" });
    const writes: { roomId: string; expectedRevision: bigint; operationId: string }[] = [];
    page.on("request", request => {
      if (request.method() !== "POST" || !request.url().endsWith("/ManagePartnerNetwork")) return;
      const row = fromBinary(ManagePartnerNetworkRequestSchema, request.postDataBuffer()!);
      if (row.action === "update-profile") writes.push(row);
    });
    await pairPartnerBrowser(page, fixture, "Editing the group");
    await page.locator(".partner-network-section .partner-group-directory-row").filter({ hasText: room.name }).click();
    await page.getByRole("button", { name: "Group settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Group settings", exact: true });
    const field = (name: string) => settings.getByRole("textbox", { name, exact: true });
    const save = settings.locator(".partner-group-form > button").and(settings.getByRole("button", { name: "Save", exact: true }));
    await field("Group topic").fill("Unsaved proposal");
    const concurrent = required((await owner.managePartnerNetwork({ operationId: crypto.randomUUID(), roomId: room.id,
      expectedRevision: room.revision, action: "update-profile",
      profile: { name: room.name, topic: "Friday", description: "Approved on Tuesday" } })).room, "concurrent update");
    const review = settings.getByRole("button", { name: "Reload group details", exact: true });
    await review.waitFor();
    expect(await save.isDisabled()).toBe(true);
    expect(await field("Group topic").inputValue()).toBe("Unsaved proposal");
    expect(writes).toEqual([]);
    await review.click();
    expect(await field("Group topic").inputValue()).toBe(concurrent.topic);
    expect(await field("Group background").inputValue()).toBe(concurrent.description);
    const profile = { name: "Weekly review", topic: "Next Friday", description: "Review\nOpen questions" };
    await field("Group name").fill(profile.name);
    await field("Group topic").fill(profile.topic);
    await field("Group background").fill(profile.description);
    await save.click();
    const saved = await waitFor(() => owner.getPartnerNetwork({ roomId: room.id }),
      value => value.snapshot?.room?.name === profile.name, "the owner profile saved on the original group");
    expect(saved.snapshot?.room).toMatchObject({ ...profile, revision: concurrent.revision + 1n, id: room.id });
    expect(writes).toMatchObject([{ roomId: room.id, expectedRevision: concurrent.revision, operationId: expect.any(String), profile }]);
    expect(writes[0]!.operationId).not.toBe("");
    const originalRoute = new URL(page.url()).hash;
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await page.locator(".connection-card .profile-card").filter({ hasText: "Editing the group" })
      .getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: "Group settings", exact: true }).click();
    expect(new URL(page.url()).hash).toBe(originalRoute);
    expect(await field("Group name").inputValue()).toBe(profile.name);
    expect(await field("Group topic").inputValue()).toBe(profile.topic);
    expect(await field("Group background").inputValue()).toBe(profile.description);
    expect(writes).toHaveLength(1);
  });

  mountedIt("renames a locked topic on its original group and confirms hiding it across the owner's devices", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const owner = (await fixture.pair("Group owner")).clients.partnerNetwork;
    const room = required((await owner.createPartnerNetwork({
      operationId: crypto.randomUUID(), name: "Team topics", displayName: "Owner"
    })).room, "group");
    const roomId = room.id;
    await owner.managePartnerNetwork({ operationId: crypto.randomUUID(), roomId, action: "chat-mode",
      value: "topic", expectedRevision: room.revision });
    const post = required((await owner.sendPartnerNetwork({ operationId: crypto.randomUUID(), roomId,
      topicPost: true, topicTitle: "Original topic", text: "Keep the original report." })).message, "topic");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US" });
    await pairPartnerBrowser(page, fixture, "Topic editor");
    const managed = (action: string) => page.waitForResponse(response => response.url().endsWith("/ManagePartnerNetwork")
      && fromBinary(ManagePartnerNetworkRequestSchema, response.request().postDataBuffer()!).action === action);
    const [read] = await Promise.all([managed("mark-read"),
      page.locator(".partner-network-section .partner-group-directory-row").filter({ hasText: room.name }).click()]);
    expect(read.ok()).toBe(true);
    const root = page.locator(`.partner-network-main article[data-rendered-share-message-id="${post.id}"]`);
    const button = (name: string) => root.getByRole("button", { name, exact: true });
    const [confirmation] = await Promise.all([managed("lock-topic"), button("Lock topic").click()]);
    expect(confirmation.ok(), confirmation.ok() ? "" : await confirmation.text()).toBe(true);
    const current = required((await owner.getPartnerNetwork({ roomId })).snapshot, "locked topic");
    const locked = required(current.room, "locked topic revision");
    expect(current.messages.find(row => row.id === post.id)?.locked).toBe(true);
    await button("Unlock topic").waitFor();
    await button("Rename topic").click();
    const title = root.getByRole("textbox", { name: "New topic title" });
    expect(await title.inputValue()).toBe(post.topicTitle);
    await title.fill("  Release   notes  ");
    const [saved] = await Promise.all([managed("rename-topic"), button("Save").click()]);
    expect(saved.ok()).toBe(true);
    expect(fromBinary(ManagePartnerNetworkRequestSchema, saved.request().postDataBuffer()!)).toMatchObject({
      action: "rename-topic", roomId, threadRootId: post.id, value: "Release notes", expectedRevision: locked.revision
    });
    await root.getByRole("heading", { name: "Release notes", exact: true }).waitFor();
    await button("Unlock topic").waitFor();
    const snapshot = required((await owner.getPartnerNetwork({ roomId })).snapshot, "renamed topic");
    expect(snapshot.messages.find(row => row.id === post.id)).toMatchObject({
      text: post.text, authorId: post.authorId, topicTitle: "Release notes", locked: true
    });
    await page.getByRole("button", { name: "Group settings", exact: true }).click();
    const hide = page.getByRole("dialog", { name: "Group settings", exact: true })
      .getByRole("button", { name: "Hide on all my devices", exact: true });
    let warning = "";
    page.once("dialog", async dialog => { warning = dialog.message(); await dialog.dismiss(); });
    await hide.click();
    expect(warning).toContain("all your paired devices");
    expect((await owner.listPartnerNetwork({})).rooms[0]).toMatchObject({ id: roomId, removedFromList: false });
    page.once("dialog", dialog => dialog.accept());
    await hide.click();
    await waitFor(() => owner.listPartnerNetwork({}), value => value.rooms.some(row => row.id === roomId
      && row.removedFromList && row.selfId === room.selfId && row.state === "active"), "hidden group on original connection");
    await page.locator(".partner-network-section").getByRole("button", { name: "Hidden groups", exact: true }).click();
    await page.getByRole("button", { name: "Restore to list · " + room.name, exact: true }).waitFor();
  });

  mountedIt("opens the same group in both windows when its creation confirmations arrive in reverse order", { timeout: 120_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const node = fixture, device = "Group Web", name = "Overlapping group creation";
    const manager = await node.pair("Group inspector");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const context = await browser.newContext({ locale: "en-US" }), first = await context.newPage(), second = await context.newPage();
    await pairPartnerBrowser(first, node, device);
    await first.locator(".partner-network-section").waitFor();
    await connectSavedPartnerBrowser(second, node, device);
    const submit = async (page: Page) => {
      await page.bringToFront();
      await page.locator(".partner-network-section").getByRole("button", { name: "Start a group", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Start a group", exact: true });
      await dialog.getByLabel("Group name", { exact: true }).fill(name);
      await dialog.getByLabel("Your display name", { exact: true }).fill("Group owner");
      await dialog.getByRole("button", { name: "Start a group", exact: true }).click();
    };
    const path = "**/joko.v1.PartnerNetworkService/CreatePartnerNetwork", ids: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    for (const page of [first, second]) await page.route(path, async route => {
      ids.push(fromBinary(CreatePartnerNetworkRequestSchema, route.request().postDataBuffer()!).operationId);
      const response = await route.fetch();
      if (page === first) await hold;
      await route.fulfill({ response });
    });
    const rooms = async () => (await manager.clients.partnerNetwork.listPartnerNetwork({})).rooms.map(room => room.id);
    try {
      await submit(first);
      await expect.poll(rooms).toHaveLength(1);
      const [created] = await rooms();
      await submit(second);
      await second.locator(".partner-group-header h1").filter({ hasText: name }).waitFor();
      release();
      await first.bringToFront();
      await first.locator(".partner-group-header h1").filter({ hasText: name }).waitFor();
      expect(ids).toEqual([expect.any(String), ids[0]]);
      const groupHash = `#/partners/groups/${encodeURIComponent(`network:host:${created}`)}`;
      expect([first, second].map(page => new URL(page.url()).hash)).toEqual([groupHash, groupHash]);
      expect(await rooms()).toEqual([created]);
    } finally { release(); }
  });

  mountedIt("changes thread defaults, confirms the topic transition and reads both rules from the original host", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true, taskSharing: true });
    const owner = (await fixture.pair("Group owner")).clients.partnerNetwork;
    const room = required((await owner.createPartnerNetwork({ operationId: crypto.randomUUID(),
      name: "Reply settings", displayName: "Owner" })).room, "group");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US" });
    await pairPartnerBrowser(page, fixture, "Original group settings");
    await page.locator(".partner-network-section .partner-group-directory-row").filter({ hasText: room.name }).click();
    await page.getByRole("button", { name: "Group settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Group settings", exact: true });
    const threads = settings.getByRole("checkbox", { name: "Have companions reply in threads" });
    const get = () => owner.getPartnerNetwork({ roomId: room.id });
    await settings.waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    const everyone = settings.getByRole("checkbox", { name: "Allow members to mention everyone" });
    expect(await everyone.isChecked()).toBe(false);
    await everyone.click();
    await waitFor(get, value => value.snapshot?.room?.allowMemberMentionAll === true &&
      !value.snapshot.room.allowMentionAllPartners, "the independent human mention permission");
    expect(await threads.isChecked()).toBe(false);
    await threads.click();
    await waitFor(get, value => value.snapshot?.room?.replyInThread === true, "the current group thread preference");
    const mode = settings.getByRole("combobox", { name: /^Conversation mode/ });
    let dismissed = "";
    page.once("dialog", async confirmation => { dismissed = confirmation.message(); await confirmation.dismiss(); });
    await mode.selectOption("topic");
    expect(dismissed).toContain("mentions and quotes only");
    expect((await get()).snapshot?.room).toMatchObject({ chatMode: "standard", replyMode: "all" });
    page.once("dialog", confirmation => confirmation.accept());
    await mode.selectOption("topic");
    await waitFor(get, value => value.snapshot?.room?.chatMode === "topic" && value.snapshot.room.replyMode === "mentioned", "the atomic topic switch");
    await threads.waitFor({ state: "hidden" });
    await settings.getByRole("combobox", { name: /^Reply mode/ }).selectOption("all");
    await waitFor(get, value => value.snapshot?.room?.replyMode === "all", "new topic automatic replies");
    await mode.selectOption("standard");
    await threads.waitFor();
    expect(await threads.isChecked()).toBe(true);
    const evidence = process.env["JOKO_GROUP_EVIDENCE_DIR"];
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await threads.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(evidence, "group-reply-settings-390.png") });
    }
    expect(await settings.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    expect((await get()).snapshot?.room?.chatMode).toBe("standard");
  });

  mountedIt("copies and revokes the exact one-day group invitation and refuses its stale issuance receipt", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true, taskSharing: true });
    const owner = (await fixture.pair("Invitation owner")).clients.partnerNetwork;
    const room = required((await owner.createPartnerNetwork({ operationId: crypto.randomUUID(),
      name: "Invitation controls", displayName: "Owner" })).room, "group");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US" });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: fixture.baseUrl });
    await pairPartnerBrowser(page, fixture, "Invitation settings");
    await page.locator(".partner-network-section .partner-group-directory-row").filter({ hasText: room.name }).click();
    await page.getByRole("button", { name: "Group settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Group settings", exact: true });
    await dialog.getByLabel("Allow repeated joins").uncheck();
    expect(await dialog.getByRole("combobox", { name: "Expires" }).inputValue()).toBe("86400000");
    const [issued] = await Promise.all([page.waitForResponse(response => response.url().endsWith("/InvitePartnerNetwork")),
      dialog.getByRole("button", { name: "Invite people", exact: true }).click()]);
    const request = fromBinary(InvitePartnerNetworkRequestSchema, issued.request().postDataBuffer()!);
    expect(request).toMatchObject({ roomId: room.id, reusable: false, lifetimeMs: 86_400_000n });
    const reply = fromBinary(InvitePartnerNetworkResponseSchema, await issued.body());
    const link = required(reply.link, "one-day invitation");
    expect(link).toMatchObject({ roomId: room.id, reusable: false, state: "active" });
    expect(link.expiresAtMs).toBeGreaterThan(BigInt(Date.now()));
    const copy = dialog.getByRole("button", { name: "Copy", exact: true });
    await copy.click();
    await dialog.getByText("Invitation copied", { exact: true }).waitFor();
    expect(await page.evaluate(() => navigator.clipboard.readText()) === reply.invitation).toBe(true);
    page.once("dialog", confirmation => confirmation.accept());
    const [revoked] = await Promise.all([page.waitForResponse(response => response.url().endsWith("/ManagePartnerNetwork")
      && fromBinary(ManagePartnerNetworkRequestSchema, response.request().postDataBuffer()!).action === "revoke-link"),
      dialog.getByRole("button", { name: "Revoke this link", exact: true }).click()]);
    expect(fromBinary(ManagePartnerNetworkRequestSchema, revoked.request().postDataBuffer()!)).toMatchObject({ roomId: room.id, value: link.id });
    await dialog.getByText("Invitation revoked", { exact: true }).waitFor();
    expect(await copy.isDisabled()).toBe(true);
    await expect(owner.invitePartnerNetwork(request)).rejects.toMatchObject({ code: Code.PermissionDenied });
  });

  mountedIt("keeps a recovered invitation read-only until the guest explicitly retries the lost join", { timeout: 120_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true, taskSharing: true });
    const host = await RealPiSystemFixture.start({ taskSharing: true });
    try {
      const owner = (await host.pair("Group owner")).clients.partnerNetwork;
      const room = required((await owner.createPartnerNetwork({ operationId: crypto.randomUUID(),
        name: "Original invitation", displayName: "Host" })).room, "group");
      const { invitation } = await owner.invitePartnerNetwork({ roomId: room.id, expectedRevision: room.revision, operationId: crypto.randomUUID() });
      browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
      const page = await browser.newPage({ locale: "en-US" });
      await pairPartnerBrowser(page, fixture, "Returning guest");
      const dialog = page.getByRole("dialog", { name: "Enter invitation link…" });
      const read = async () => {
        await page.locator(".partner-network-section").getByRole("button", { name: "Enter invitation link…" }).click();
        await dialog.getByLabel("Invitation link", { exact: true }).fill(invitation);
        await dialog.getByLabel("Your display name").fill("Visitor");
        await dialog.getByRole("button", { name: "Read invitation" }).click();
      };
      const ids: string[] = [];
      let originalJoin: string | undefined;
      await page.route("**/joko.v1.PartnerNetworkService/JoinPartnerNetwork", async route => {
        ids.push(fromBinary(JoinPartnerNetworkRequestSchema, route.request().postDataBuffer()!).operationId);
        if (ids.length > 1) return route.continue();
        const reply = await route.fetch();
        originalJoin = fromBinary(JoinPartnerNetworkResponseSchema, await reply.body()).room?.joinId;
        await route.abort("failed");
      });
      await read();
      await dialog.getByRole("button", { name: "Accept and join" }).click();
      await dialog.getByRole("button", { name: "Retry joining" }).waitFor();
      expect(originalJoin).toBeTruthy();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await read();
      const retry = dialog.getByRole("button", { name: "Retry joining" });
      await retry.waitFor();
      expect(ids).toHaveLength(1);
      await retry.click();
      await page.locator(".partner-group-header h1").filter({ hasText: room.name }).waitFor();
      expect(ids).toEqual([expect.any(String), ids[0]]);
      expect(new URL(page.url()).hash).toBe(`#/partners/groups/${encodeURIComponent(`network:${originalJoin}:${room.id}`)}`);
      const current = required((await owner.getPartnerNetwork({ roomId: room.id })).snapshot?.room, "original room");
      expect(current.members.filter(row => row.kind === "human" && row.state === "joined").map(row => row.name).sort()).toEqual(["Host", "Visitor"]);
    } finally { await host.close({ removeRoot: true }); }
  });

  mountedIt("joins the previewed replacement group on the other node and opens it over a slow connection", { timeout: 120_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true, taskSharing: true });
    const host = await RealPiSystemFixture.start({ taskSharing: true });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    try {
      const owner = (await host.pair("Group host")).clients.partnerNetwork;
      const invite = async (name: string) => {
        const room = required((await owner.createPartnerNetwork({ operationId: crypto.randomUUID(), name, displayName: "Host" })).room, "group");
        const { invitation } = await owner.invitePartnerNetwork({ roomId: room.id, expectedRevision: room.revision, operationId: crypto.randomUUID() });
        return { room, invitation };
      };
      const first = await invite("First host group"), second = await invite("Replacement host group");
      browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
      const page = await browser.newPage({ locale: "en-US" });
      await pairPartnerBrowser(page, fixture, "Group guest");
      await page.locator(".partner-network-section").getByRole("button", { name: "Enter invitation link…" }).click();
      const dialog = page.getByRole("dialog", { name: "Enter invitation link…" });
      const link = dialog.getByLabel("Invitation link", { exact: true });
      const previewPath = "/joko.v1.PartnerNetworkService/PreviewPartnerNetwork";
      const previewReply = () => page.waitForResponse(response => response.url().endsWith(previewPath));
      let received = false;
      await page.route(`**${previewPath}`, async route => {
        const response = await route.fetch();
        received = true;
        await hold;
        await route.fulfill({ response });
      }, { times: 1 });
      await link.fill(first.invitation);
      await dialog.getByLabel("Your display name").fill("Visiting member");
      await dialog.getByRole("button", { name: "Read invitation" }).click();
      await expect.poll(() => received, { timeout: 15_000 }).toBe(true);
      await link.fill(second.invitation);
      const late = previewReply();
      release();
      expect(fromBinary(PreviewPartnerNetworkResponseSchema, await (await late).body()).room?.id).toBe(first.room.id);
      const [replacement] = await Promise.all([previewReply(), dialog.getByRole("button", { name: "Read invitation" }).click()]);
      expect(fromBinary(PreviewPartnerNetworkResponseSchema, await replacement.body()).room?.id).toBe(second.room.id);
      await dialog.getByText(second.room.name, { exact: false }).waitFor();
      const members = async (roomId: string) => (await owner.getPartnerNetwork({ roomId })).snapshot!.room!.members
        .filter(actor => actor.kind === "human" && actor.state === "joined").map(actor => actor.name);
      expect(await members(first.room.id)).toEqual(["Host"]);
      expect(await members(second.room.id)).toEqual(["Host"]);
      let reads = 0, readsBeforeFirstReply = 0;
      await page.route("**/joko.v1.PartnerNetworkService/GetPartnerNetwork", async route => {
        if (++reads !== 1) { await route.continue(); return; }
        const response = await route.fetch();
        // Keep the actual first snapshot in flight across two normal polling ticks.
        await new Promise(resolve => setTimeout(resolve, 4_500));
        readsBeforeFirstReply = reads;
        await route.fulfill({ response });
      });
      const [accepted] = await Promise.all([page.waitForResponse(response => response.url().endsWith("/JoinPartnerNetwork")),
        dialog.getByRole("button", { name: "Accept and join" }).click()]);
      const joined = required(fromBinary(JoinPartnerNetworkResponseSchema, await accepted.body()).room, "joined group");
      expect(joined.id).toBe(second.room.id);
      await page.locator(".partner-group-header h1").filter({ hasText: second.room.name }).waitFor();
      await expect.poll(() => readsBeforeFirstReply, { timeout: 15_000 }).toBe(1);
      expect(new URL(page.url()).hash).toBe(`#/partners/groups/${encodeURIComponent(`network:${joined.joinId}:${joined.id}`)}`);
      expect(await members(first.room.id)).toEqual(["Host"]);
      expect((await members(second.room.id)).sort()).toEqual(["Host", "Visiting member"]);
      const another = await waitFor(async () => {
        const current = required((await owner.getPartnerNetwork({ roomId: joined.id })).snapshot?.room, "original room");
        // The guest can acknowledge the join event while the host reads the room revision.
        try { return await owner.invitePartnerNetwork({ roomId: joined.id, expectedRevision: current.revision, operationId: crypto.randomUUID() }); }
        catch (error) { if (ConnectError.from(error).code !== Code.Aborted) throw error; }
      }, Boolean, "a fresh invitation for the original room");
      await page.goto(`${fixture.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
      let repeatJoins = 0;
      page.on("request", request => { if (request.url().endsWith("/JoinPartnerNetwork")) repeatJoins++; });
      await page.locator(".partner-network-section").getByRole("button", { name: "Enter invitation link…" }).click();
      await link.fill(required(another, "another invitation").invitation);
      const [reopened] = await Promise.all([previewReply(), dialog.getByRole("button", { name: "Read invitation" }).click()]);
      expect(fromBinary(PreviewPartnerNetworkResponseSchema, await reopened.body()).room).toMatchObject({
        id: joined.id, joinId: joined.joinId, selfId: joined.selfId, members: [expect.objectContaining({ name: "Host" })]
      });
      await page.locator(".partner-group-header h1").filter({ hasText: second.room.name }).waitFor();
      expect(new URL(page.url()).hash).toBe(`#/partners/groups/${encodeURIComponent(`network:${joined.joinId}:${joined.id}`)}`);
      expect(repeatJoins).toBe(0);
      expect((await members(second.room.id)).sort()).toEqual(["Host", "Visiting member"]);
    } finally {
      release();
      await host.close({ removeRoot: true });
    }
  });

  mountedIt("splits a partner from search and the sidebar without replacing the open task or its draft", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const owner = await fixture.pair("Split owner");
    const first = await createPartner(fixture, owner, "Iris", "mint-crane");
    const second = await createPartner(fixture, owner, "Linden", "nightfall");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await pairPartnerBrowser(page, fixture, "Split browser");
    const row = (partner: typeof first) => page.locator(`.sidebar-partners [data-sidebar-partner-id="${partner.partnerId}"] .partner-group-directory-row`);
    const pane = (partner: typeof first) => page.locator(`[data-session-split-pane="${partner.canonicalSessionId}"]`);
    const timeline = (partner: typeof first) => pane(partner).locator(`.timeline[data-timeline-session-id="${partner.canonicalSessionId}"]`);
    await row(first).click();
    await timeline(first).waitFor();
    const editor = pane(first).locator(".composer-rich-editor__content");
    await editor.fill("Keep Iris draft private");
    const search = page.locator("#conversation-search-input");
    await search.fill("Linden");
    const result = page.getByRole("option", { name: /Linden/ });
    await result.dragTo(pane(first));
    await timeline(second).waitFor({ timeout: 15_000 });
    await timeline(first).waitFor();
    expect(await editor.innerText()).toContain("Keep Iris draft private");
    expect(await pane(second).locator(".composer-rich-editor__content").innerText()).not.toContain("Keep Iris draft private");
    await pane(second).locator(".session-split-pane__header .icon-button").click();
    await pane(second).waitFor({ state: "detached" });
    await search.fill("");
    await row(second).dragTo(pane(first));
    await timeline(second).waitFor({ timeout: 15_000 });
    await timeline(first).waitFor();
    expect(await page.locator("[data-session-split-pane]").count()).toBe(2);
    expect(await editor.innerText()).toContain("Keep Iris draft private");
    expect(fixture.providerRequests).toHaveLength(0);
  });

  mountedIt("keeps local and network groups in their own split panes across reload and sends only to the selected room", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const owner = await fixture.pair("Group split owner");
    const first = await createPartner(fixture, owner, "Iris", "mint-crane");
    const second = await createPartner(fixture, owner, "Linden", "nightfall");
    const { partnerGroup, partnerNetwork } = owner.clients;
    const { revision } = await partnerGroup.listPartnerGroups({});
    const group = required((await partnerGroup.createPartnerGroup({ name: "Local workshop", requestId: crypto.randomUUID(),
      expectedDirectoryRevision: revision, memberIds: [first.partnerId, second.partnerId] })).group, "local group");
    const room = required((await partnerNetwork.createPartnerNetwork({ operationId: crypto.randomUUID(),
      name: "Project desk", displayName: "Original owner" })).room, "network room");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1680, height: 980 } });
    await pairPartnerBrowser(page, fixture, "Group split browser");
    await page.locator(`.sidebar-partners [data-sidebar-partner-id="${first.partnerId}"] .partner-group-directory-row`).click();
    const task = page.locator(`[data-session-split-pane="${first.canonicalSessionId}"]`);
    await task.locator(".timeline").waitFor();
    const original = page.url();
    const split = (name: string) => page.locator("[data-session-split-pane]").filter({ has: page.getByRole("heading", { name, exact: true }) });
    await page.locator(".sidebar-partners .partner-group-directory-row").filter({ hasText: group.name }).dragTo(task);
    await split(group.name).waitFor({ timeout: 15_000 });
    await page.locator("#conversation-search-input").fill(room.name);
    await page.getByRole("option", { name: /Project desk/ }).dragTo(split(group.name));
    await split(room.name).waitFor({ timeout: 15_000 });
    expect(page.url()).toBe(original);
    await page.reload({ waitUntil: "domcontentloaded" });
    const tabs = page.locator(".session-split-compact__tabs");
    await tabs.getByRole("tab", { name: group.name, exact: true }).click();
    await split(group.name).waitFor();
    await tabs.getByRole("tab", { name: room.name, exact: true }).click();
    await split(room.name).waitFor();
    expect(page.url()).toBe(original);
    await page.setViewportSize({ width: 2240, height: 980 });
    await tabs.waitFor({ state: "detached" });
    await task.locator(".timeline").waitFor();
    await split(group.name).waitFor();
    await split(room.name).locator(".partner-network-main textarea:enabled").fill("Arrived at the project desk");
    const [reply] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/SendPartnerNetwork") && response.request().method() === "POST"),
      split(room.name).getByRole("button", { name: "Send", exact: true }).click()
    ]);
    const posted = fromBinary(SendPartnerNetworkRequestSchema, reply.request().postDataBuffer()!);
    expect(posted).toMatchObject({ roomId: room.id, text: "Arrived at the project desk" });
    const receipt = required(fromBinary(SendPartnerNetworkResponseSchema, await reply.body()).message, "group receipt");
    await split(room.name).getByText(posted.text, { exact: true }).waitFor();
    await split(room.name).getByRole("button", { name: "Sent", exact: true }).waitFor();
    const messages = (await partnerNetwork.getPartnerNetwork({ roomId: room.id })).snapshot!.messages;
    expect(messages.filter(item => item.text === posted.text)).toMatchObject([{ id: receipt.id }]);
    expect((await partnerGroup.getPartnerGroup({ groupId: group.id })).detail!.messages).toHaveLength(0);
    expect(page.url()).toBe(original);
    await split(room.name).locator(".session-split-pane__header .icon-button").click();
    await split(room.name).waitFor({ state: "detached" });
    await split(group.name).locator(".session-split-pane__header .icon-button").click();
    await task.locator(".timeline").waitFor();
    expect(await page.locator("[data-session-split-pane]").count()).toBe(1);
    expect(fixture.providerRequests).toHaveLength(0);
  });

  mountedIt("opens an archived partner from the sidebar and restores the original conversation after cancelling deletion", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true });
    const owner = await fixture.pair("Archive owner");
    const partner = await createPartner(fixture, owner, "Iris", "mint-crane");
    const profile = async () => required((await owner.clients.partner.getPartner({ partnerId: partner.partnerId })).partner, "archived Partner");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await pairPartnerBrowser(page, fixture, "Archive browser");
    const card = page.locator(partnerCard(partner.partnerId));
    const sidebar = page.locator(".sidebar-partners");
    const active = sidebar.locator(`[data-sidebar-partner-id="${partner.partnerId}"] .partner-group-directory-row`);
    await active.waitFor();
    await card.getByRole("button", { name: "Archive partner", exact: true }).click();
    const archived = sidebar.getByRole("region", { name: "Archived partners", exact: true });
    await archived.waitFor();
    await active.waitFor({ state: "detached" });
    const stopped = await profile();
    expect(stopped.canonicalSessionId).toBe(partner.canonicalSessionId);
    await archived.getByRole("button", { name: "Iris", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings for Iris", exact: true });
    await settings.getByRole("tab", { name: "Profile settings", exact: true }).waitFor();
    expect(await settings.locator("input[required]").inputValue()).toBe("Iris");
    await settings.press("Escape");
    await settings.waitFor({ state: "detached" });
    await archived.getByRole("button", { name: "Delete Iris?", exact: true }).click();
    const deletion = page.getByRole("dialog", { name: "Delete Iris?", exact: true });
    expect(await deletion.getByRole("button", { name: "Delete", exact: true }).isEnabled()).toBe(false);
    await deletion.getByRole("button", { name: "Cancel", exact: true }).click();
    await deletion.waitFor({ state: "detached" });
    expect((await profile()).revision).toEqual(stopped.revision);
    await card.getByRole("button", { name: "Restore partner", exact: true }).click();
    await active.waitFor();
    await archived.waitFor({ state: "detached" });
    expect((await profile()).canonicalSessionId).toBe(partner.canonicalSessionId);
    await active.click();
    await page.locator(`.timeline[data-timeline-session-id="${partner.canonicalSessionId}"]`).waitFor();
    expect(fixture.providerRequests).toHaveLength(0);
  });

  mountedIt("opens read-only Partner activity before and after reconnect without creating a routine or sending a prompt", { timeout: 120_000 }, async () => {
    fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true
    });
    const manager = await fixture.pair("Glance owner");
    const partner = await createPartner(fixture, manager, "Elin", "mint-crane");
    const catalog = () => manager.clients.partnerRoutine.listPartnerRoutines({ partnerId: partner.partnerId });
    const device = "Glance Browser";
    const challenge = required((await fixture.anonymous.connection.beginPairing({ deviceDisplayName: device })).challenge, "the pairing challenge");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
    const mutations: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (/\/(?:SavePartnerRoutine|UpdatePartnerAutonomySettings|UpdatePartnerTodo|SendInput)$/u.test(path)) mutations.push(path);
    });
    await page.goto(`${fixture.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
    await page.getByLabel("Device name").fill(device);
    await page.locator("form.pair-form button[type=submit]").click();
    await page.locator(partnerCard(partner.partnerId)).getByRole("button", { name: "Open task", exact: true }).click();

    const pane = page.locator(`.session-pane[data-input-session-id="${partner.canonicalSessionId}"]`);
    const header = pane.locator('.partner-conversation-header[aria-busy="false"]');
    const glance = header.locator("details.partner-glance > summary");
    const openGlance = async () => {
      await glance.waitFor({ state: "visible" });
      const [response] = await Promise.all([
        page.waitForResponse(value => value.url().endsWith("/joko.v1.PartnerService/GetPartnerGlance")),
        (async () => {
          await glance.click();
          await header.locator("details.partner-glance[open]").waitFor({ state: "visible", timeout: 10_000 });
        })()
      ]);
      expect(response.ok()).toBe(true);
      await page.locator(".partner-glance__content").getByRole("heading", { name: "Computer", exact: true }).waitFor();
      expect(await page.getByRole("switch", { name: "Daily todo check" }).count()).toBe(0);
      expect(await page.getByRole("button", { name: /Help me check|Start following up/u }).count()).toBe(0);
    };
    await openGlance();
    const nodeOrigin = new URL(fixture.baseUrl).origin;
    const [snapshot, reloadedPage] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === nodeOrigin && url.pathname === "/joko.v1.EventService/GetSnapshot";
      }),
      page.reload({ waitUntil: "domcontentloaded" })
    ]);
    expect(reloadedPage?.ok()).toBe(true);
    expect(snapshot.ok()).toBe(true);
    const draft = pane.locator(".composer-rich-editor__content");
    await draft.fill("Keep this separate composer draft.");
    await openGlance();
    await pane.locator(".partner-glance__content").getByText("Home computer · Online", { exact: false }).waitFor();
    await captureGlance(page, "reconnected-1280");
    expect(await draft.innerText()).toBe("Keep this separate composer draft.");
    expect((await catalog()).routines.filter(row => row.builtin)).toEqual([]);
    expect(mutations).toEqual([]);
    expect(fixture.application.store.listQueueItems({ sessionId: partner.canonicalSessionId })).toEqual([]);
    expect(fixture.providerRequests).toHaveLength(0);
  });

  mountedIt("moves a Partner home task from a silent native turn back into the inbox on the next explicit notification", { timeout: 120_000 }, async () => {
    const notices: unknown[] = [];
    fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true,
      providerResponder: async ({ request, requestNumber }) => {
        if (JSON.stringify(request.body).includes("You are a permission reviewer for one tool call"))
          return { kind: "text", text: JSON.stringify({ verdict: "allow", reason: "The owner chose this turn's result policy." }) };
        if (lastMessageRole(request) === "tool") {
          const message = (request.body["messages"] as readonly { content: string }[]).at(-1)!;
          notices.push(JSON.parse(message.content));
          return { kind: "text", text: "The inspection is complete." };
        }
        return { kind: "tool", name: "mcp__joko_session_helper__call_tool", callId: `glance-${requestNumber}`,
          arguments: { name: latestUserText(request).includes("Quiet check") ? "silence_current_turn" : "notify_current_turn", args: {} } };
      }
    });
    const node = fixture, owner = await node.pair("Partner activity owner");
    const partner = await createPartner(node, owner, "Sasha", "mint-crane");
    const targetId = node.application.store.getSession(partner.canonicalSessionId).descriptor.targetId;
    const title = "Harbor inspection";
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId, displayName: title, permissionMode: PermissionMode.AUTO,
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    })));
    const quiet = await sendPartnerPrompt(node, owner, sessionId, "Quiet check");
    expect(notices).toMatchObject([{ ok: true }]);
    expect(node.application.store.findSetting("session", sessionId, "task.activity")?.value).toMatchObject({ runId: quiet, inboxPolicy: "silent" });
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US" });
    await pairPartnerBrowser(page, node, "Partner activity browser");
    await page.locator(partnerCard(partner.partnerId)).getByRole("button", { name: "Open task", exact: true }).click();
    const pane = page.locator(`.session-pane[data-input-session-id="${partner.canonicalSessionId}"]`);
    const toggle = pane.locator('.partner-conversation-header[aria-busy="false"] details.partner-glance > summary');
    const openGlance = async (keyboard: boolean) => {
      await toggle.waitFor({ state: "visible" });
      const [response] = await Promise.all([
        page.waitForResponse(item => {
          const url = new URL(item.url());
          return url.origin === new URL(node.baseUrl).origin && url.pathname === "/joko.v1.PartnerService/GetPartnerGlance";
        }),
        keyboard ? toggle.press("Enter") : toggle.click()
      ]);
      expect(response.ok()).toBe(true);
      await pane.locator("details.partner-glance[open]").waitFor({ state: "visible" });
      const { rows } = fromBinary(GetPartnerGlanceResponseSchema, await response.body());
      const generation = BigInt(node.application.store.getSession(sessionId).descriptor.binding.generation);
      expect(rows.filter(row => row.sessionId === sessionId)).toMatchObject([{ title, targetId, generation, online: true }]);
    };
    await openGlance(true);
    const sections = pane.locator(".partner-glance__content section");
    const quietSection = sections.filter({ has: page.getByRole("heading", { name: "Silent tasks", exact: true }) });
    await quietSection.getByRole("button", { name: title, exact: true }).waitFor();
    await captureGlance(page, "silent-1280");
    await toggle.click();
    await pane.locator("details.partner-glance[open]").waitFor({ state: "detached" });
    const active = await sendPartnerPrompt(node, owner, sessionId, "Notify me about this inspection");
    expect(notices).toMatchObject([{ ok: true }, { ok: true }]);
    expect(node.application.store.findSetting("session", sessionId, "task.activity")?.value).toMatchObject({ runId: active, inboxPolicy: "notify" });
    await openGlance(false);
    const inbox = sections.filter({ has: page.getByRole("heading", { name: "Inbox", exact: true }) });
    await inbox.getByRole("button").filter({ hasText: title }).waitFor();
    expect(await quietSection.count()).toBe(0);
    await captureGlance(page, "notify-1280");
    expect(node.application.store.listQueueItems({ sessionId: partner.canonicalSessionId })).toHaveLength(0);
  });

  mountedIt("opens and pins only the original hidden Partner channel after two real Pi topic replies", { timeout: 120_000 }, async () => {
    const telegram = telegramFixture = await TelegramSystemFixture.start();
    const chatId = -100123;
    fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true,
      telegramApiBaseUrl: telegram.baseUrl, messagingPollTimeoutSeconds: 1, messagingRetryDelayMs: 250,
      providerResponder: async ({ request }) => {
        if (JSON.stringify(request.body).includes("Review a completed Partner exchange")) {
          return { kind: "text", text: JSON.stringify({ memories: [], skills: [] }) };
        }
        const harbor = latestUserText(request).includes("Harbor departure");
        if (JSON.stringify(request.body).includes("Create a concise task title")) {
          return { kind: "text", text: harbor ? "Harbor departure" : "Mountain arrival" };
        }
        return { kind: "text", text: harbor ? "Harbor reply for the original topic." : "Reply for the other topic." };
      }
    });
    const node = fixture, manager = await node.pair("Partner channel owner"), messaging = manager.clients.messaging;
    const partner = await createPartner(node, manager, "Tess", "mint-crane");
    const profile = required((await manager.clients.partner.getPartner({ partnerId: partner.partnerId })).partner, "the Partner profile");
    const created = required((await messaging.createMessagingConnection({
      channel: MessagingChannel.TELEGRAM, ownerProviderUserId: String(TELEGRAM_SYSTEM_OWNER_ID),
      telegramConfiguration: create(TelegramMessagingConfigurationSchema, {
        emojiReactions: TelegramEmojiReactions.OFF,
        replyQuoteDm: TelegramReplyQuoteMode.FIRST, replyQuoteGroup: TelegramReplyQuoteMode.FIRST,
        groupActivationRules: [{ chatId: String(chatId), activation: TelegramGroupActivation.MENTION }]
      })
    })).connection, "the Telegram connection");
    const bound = required((await messaging.setPartnerMessagingBinding({
      operationId: "bind-tess-channel", connectionId: created.connectionId, expectedConnectionRevision: created.revision,
      expectedConnectionGeneration: created.generation, expectedBindingRevision: 0n,
      destination: { case: "partnerId", value: partner.partnerId }, expectedPartnerRevision: profile.revision
    })).connection, "the original bound connection");
    const ticket = required((await messaging.beginMessagingCredentialUpload({ connectionId: bound.connectionId,
      expectedRevision: bound.revision, expectedGeneration: bound.generation })).ticket, "the Telegram upload ticket");
    const upload = await fetch(new URL(ticket.relativeEndpoint, node.baseUrl), {
      method: "PUT", headers: { authorization: `Bearer ${manager.authKey}`, "content-type": "application/octet-stream" },
      body: Buffer.from(TELEGRAM_SYSTEM_TOKEN)
    });
    expect(upload.status).toBe(204);
    await messaging.commitMessagingCredential({ credentialUploadTicketId: ticket.ticketId, enable: true });
    await waitFor(() => messaging.getMessagingSettings({}), state => state.connections.some(row =>
      row.connectionId === bound.connectionId && row.runtimeStatus === MessagingConnectionRuntimeStatus.CONNECTED),
    "the Partner's Telegram connection", 15_000);
    const glance = () => manager.clients.partner.getPartnerGlance({ partnerId: partner.partnerId });
    const deliver = async (threadId: number, prompt: string, reply: string) => {
      telegram.enqueueGroupMessage({ chatId, threadId, messageId: 100 + threadId, updateId: 200 + threadId,
        text: "@joko_system_bot " + prompt });
      await waitFor(async () => telegram.outboundMessages, messages => messages.some(message =>
        message.chatId === chatId && message.threadId === threadId && message.text.includes(reply)), "the native topic reply", 30_000);
    };
    await deliver(7, "Harbor departure", "Harbor reply");
    const first = required((await glance()).rows.find(row => row.channel), "the first hidden topic");
    await deliver(8, "Mountain arrival", "Reply for the other topic");
    const both = (await glance()).rows.filter(row => row.channel);
    expect(both).toHaveLength(2);
    const other = required(both.find(row => row.sessionId !== first.sessionId), "the sibling topic");
    expect(first.channel!.connectionKey).toBe(other.channel!.connectionKey);
    expect(first.channel!.bindingKey).not.toBe(other.channel!.bindingKey);
    expect(first.title).toBe("Telegram · Harbor departure");
    expect(other.title).toBe("Telegram · Mountain arrival");
    // Delivery can precede the asynchronous learning review. Account for all
    // three requests per topic before taking the no-more-requests baseline.
    const reviews = () => node.providerRequests.filter(request => JSON.stringify(request.body).includes("Review a completed Partner exchange"));
    await waitFor(async () => reviews(), rows => rows.length >= 2, "both original Partner completion reviews", 15_000);
    const inputs = node.providerRequests.length;
    expect(inputs).toBe(6);
    for (const prompt of ["Harbor departure", "Mountain arrival"]) {
      const topic = node.providerRequests.filter(request => latestUserText(request).includes(prompt));
      expect(topic).toHaveLength(3);
      expect(topic.filter(request => JSON.stringify(request.body).includes("Create a concise task title"))).toHaveLength(1);
      expect(reviews().filter(request => latestUserText(request).includes(prompt))).toHaveLength(1);
    }
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US", hasTouch: true });
    await pairPartnerBrowser(page, node, "Partner channel browser");
    await page.locator(partnerCard(partner.partnerId)).getByRole("button", { name: "Open task", exact: true }).click();
    const pane = page.locator(`.session-pane[data-input-session-id="${partner.canonicalSessionId}"]`);
    await pane.locator('.partner-conversation-header[aria-busy="false"] details.partner-glance > summary').click();
    const content = pane.locator(".partner-glance__content");
    await content.getByRole("button", { name: "All channel tasks", exact: true }).click();
    const assertInsidePane = async () => {
      const bounds = required(await pane.boundingBox(), "the active task pane");
      const box = required(await content.boundingBox(), "the channel panel");
      expect(box.x).toBeGreaterThanOrEqual(bounds.x);
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      expect(await content.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    };
    await assertInsidePane();
    const connection = content.getByRole("heading", { name: first.channel!.displayName, exact: true });
    await connection.waitFor();
    expect(await connection.count()).toBe(1);
    // Check the activity order and both original conversations before changing the older one.
    const topics = connection.locator("..").locator("ul > li > button");
    expect(await topics.allTextContents()).toEqual([other.title, first.title]);
    const detail = content.locator(".partner-channel-detail");
    await topics.nth(0).click();
    await detail.getByText("Reply for the other topic.", { exact: false }).waitFor();
    expect(await detail.innerText()).toContain("Mountain arrival");
    expect(await detail.innerText()).not.toContain("Harbor departure");
    await topics.nth(1).click();
    await detail.getByText("Harbor reply for the original topic.", { exact: false }).waitFor();
    expect(await detail.innerText()).toContain("Harbor departure");
    expect(await detail.innerText()).not.toContain("Mountain arrival");
    await captureGlance(page, "channel-1280");
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === "/joko.v1.PartnerService/SetPartnerChannelPinned");
    await detail.getByRole("button", { name: "Pin to inbox", exact: true }).click();
    expect((await saved).status()).toBe(200);
    await topics.filter({ hasText: first.title }).filter({ hasText: "Pinned" }).waitFor();
    expect(await topics.count()).toBe(2);
    await content.getByRole("button", { name: "Back to tasks", exact: true }).click();
    const inbox = content.locator("section").filter({ has: page.getByRole("heading", { name: "Inbox", exact: true }) });
    const pinnedButton = inbox.getByRole("button").filter({ hasText: first.title }).filter({ hasText: "Pinned" });
    await pinnedButton.waitFor();
    expect(await inbox.getByRole("button").filter({ hasText: other.title }).count()).toBe(0);
    const pinned = (await glance()).rows.filter(row => row.channel?.pinned);
    expect(pinned.map(row => row.sessionId)).toEqual([first.sessionId]);
    expect(node.application.store.getSession(first.sessionId).descriptor).toMatchObject({ hidden: true, pinned: true });
    expect(node.application.store.getSession(other.sessionId).descriptor).toMatchObject({ hidden: true, pinned: false });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    const navigation = page.locator(".sidebar.is-open");
    if (await navigation.count()) await navigation.getByRole("button", { name: "Close navigation", exact: true }).tap();
    const details = page.locator(".inspector-dock-group[data-edge]").getByRole("button", { name: "Close details", exact: true });
    if (await details.isVisible()) await details.tap();
    await pinnedButton.tap();
    await detail.getByText("Harbor reply for the original topic.", { exact: false }).waitFor();
    await assertInsidePane();
    const unpin = detail.getByRole("button", { name: "Unpin", exact: true });
    expect(await unpin.evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThan(0);
    await captureGlance(page, "pinned-390");
    await unpin.tap();
    await waitFor(glance, value => value.rows.length === 2 && value.rows.every(row => row.channel && !row.channel.pinned),
      "both original hidden topics to be unpinned");
    expect(node.application.store.getSession(first.sessionId).descriptor).toMatchObject({ hidden: true, pinned: false });
    await pinnedButton.waitFor({ state: "hidden" });
    await topics.filter({ hasText: first.title }).waitFor();
    expect(await topics.count()).toBe(2);
    await captureGlance(page, "unpinned-390");
    expect(node.providerRequests).toHaveLength(inputs);
    expect(await pane.isVisible()).toBe(true);
  });

  mountedIt("opens the verified native Pi memory file from its original Partner reply after reload", { timeout: 120_000 }, async () => {
    const prompt = "ORIGINAL_PARTNER_MEMORY_FIXTURE";
    const path = ".joko/memory/project_harbor.md";
    const title = "Harbor schedule", body = "# Harbor schedule\nThe ferry arrives at noon.\n";
    const answer = "The original schedule was written.";
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true,
      providerResponder: async ({ request }) => {
        if (JSON.stringify(request.body).includes("You are a permission reviewer for one tool call")) {
          return { kind: "text", text: JSON.stringify({ verdict: "allow", reason: "Write only the original fixture file in this Partner home." }) };
        }
        if (lastMessageRole(request) === "tool") return { kind: "text", text: answer };
        if (latestUserText(request).includes(prompt)) return { kind: "tool", name: "write", arguments: { path, content: body }, callId: "harbor-file" };
        return { kind: "text", text: "No further changes." };
      }
    });
    const node = fixture, manager = await node.pair("File memory inspector");
    const partner = await createPartner(node, manager, "Harper", "mint-crane");
    const { store } = node.application;
    const sessionId = partner.canonicalSessionId, targetId = store.getSession(sessionId).descriptor.targetId;
    const home = store.getTarget(targetId).descriptor.workspaceRoot;
    await mkdir(join(home, ".joko", "memory"), { recursive: true });
    const runId = await sendPartnerPrompt(node, manager, sessionId, prompt);
    expect(await readFile(join(home, path), "utf8")).toBe(body);
    const reply = required(store.listEvents({ sessionId, activeNativeTimeline: true }).find(event => event.runId === runId
      && event.payload.type === "message_complete" && event.payload.role === "assistant"
      && event.payload.blocks.some(block => block.kind === "text" && block.text.includes(answer))), "original file reply");
    const feedback = await waitFor(() => Promise.resolve(store.getPartnerLearningFeedback(reply.id)),
      value => !!value?.receipts.some(entry => entry.kind === "memory" && entry.title === title), "verified native memory receipt");
    expect(feedback?.receipts.filter(item => item.title === title)).toEqual([
      { kind: "memory", action: "created", title, entryId: expect.stringMatching(/^native-memory:/u) }
    ]);
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
    await pairPartnerBrowser(page, node, "File memory reader");
    await page.locator(partnerCard(partner.partnerId)).waitFor({ state: "visible", timeout: 30_000 });
    await page.goto(node.baseUrl + "/#/tasks/" + encodeURIComponent(sessionId));
    const footer = page.locator("[data-timeline-item-ids]").filter({ hasText: answer }).locator("[data-partner-learning-footer] button").filter({ hasText: title });
    await footer.waitFor({ state: "visible", timeout: 30_000 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await page.locator(".connection-card .profile-card").filter({ hasText: "File memory reader" })
      .getByRole("button", { name: "Connect", exact: true }).click();
    await footer.click({ timeout: 30_000 });
    await page.locator(".partner-memory__list").getByRole("button", { name: title, exact: true }).click();
    await page.locator(".partner-memory__body").getByText("The ferry arrives at noon.", { exact: true }).waitFor();
    await page.getByText("This memory is stored in a file in the partner’s home. It is read-only here.", { exact: true }).waitFor();
    expect(store.listRuns({ sessionId }).filter(run => run.descriptor.source === "user").map(run => run.descriptor.id)).toEqual([runId]);
  });

  mountedIt("retains an independent Pi task result in the original Partner conversation after reload", async () => {
    const command = "PARTNER_TASK_RECEIPT_FIXTURE";
    const objective = "Read the independent fixture output";
    const title = "Independent inspection";
    const result = "Retained output from the independent task.";
    let permissionReviews = 0;
    const nativeTool = observeIndependentTaskTool(command);
    restoreNativeRpcObservation = nativeTool.stop;
    fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), enableInternalServer: true,
      providerResponder: async ({ request, requestNumber }) => {
        if (JSON.stringify(request.body).includes("You are a permission reviewer for one tool call")) {
          permissionReviews++;
          return { kind: "text", text: JSON.stringify({ verdict: "allow", reason: "The independent task uses the owned fixture." }) };
        }
        if (lastMessageRole(request) === "tool") return { kind: "text", text: "Independent task accepted." };
        const input = latestUserText(request);
        if (input.includes(command)) return { kind: "tool", name: requiredToolName(request, "start_session_task"),
          arguments: { title, instruction: objective }, callId: `independent-receipt-${requestNumber}` };
        return { kind: "text", text: input.includes(objective) ? result : "Return acknowledged." };
      }
    });
    const manager = await fixture.pair("Receipt fixture owner");
    const partner = await createPartner(fixture, manager, "Aster", "mint-crane");
    const challenge = required((await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Receipt fixture Web" })).challenge, "the pairing challenge");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
    await page.goto(`${fixture.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
    await page.getByLabel("Device name").fill("Receipt fixture Web");
    await page.locator("form.pair-form button[type=submit]").click();
    await page.locator(partnerCard(partner.partnerId)).waitFor({ state: "visible", timeout: 30_000 });
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(partner.canonicalSessionId)}`);
    const parentRunId = await sendPartnerPrompt(fixture, manager, partner.canonicalSessionId, command);

    const request = page.locator('.partner-task-receipt[data-partner-task-status="preparing"]').filter({ hasText: title });
    const outcome = page.locator('.partner-task-receipt[data-partner-task-status="completed"]').filter({ hasText: result });
    let phase = "preparing card";
    try {
      await request.waitFor({ state: "visible", timeout: 30_000 });
      phase = "completed card";
      await outcome.waitFor({ state: "visible", timeout: 30_000 });
    } catch (error) {
      const { store, partnerSessionTasks } = fixture.application;
      const sessionId = partner.canonicalSessionId;
      const history = store.listEvents({ sessionId, order: "desc", limit: 120 });
      const start = history.find(event => event.runId === parentRunId && event.payload.type === "tool_result"
        && event.payload.name.endsWith("start_session_task"))?.payload;
      const tool = start?.type === "tool_result" ? {
        isError: start.isError,
        ...independentTaskToolFailure(start.output),
        hasTitle: start.output.includes(title)
      } : undefined;
      const storedReceipts = (activeNativeTimeline: boolean) => store.listEvents({ sessionId, activeNativeTimeline, order: "desc", limit: 120 })
        .flatMap(event => event.payload.type === "partner_session_task_receipt" ? [event.payload.receipt.status] : []);
      const connectReceipts = await manager.clients.session.listSessionTimeline({ sessionId, limit: 120 }, { signal: AbortSignal.timeout(3_000) })
        .then(value => value.events.flatMap(event => event.payload?.kind.case === "partnerSessionTaskReceipt" ? [event.payload.kind.value.status] : []),
          () => "unavailable");
      const tasks = partnerSessionTasks?.list(partner.partnerId).filter(task => task.title === title).slice(0, 4)
        .map(task => ({ status: task.status, hasSession: task.sessionId !== undefined, hasRun: task.runId !== undefined,
          deliveredExecution: task.deliveredExecution, hasError: task.error !== undefined }));
      const permissions = store.listInteractions({ sessionId, runId: parentRunId })
        .filter(interaction => interaction.kind === "permission").map(interaction => interaction.status);
      throw new Error(`Independent task ${phase} was not visible. ${JSON.stringify({ tool, nativeTool: nativeTool.receipts, permissionReviews, permissions, tasks, stored: storedReceipts(false),
        active: storedReceipts(true), connectReceipts })}`, { cause: error });
    }
    expect(await outcome.innerText()).toContain("Completed · #1");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await page.locator(".connection-card .profile-card").filter({ hasText: "Receipt fixture Web" })
      .getByRole("button", { name: "Connect", exact: true }).click();
    await page.locator(`.timeline[data-timeline-session-id="${partner.canonicalSessionId}"]`).waitFor({ state: "visible", timeout: 30_000 });
    await outcome.waitFor({ state: "visible", timeout: 30_000 });
    expect(await request.count()).toBe(1);
    expect(await outcome.count()).toBe(1);
    const child = required(fixture.application.partnerSessionTasks!.list(partner.partnerId).find(task => task.title === title)?.sessionId,
      "the independent child session");
    await outcome.getByRole("button", { name: "Open task", exact: true }).click();
    await page.locator(`.timeline[data-timeline-session-id="${child}"]`).waitFor({ state: "visible", timeout: 30_000 });
  }, 120_000);

  mountedIt("starts and controls an independent Pi task only from the original owner's active topic input", async () => {
    const start = "START_TOPIC_TASK_FIXTURE", blocked = "SERVICE_TOPIC_TASK_FIXTURE", inspect = "CHECK_TOPIC_TASK_FIXTURE";
    const title = "Private topic inspection", objective = "Inspect the independent topic fixture.", result = "Independent topic output.";
    let taskId: string | undefined;
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: async ({ request, requestNumber }) => {
      if (JSON.stringify(request.body).includes("You are a permission reviewer for one tool call")) {
        return { kind: "text", text: JSON.stringify({ verdict: "allow", reason: "The fixture tool has the bounded local scope." }) };
      }
      if (lastMessageRole(request) === "tool") return { kind: "text", text: "Original tool result acknowledged." };
      const input = latestUserText(request);
      if (input.includes(start) || input.includes(blocked)) return { kind: "tool", name: requiredToolName(request, "start_session_task"),
        arguments: { title, instruction: objective }, callId: `topic-start-${requestNumber}` };
      if (input.includes(inspect)) return { kind: "tool", name: requiredToolName(request, "check_session_task"),
        arguments: { task_id: required(taskId, "the original task ID") }, callId: `topic-check-${requestNumber}` };
      const seed = /TOPIC_SEED_FIXTURE_[AB]/u.exec(input)?.[0];
      if (seed !== undefined) return { kind: "text", text: `Root for ${seed}` };
      return { kind: "text", text: input.includes(objective) ? result : "Private result received." };
    } });
    const active = fixture, { store, sessionHost, partnerSessionTasks } = active.application;
    const manager = await active.pair("Topic fixture owner");
    const partner = await createPartner(active, manager, "Aster", "mint-crane");
    const makeTopic = async (suffix: string) => {
      const seed = `TOPIC_SEED_FIXTURE_${suffix}`, sessionId = partner.canonicalSessionId;
      await sendPartnerPrompt(active, manager, sessionId, seed);
      const root = required(await waitFor(async () => {
        const event = store.listEvents({ sessionId, activeNativeTimeline: true, order: "desc", limit: 60 }).find(event => event.payload.type === "message_complete"
          && event.payload.role === "assistant" && event.payload.blocks.some(block => block.kind === "text" && block.text === `Root for ${seed}`));
        if (!event) return undefined;
        const origin = store.findVisibleSessionMessageOrigin({ sessionId, eventId: event.id });
        return origin && { sessionId, eventId: event.id, messageId: origin.messageId, generation: BigInt(event.generation) };
      }, value => value !== undefined, "the settled native topic root", 30_000), "the original message identity");
      const profile = required((await manager.clients.partner.getPartner({ partnerId: partner.partnerId })).partner, "the current Partner");
      const topic = await manager.clients.partner.ensurePartnerTopic({ operationId: `owned-topic-${suffix}`, partnerId: partner.partnerId,
        expectedPartnerRevision: profile.revision, root });
      return required(topic.topic?.sessionId, "the original topic task");
    };
    const topic = await makeTopic("A"), sibling = await makeTopic("B");
    const taskTool = (sessionId: string, name: string, runId?: string) => store.listEvents({ sessionId }).flatMap(event =>
      (runId === undefined || event.runId === runId) && event.payload.type === "tool_result"
      && event.payload.name.endsWith(name) ? [event.payload] : []).at(-1);
    const settleStart = async (runId: string, label: string) => {
      try {
        const run = await waitFor(async () => {
          // Exercise topic authority after the ordinary tool permission gate.
          // An explicit fixture approval must not turn a service Run into owner input.
          const pending = store.listInteractions({ sessionId: topic, runId, status: "open" })[0];
          if (pending !== undefined) {
            expect(pending.payload).toMatchObject({ kind: "permission", toolName: expect.stringMatching(/(?:__|\/)start_session_task$/u) });
            const approval = await submit(manager.clients.operation, manager.connectionId, resolvePermissionMutation({
              connectionId: manager.connectionId, interactionId: pending.id, generation: BigInt(pending.generation)
            }), `topic-fixture-allow-${pending.id}`);
            expect(approval.state).toBe(OperationState.SUCCEEDED);
          }
          return store.getRun(runId).descriptor;
        }, run => run.endedAt !== undefined, label, 35_000);
        expect(run.state).toBe("completed");
      } catch (error) {
        const requests = active.providerRequests.slice(-8).map(request => ({
          role: lastMessageRole(request), tools: providerToolNames(request).filter(name => name.includes("session_task")),
          review: JSON.stringify(request.body).includes("You are a permission reviewer for one tool call"),
          marker: [start, blocked].find(marker => latestUserText(request).includes(marker))
        }));
        const interactions = store.listInteractions({ sessionId: topic, runId }).map(item => ({
          status: item.status, kind: item.kind, tool: item.payload.kind === "permission" ? item.payload.toolName : undefined
        }));
        throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)} ${JSON.stringify({ requests, interactions })}`, { cause: error });
      }
    };
    const serviceInput = sessionHost.enqueueServiceInput({ operationId: "service-topic-fixture", sessionId: topic, source: "system",
      prompt: { text: blocked, images: [], files: [], mentions: [], disposition: "prompt" } });
    await settleStart(serviceInput.value.runId, "the service topic input to settle");
    expect(taskTool(topic, "start_session_task", serviceInput.value.runId))
      .toMatchObject({ isError: true, output: expect.stringContaining("TASK_CALLER_CHANGED") });
    expect(partnerSessionTasks!.list(partner.partnerId)).toEqual([]);

    const ownerInput = await submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(topic, BigInt(store.getSession(topic).descriptor.binding.generation), start));
    expect(ownerInput.state).toBe(OperationState.SUCCEEDED);
    const ownerRunId = queueRunIdFrom(ownerInput);
    expect(store.findOperation(ownerInput.operationId)).toMatchObject({ kind: "sendInput", connectionId: manager.connectionId });
    await settleStart(ownerRunId, "the owner topic input to settle");
    expect(taskTool(topic, "start_session_task", ownerRunId)).toMatchObject({ isError: false, output: expect.stringContaining(title) });
    const task = required(await waitFor(async () => partnerSessionTasks!.list(partner.partnerId)[0], item => item?.deliveredExecution === 1,
      "the result to return to the original topic", 30_000), "the completed independent task");
    taskId = task.id;
    expect(task).toMatchObject({ parentSessionId: topic, status: "completed", result });
    const returned = required(store.findOperation<{ runId: string }>(`${task.id}:result:1`)?.response, "the exact result Queue receipt");
    expect(store.getRun(returned.runId).descriptor.sessionId).toBe(topic);
    const receipts = (sessionId: string) => store.listEvents({ sessionId }).flatMap(event => event.payload.type === "partner_session_task_receipt" ? [event.payload.receipt] : []);
    expect(receipts(topic)).toMatchObject([{ taskId, status: "preparing" }, { taskId, status: "completed", result }]);
    expect(receipts(partner.canonicalSessionId)).toEqual([]);
    expect(receipts(sibling)).toEqual([]);
    await sendPartnerPrompt(active, manager, topic, inspect);
    expect(taskTool(topic, "check_session_task")).toMatchObject({ isError: false, output: expect.stringContaining(taskId) });
    await sendPartnerPrompt(active, manager, sibling, inspect);
    expect(taskTool(sibling, "check_session_task")).toMatchObject({ isError: true, output: expect.stringContaining("TASK_INVALID") });
    await sendPartnerPrompt(active, manager, partner.canonicalSessionId, inspect);
    expect(taskTool(partner.canonicalSessionId, "check_session_task")).toMatchObject({ isError: true, output: expect.stringContaining("TASK_INVALID") });
  }, 150_000);

  mountedIt("discovers, installs without a model, configures and reopens a bundled partner with disabled routines through production Web", async () => {
    fixture = await RealPiSystemFixture.start({ webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), keepRoot: true, enableInternalServer: true });
    const manager = await fixture.pair("Partner package manager");
    const challenge = required((await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Partner package Web" })).challenge, "the pairing challenge");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US", colorScheme: "light" });
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${fixture.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-theme-toggle").click();
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.locator("form.pair-form input[type=url]").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
    await page.getByLabel("Device name").fill("Partner package Web");
    await page.locator("form.pair-form button[type=submit]").click();
    const discover = page.locator(".partners-page .route-header").getByRole("button", { name: "Discover partners", exact: true });
    await discover.waitFor({ state: "visible", timeout: 30_000 }); await discover.click();
    const dialog = page.getByRole("dialog", { name: "Discover partners", exact: true });
    await dialog.locator(".partner-discovery__list > article").nth(9).waitFor({ state: "visible" });
    expect(await dialog.locator(".partner-discovery__list > article").count()).toBe(10);
    const firstName = required(await dialog.locator(".partner-discovery__name").first().textContent(), "package name");
    const evidence = process.env.JOKO_PARTNER_PACKAGE_EVIDENCE_DIR;
    if (evidence) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: join(evidence, "discovery-light-1280.png"), fullPage: true, animations: "disabled" }); }
    await dialog.locator(".partner-discovery__name").first().click();
    await dialog.getByRole("heading", { name: "How you work together", exact: true }).waitFor({ state: "visible" });
    expect(await dialog.getByText("Off by default", { exact: true }).count()).toBeGreaterThan(0);
    for (const tool of ["GitHub", "GitLab", "Notion"]) {
      const row = dialog.locator(".partner-discovery__module article").filter({ has: page.getByText(tool, { exact: true }) });
      await row.getByText("Account authorization required to use", { exact: true }).waitFor({ state: "visible" });
      expect(await row.getByText("Not installed", { exact: true }).count()).toBe(1);
    }
    expect((await manager.clients.partner.listPartners({})).partners).toHaveLength(0);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.goto(`${fixture.baseUrl}/#/settings/appearance`);
    await page.getByRole("radio", { name: "Dark", exact: true }).click();
    await page.goto(`${fixture.baseUrl}/#/partners`); await discover.click();
    await dialog.locator(".partner-discovery__name").first().click();
    await page.setViewportSize({ width: 800, height: 600 }); await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    const detailLayout = await dialog.evaluate(element => ({
      scrollTop: element.querySelector(".modal__body")!.scrollTop,
      backBottom: element.querySelector(".partner-discovery__back")!.getBoundingClientRect().bottom,
      identityTop: element.querySelector(".partner-discovery__identity")!.getBoundingClientRect().top
    }));
    expect(detailLayout.scrollTop).toBe(0); expect(detailLayout.backBottom).toBeLessThanOrEqual(detailLayout.identityTop);
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    if (evidence) await page.screenshot({ path: join(evidence, "discovery-detail-dark-800.png"), fullPage: true, animations: "disabled" });
    const { row, packageCount, requestId, installationStatus, welcomeId, installedRoutines } = await verifyBundledPartner(
      page, fixture, manager, firstName, async () => { await page.goto(`${fixture!.baseUrl}/#/partners`); }, evidence
    );
    const rootDirectory = fixture.rootDirectory, port = Number(new URL(fixture.baseUrl).port), internalPort = fixture.application.config.internalPort;
    await fixture.close({ removeRoot: false }); fixture = undefined;
    fixture = await RealPiSystemFixture.start({ rootDirectory, webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), port, internalPort, enableInternalServer: true });
    expect(fixture.application.store.findEvent(welcomeId)).toBeDefined();
    expect(fixture.application.store.listEvents({ sessionId: row.canonicalSessionId!, limit: 100 }).filter(event => event.id === welcomeId)).toHaveLength(1);
    const recovered = await fixture.application.partnerImports!.packages("en", { ownerKey: "evidence-restart", assertCurrent() {} });
    expect(recovered.find(entry => entry.packageId === "engineer-bot")?.installation).toMatchObject({ requestId, canonicalSessionId: row.canonicalSessionId });
    const restoredRoutines = fixture.application.partnerRoutines!.list(row.partnerId);
    expect(restoredRoutines).toEqual(installedRoutines);
    expect(errors).toEqual([]);
    if (evidence) await writeFile(join(evidence, "discovery-result.json"), JSON.stringify({ packages: packageCount, saved: installationStatus, disabledRoutines: installedRoutines.length, providersCalled: fixture.providerRequests.length, errors }, null, 2));
  }, 120_000);

  mountedIt("recovers a user-photo Partner after lost creation receipt, edits, service restart and narrow Web reload without duplicate initialization", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const webDirectory = requiredEnvironment("JOKO_MOUNTED_WEB_DIR");
    fixture = await RealPiSystemFixture.start({ webDirectory, keepRoot: true, enableInternalServer: true });
    const rootDirectory = fixture.rootDirectory;
    const port = Number(new URL(fixture.baseUrl).port);
    const internalPort = fixture.application.config.internalPort;
    const manager = await fixture.pair("Partner creation manager");
    const challenge = required((await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Partner creation Web" })).challenge, "the pairing challenge");
    const pairingCode = fixture.pairingCode(challenge.challengeId);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${fixture.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    const pairForm = page.locator("form.pair-form");
    try { await pairForm.waitFor({ state: "visible", timeout: 3_000 }); }
    catch { throw new Error(`The pairing form is unavailable: ${JSON.stringify(await page.locator(".connection-card").evaluateAll((nodes) => nodes.map((node) => ({
      buttons: Array.from(node.querySelectorAll("button")).map((button) => button.textContent), labels: Array.from(node.querySelectorAll("label span")).map((span) => span.textContent)
    }))))}`); }
    await pairForm.locator("input[type=url]").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(pairingCode);
    await page.getByLabel("Device name").fill("Partner creation Web");
    await page.locator("form.pair-form button[type=submit]").click();
    await page.locator(".partners-page .route-header").getByRole("button", { name: "Invite partner", exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    let sent = 0;
    let captured: ReturnType<typeof create<typeof CreatePartnerRequestSchema>> | undefined;
    let interceptionError: Error | undefined;
    await page.route("**/joko.v1.PartnerService/CreatePartner", async (route) => {
      sent += 1;
      try {
        captured = fromBinary(CreatePartnerRequestSchema, required(route.request().postDataBuffer(), "the binary creation request"));
        if (captured.draft?.capabilities?.modelChain[0]?.backendId !== "pi") throw new Error("The creation fixture must use its local provider.");
        const response = await route.fetch();
        if (response.status() !== 200) throw new Error("The original creation was not confirmed by the service.");
      } catch { interceptionError = new Error("The binary creation fixture could not confirm its local service response."); }
      finally { await route.abort("failed"); }
    });
    await page.locator(".partners-page .route-header").getByRole("button", { name: "Invite partner", exact: true }).click();
    const invite = page.getByRole("dialog", { name: "Invite a partner", exact: true });
    await invite.getByLabel("Name", { exact: true }).fill("Nova");
    await invite.locator('.partner-avatar-picker input[type=file]').setInputFiles({ name: "partner-photo.png", mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") });
    await waitFor(() => invite.getByRole("button", { name: "Choose a photo", exact: true }).getAttribute("aria-pressed"),
      (value) => value === "true", "the prepared user photo");
    await invite.locator(".partner-avatar--photo img").waitFor({ state: "visible" });
    await invite.getByRole("combobox", { name: "Primary model", exact: true }).click();
    await page.getByRole("option", { name: /Joko real Pi E2E model/u }).click();
    await invite.getByRole("button", { name: "Invite partner", exact: true }).click();
    await invite.getByRole("button", { name: "Check creation result", exact: true }).waitFor({ state: "visible" });
    await waitFor(() => invite.getByRole("button", { name: "Check creation result", exact: true }).isEnabled(), (value) => value, "the unconfirmed creation state");
    expect(sent).toBe(1);
    expect(interceptionError).toBeUndefined();
    expect(await invite.getByLabel("Name", { exact: true }).isDisabled()).toBe(true);
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    const request = required(captured, "the original creation request");
    const original = required((await manager.clients.partner.getPartnerCreation({ requestId: request.requestId })).partner, "the original Partner");
    const originalImage = required(original.avatar, "the image avatar").value;
    if (originalImage.case !== "image") throw new Error("The Partner must retain its user photo.");
    const photo = await manager.clients.partner.readPartnerAvatar({ partnerId: original.partnerId,
      expectedRevision: original.revision, sha256: originalImage.value.sha256 });
    expect(photo.image).toMatchObject({ mimeType: "image/jpeg", byteLength: BigInt(photo.content.length) });
    expect(photo.content.length).toBeLessThanOrEqual(41_250);
    const updated = required((await manager.clients.partner.updatePartner({
      partnerId: original.partnerId, expectedRevision: original.revision, patch: { displayName: "Nova updated" }
    })).partner, "the updated Partner");
    expect((await manager.clients.partner.createPartner(request)).partner).toMatchObject({ partnerId: original.partnerId, displayName: "Nova updated", revision: updated.revision });
    const authKey = manager.authKey;
    await fixture.close({ removeRoot: false });
    fixture = undefined;
    fixture = await RealPiSystemFixture.start({ rootDirectory, webDirectory, port, internalPort, enableInternalServer: true });
    const restarted = fixture.clients(authKey);
    const replayed = required((await restarted.partner.createPartner(request)).partner, "the replayed Partner");
    expect(replayed).toMatchObject({ partnerId: original.partnerId, canonicalSessionId: original.canonicalSessionId, displayName: "Nova updated", revision: updated.revision });
    expect((await restarted.partner.listPartners({})).partners).toHaveLength(1);
    expect((await restarted.partner.readPartnerAvatar({ partnerId: replayed.partnerId,
      expectedRevision: replayed.revision, sha256: originalImage.value.sha256 })).content).toEqual(photo.content);
    await page.unroute("**/joko.v1.PartnerService/CreatePartner");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await page.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl }).getByRole("button", { name: "Connect", exact: true }).click();
    await page.locator(partnerCard(original.partnerId)).waitFor({ state: "visible", timeout: 30_000 });
    const navigationScrim = page.locator(".panel-scrim--navigation");
    if (await navigationScrim.isVisible()) await page.locator(".sidebar").getByRole("button", { name: "Close navigation", exact: true }).click();
    await page.locator(".partners-page .route-header").getByRole("button", { name: "Invite partner", exact: true }).click();
    const recovery = page.getByRole("dialog", { name: "Invite a partner", exact: true });
    expect(await recovery.getByLabel("Name", { exact: true }).isDisabled()).toBe(true);
    await recovery.getByRole("button", { name: "Check creation result", exact: true }).click();
    await waitFor(async () => page.url(), (value) => value.includes(`#/partners/${original.partnerId}`), "the recovered original Partner route");
    await page.getByRole("dialog").getByRole("tab", { name: "Profile settings", exact: true }).click();
    await page.getByRole("dialog").locator(".partner-avatar--photo img").waitFor({ state: "visible" });
    expect(sent).toBe(1);
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("joko.partner.creation.v1:")).length)).toBe(0);
    const lateId = "creation-request-delayed-e3";
    await expect(restarted.partner.getPartnerCreation({ requestId: lateId })).rejects.toMatchObject({ code: Code.NotFound });
    expect((await restarted.partner.retirePartnerCreation({ requestId: lateId })).retired).toBe(true);
    const latestDirectory = required((await restarted.partner.getPartnerDirectory({})).directory?.revision, "the directory revision");
    await expect(restarted.partner.createPartner({ ...request, requestId: lateId, expectedDirectoryRevision: latestDirectory, draft: { ...request.draft!, displayName: "Delayed" } }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await restarted.partner.listPartners({})).partners).toHaveLength(1);
    expect(pageErrors).toEqual([]);
  }, 120_000);

  mountedIt("persists private collaboration, delegation cards, cancellation, files, and restart state in wide and narrow production Web", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const webDirectory = requiredEnvironment("JOKO_MOUNTED_WEB_DIR");
    let targetPartnerId = "";
    let releaseCancelledChild: (() => void) | undefined;
    const cancelledChildGate = new Promise<void>((resolve) => { releaseCancelledChild = resolve; });
    const responder = partnerResponder(() => targetPartnerId, cancelledChildGate);
    const nativeRpcs: Array<{ runtime: number; command: string; startedAt: number; endedAt?: number;
      state: "pending" | "fulfilled" | "rejected"; errorCode?: string }> = [];
    const nativeEvents: Array<{ runtime: number; type: string; at: number }> = [];
    const activeTransports = new Map<number, PiRpcTransport>(), stopEventObservers: Array<() => void> = [];
    const nativeState = (response: unknown) => {
      const data = (response as { readonly data?: Record<string, unknown> }).data;
      return data === undefined ? undefined : { isStreaming: data["isStreaming"], isCompacting: data["isCompacting"],
        pendingMessageCount: data["pendingMessageCount"] };
    };
    const runtimeIds = new WeakMap<PiRpcTransport, number>(); let runtimeCount = 0;
    const originalRequest = PiRpcTransport.prototype.request;
    const observation = vi.spyOn(PiRpcTransport.prototype, "request").mockImplementation(function (this: PiRpcTransport, command, options) {
      let runtime = runtimeIds.get(this);
      if (runtime === undefined) { runtime = ++runtimeCount; runtimeIds.set(this, runtime); }
      // The Adapter already owns the event subscription by prompt admission.
      // Observing earlier would consume its buffered initialization events.
      if (command.type === "prompt" && !activeTransports.has(runtime)) {
        const observedRuntime = runtime; activeTransports.set(runtime, this);
        stopEventObservers.push(this.onEvent(event => {
          nativeEvents.push({ runtime: observedRuntime, type: event.type, at: Date.now() });
          if (nativeEvents.length > 96) nativeEvents.shift();
        }));
      }
      const receipt: (typeof nativeRpcs)[number] = { runtime, command: command.type, startedAt: Date.now(), state: "pending" };
      nativeRpcs.push(receipt); if (nativeRpcs.length > 96) nativeRpcs.shift();
      const pending = originalRequest.call(this, command, options);
      void pending.then(() => { receipt.state = "fulfilled"; receipt.endedAt = Date.now(); }, error => {
        receipt.state = "rejected"; receipt.endedAt = Date.now();
        receipt.errorCode = error instanceof PiAdapterError ? error.publicError.code : "UNCLASSIFIED";
      });
      return pending;
    });
    restoreNativeRpcObservation = () => { observation.mockRestore(); for (const stop of stopEventObservers) stop(); };

    fixture = await RealPiSystemFixture.start({
      webDirectory,
      keepRoot: true,
      providerResponder: responder,
      enableInternalServer: true
    });
    const rootDirectory = fixture.rootDirectory;
    const port = Number(new URL(fixture.baseUrl).port);
    const internalPort = fixture.application.config.internalPort;
    const manager = await fixture.pair("Mounted Partner manager");
    const first = await createPartner(fixture, manager, "Aster", "mint-crane");
    const second = await createPartner(fixture, manager, "Beryl", "peach");
    targetPartnerId = second.partnerId;

    const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Mounted Partner Web" });
    if (challenge.challenge === undefined) throw new Error("Mounted Partner Web pairing returned no challenge.");
    const pairingCode = fixture.pairingCode(challenge.challenge.challengeId);

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
    const browserErrors = observeBrowserErrors(page);
    await page.goto(`${fixture.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(pairingCode);
    await page.getByLabel("Device name").fill("Mounted Partner Web");
    await page.locator("form.pair-form button[type=submit]").click();
    await page.locator(partnerCard(first.partnerId)).waitFor({ state: "visible", timeout: 30_000 });
    await page.locator(partnerCard(second.partnerId)).waitFor({ state: "visible" });
    browserErrors.splice(0);

    await sendPartnerPrompt(fixture, manager, first.canonicalSessionId, PRIVATE_COMMAND);
    try {
      const unread = await waitFor(
        () => manager.clients.partner.getPartner({ partnerId: second.partnerId }),
        (value) => (value.partner?.activity?.unreadReplyCount ?? 0n) > 0n,
        "the recipient Partner unread reply",
        30_000
      );
      expect(unread.partner?.activity?.readThroughCursor?.value ?? 0n).toBe(0n);
      expect(unread.partner?.activity?.latestReplyCursor?.value ?? 0n).toBeGreaterThan(0n);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} Recipient runs: ${JSON.stringify(fixture.application.store.listRuns({ sessionId: second.canonicalSessionId }), bigintJson)} Provider trace: ${JSON.stringify(fixture.providerRequests.map(providerRequestSummary))}`,
        { cause: error }
      );
    }
    await page.getByLabel("Partner directory summary").getByRole("button", { name: "Refresh", exact: true }).click();
    const secondCard = page.locator(partnerCard(second.partnerId));
    await waitFor(() => secondCard.textContent(), (value) => value?.includes("unread replies") === true, "the unread Partner card");
    await secondCard.getByRole("button", { name: "Open task" }).click();
    const recipientTimeline = page.locator(`.timeline[data-timeline-session-id="${second.canonicalSessionId}"]`);
    const recipientReply = recipientTimeline.getByText(PRIVATE_REPLY, { exact: true }).first();
    await recipientReply.waitFor({ state: "visible", timeout: 30_000 });
    // Visibility alone is not a read: the actual page must be foregrounded and
    // the reader must reach the tail of this original conversation viewport.
    await page.bringToFront(); await recipientTimeline.focus(); await recipientTimeline.hover(); await page.mouse.wheel(0, 960);
    const recipientLatest = recipientTimeline.locator("..").locator(".jump-latest");
    if (await recipientLatest.isVisible()) await recipientLatest.click();
    await waitFor(() => recipientReply.evaluate(element => {
      const timeline = element.closest<HTMLElement>(".timeline"), bounds = timeline?.getBoundingClientRect(), reply = element.getBoundingClientRect();
      return { focused: element.ownerDocument.hasFocus(), visibility: element.ownerDocument.visibilityState,
        height: timeline?.clientHeight ?? 0, distanceFromEnd: timeline ? timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight : -1,
        replyVisible: bounds !== undefined && reply.height > 0 && reply.bottom > bounds.top && reply.top < bounds.bottom };
    }), value => value.focused && value.visibility === "visible" && value.height > 0 && value.distanceFromEnd >= -2
      && value.distanceFromEnd <= 2 && value.replyVisible, "the focused visible Partner reply at the actual timeline tail");
    const read = await waitFor(
      () => manager.clients.partner.getPartner({ partnerId: second.partnerId }),
      (value) => {
        const activity = value.partner?.activity;
        return activity !== undefined && activity.unreadReplyCount === 0n && (activity.latestReplyCursor?.value ?? 0n) > 0n
          && activity.readThroughCursor?.value === activity.latestReplyCursor?.value;
      },
      "the durable Partner read cursor"
    );
    expect(read.partner!.activity!.readThroughCursor!.value).toBe(read.partner!.activity!.latestReplyCursor!.value);
    expect(read.partner!.activity!.readThroughCursor!.value).toBeGreaterThan(0n);

    await page.goto(`${fixture.baseUrl}/#/partners/${encodeURIComponent(second.partnerId)}`);
    const secondWorkspace = page.getByRole("dialog", { name: "Beryl workspace" });
    await secondWorkspace.getByText(PRIVATE_MESSAGE, { exact: false }).waitFor({ state: "visible", timeout: 30_000 });
    const privateThreads = await manager.clients.partner.listPartnerPrivateThreads({ partnerId: second.partnerId });
    const privateThreadId = required(privateThreads.threads[0]?.threadId, "private thread ID");
    await waitFor(
      () => manager.clients.partner.getPartnerPrivateThread({ partnerId: second.partnerId, threadId: privateThreadId }),
      (value) => value.readState?.throughSequence === 1n,
      "the private-thread read cursor"
    );
    const activityTab = secondWorkspace.getByRole("tab", { name: "Activity" });
    await activityTab.focus();
    await activityTab.press("ArrowRight");
    const profileTab = secondWorkspace.getByRole("tab", { name: "Profile settings" });
    expect(await profileTab.getAttribute("aria-selected")).toBe("true");
    expect(await profileTab.evaluate((node) => document.activeElement === node)).toBe(true);
    await profileTab.press("Home");
    expect(await activityTab.getAttribute("aria-selected")).toBe("true");

    await sendPartnerPrompt(fixture, manager, first.canonicalSessionId, COMPLETE_COMMAND);
    const completed = await waitForDelegation(manager, first.partnerId, COMPLETE_TITLE, PartnerDelegationStatus.COMPLETED);
    const completedChildSessionId = required(completed.childSessionId, "completed delegation child task");
    const stagedArtifact = await artifactForSession(
      fixture,
      completedChildSessionId,
      new TextEncoder().encode("mounted Partner recovery evidence\n"),
      ARTIFACT_FILE
    );
    expect(stagedArtifact.fileName).toBe(ARTIFACT_FILE);

    await sendPartnerPrompt(fixture, manager, first.canonicalSessionId, CANCEL_COMMAND);
    const cancellableDelegations = await waitFor(
      () => manager.clients.partner.listPartnerDelegations({ partnerId: first.partnerId }),
      (value) => value.delegations.some((delegation) => delegation.title === CANCEL_TITLE
        && delegation.status === PartnerDelegationStatus.RUNNING),
      "the running cancellable Partner delegation",
      30_000
    );
    const cancellable = required(cancellableDelegations.delegations.find(delegation => delegation.title === CANCEL_TITLE), "the cancellable delegation");
    const cancellationRevision = required(cancellable.revision, "the running delegation revision").value;

    await page.goto(`${fixture.baseUrl}/#/partners`);
    const firstCard = page.locator(partnerCard(first.partnerId));
    await firstCard.waitFor({ state: "visible", timeout: 30_000 });
    const cardReadUrl = new URL("/joko.v1.PartnerService/GetPartnerDelegation", fixture.baseUrl).href;
    type CardReadReceipt = { readonly url: string; readonly method: string; readonly request: Buffer; readonly status: number; readonly body: Buffer };
    let resolveCardRead!: (value: CardReadReceipt) => void;
    let rejectCardRead!: (reason: unknown) => void;
    const ownedCardRead = new Promise<CardReadReceipt>((resolve, reject) => { resolveCardRead = resolve; rejectCardRead = reject; });
    let cardReadPhase = "awaiting-query", cardReadStatus: number | undefined, cardReadBytes: number | undefined;
    const cardReadObservation = () => JSON.stringify({ phase: cardReadPhase, status: cardReadStatus, bytes: cardReadBytes });
    const cardReadDeadline = setTimeout(() => rejectCardRead(new Error(`Timed out retaining the exact inline delegation response: ${cardReadObservation()}`)), 30_000);
    const closeCardRead = () => rejectCardRead(new Error("The inline delegation response's browser document closed."));
    page.once("close", closeCardRead);
    // Establish the receipt before enabling interception: an already scheduled
    // read can complete while page.route() itself is still being installed.
    const currentCardReceipt = Promise.allSettled([ownedCardRead.finally(() => {
      clearTimeout(cardReadDeadline); page.off("close", closeCardRead);
    })]);
    let cardReadClaimed = false;
    const captureCardRead = async (route: Route): Promise<void> => {
      const request = route.request(), body = request.postDataBuffer();
      if (cardReadClaimed || request.method() !== "POST" || body === null) { await route.continue(); return; }
      const query = fromBinary(GetPartnerDelegationRequestSchema, body);
      if (query.partnerId !== first.partnerId || query.delegationId !== cancellable.delegationId) { await route.continue(); return; }
      cardReadClaimed = true;
      try {
        // Keep this exact service response before navigation can retire CDP's
        // response-body entry. The browser receives the original status and bytes.
        cardReadPhase = "fetching";
        const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 30_000 });
        cardReadStatus = response.status(); cardReadPhase = "response-status";
        const bytes = await response.body();
        cardReadBytes = bytes.byteLength; cardReadPhase = "body-retained";
        if (bytes.byteLength > 16 * 1024 * 1024) throw new Error("The inline delegation response exceeded the fixture body limit.");
        cardReadPhase = "fulfilling";
        await route.fulfill({ response, body: bytes });
        cardReadPhase = "fulfilled";
        resolveCardRead({ url: request.url(), method: request.method(), request: body, status: response.status(), body: bytes });
      } catch {
        rejectCardRead(new Error(`The exact inline delegation response was unavailable: ${cardReadObservation()}`));
        await route.abort("failed").catch(() => undefined);
      }
    };
    await page.route(cardReadUrl, captureCardRead);
    await firstCard.getByRole("button", { name: "Open task" }).click();
    await page.waitForURL((url) => url.hash.includes(encodeURIComponent(first.canonicalSessionId)), { timeout: 30_000 }).catch(async (cause: unknown) => {
      let observation: Record<string, unknown> = { available: false };
      try {
        observation = {
          available: true, documentVisibility: await page.evaluate(() => document.visibilityState),
          pages: browser!.contexts().reduce((count, context) => count + context.pages().length, 0),
          alerts: await page.locator('[role="alert"]').count(), dialogs: await page.getByRole("dialog").count(),
          targetHashMatched: new URL(page.url()).hash.includes(encodeURIComponent(first.canonicalSessionId))
        };
        if (process.env.RUNNER_TEMP !== undefined) {
          const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "partners");
          await mkdir(directory, { recursive: true });
          await page.screenshot({ path: join(directory, "open-task-failed.png"), fullPage: true, timeout: 5_000,
            mask: [page.locator("input, textarea")] });
          await writeFile(join(directory, "open-task-failed.json"), JSON.stringify({ sourceCommit: process.env.GITHUB_SHA, ...observation }, null, 2) + "\n");
        }
      } catch { /* Preserve the original navigation failure when its observation is unavailable. */ }
      throw new Error(`The Partner task navigation did not complete: ${JSON.stringify(observation)}`, { cause });
    });
    const cardReceipt = required((await currentCardReceipt)[0], "the inline card read receipt");
    await page.unroute(cardReadUrl, captureCardRead);
    if (cardReceipt.status === "rejected") throw cardReceipt.reason;
    expect(cardReceipt.value.url).toBe(cardReadUrl);
    expect(cardReceipt.value.method).toBe("POST");
    expect(cardReceipt.value.status).toBe(200);
    expect(fromBinary(GetPartnerDelegationRequestSchema, cardReceipt.value.request))
      .toMatchObject({ partnerId: first.partnerId, delegationId: cancellable.delegationId });
    const currentCard = required(fromBinary(GetPartnerDelegationResponseSchema, cardReceipt.value.body).delegation, "the inline card projection");
    expect(currentCard).toMatchObject({ delegationId: cancellable.delegationId, status: PartnerDelegationStatus.RUNNING });
    const currentCardRevision = required(currentCard.revision, "the inline card revision").value;
    expect(currentCardRevision).toBeGreaterThanOrEqual(cancellationRevision);
    const completedCard = page.getByLabel(`Delegated work: ${COMPLETE_TITLE}`);
    try {
      await completedCard.waitFor({ state: "visible", timeout: 10_000 });
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} Timeline text: ${(await page.locator("main").innerText()).slice(-8_000)} Provider trace: ${JSON.stringify(fixture.providerRequests.map(providerRequestSummary).slice(-8))}`,
        { cause: error }
      );
    }
    await waitFor(() => completedCard.textContent(), (text) => text?.includes("Completed") === true
      && text.includes("1 files") && text.includes(COMPLETE_REPLY), "the completed inline delegation card", 30_000);
    const cancelCard = page.getByLabel(`Delegated work: ${CANCEL_TITLE}`);
    await cancelCard.waitFor({ state: "visible", timeout: 30_000 });
    await cancelCard.getByText("Running", { exact: true }).waitFor({ state: "visible" });
    for (const card of [completedCard, cancelCard]) {
      const { top, right, bottom, left } = await card.evaluate((element) => {
        const style = getComputedStyle(element);
        return { top: style.borderTop, right: style.borderRight, bottom: style.borderBottom, left: style.borderLeft };
      });
      expect([right, bottom, left]).toEqual([top, top, top]);
    }
    const stopDelegation = cancelCard.getByRole("button", { name: "Stop delegation", exact: true });
    // Let focus reveal the button in the scrolling timeline before the measured pointer click.
    await stopDelegation.focus();
    const pointerReceipt = await stopDelegation.evaluateHandle(button => {
      const controller = new AbortController();
      const events: Array<{
        type: string; originalButton: boolean; connected: boolean;
        bounds: number[]; pointer: number[]; path: string[]; hit: string[];
      }> = [];
      const describe = (element: Element) => [element.tagName, ...element.classList].join(".");
      for (const type of ["pointerdown", "pointerup", "click"]) {
        document.addEventListener(type, event => {
          if (events.length >= 8 || !(event instanceof MouseEvent)) return;
          const box = button.getBoundingClientRect();
          const path = event.composedPath();
          events.push({
            type, originalButton: path.includes(button), connected: button.isConnected,
            bounds: [box.left, box.top, box.width, box.height], pointer: [event.clientX, event.clientY],
            path: path.filter((node): node is Element => node instanceof Element).slice(0, 5).map(describe),
            hit: document.elementsFromPoint(event.clientX, event.clientY).slice(0, 5).map(describe)
          });
        }, { capture: true, signal: controller.signal });
      }
      return { events, stop: () => controller.abort() };
    });
    const cancellationRequests: unknown[] = [], cancellationFailures: string[] = [];
    const cancellationEndpoint = "/joko.v1.PartnerService/CancelPartnerDelegation";
    const observeCancellation = (request: Request): void => {
      if (!request.url().endsWith(cancellationEndpoint)) return;
      const body = request.postDataBuffer();
      try {
        const decoded = body === null ? undefined : fromBinary(CancelPartnerDelegationRequestSchema, body);
        cancellationRequests.push({ method: request.method(), partnerId: decoded?.partnerId,
          delegationId: decoded?.delegationId, expectedRevision: decoded?.expectedRevision?.value.toString() });
      } catch { cancellationRequests.push({ method: request.method(), bytes: body?.length }); }
    };
    const observeCancellationFailure = (request: Request): void => {
      if (request.url().endsWith(cancellationEndpoint)) cancellationFailures.push(request.failure()?.errorText ?? "unknown");
    };
    page.on("request", observeCancellation); page.on("requestfailed", observeCancellationFailure);
    let cancellationClicked = false, cancelledRpc: Response;
    try {
      [cancelledRpc] = await Promise.all([
        page.waitForResponse(response => {
          if (!response.url().endsWith(cancellationEndpoint)) return false;
          const body = response.request().postDataBuffer();
          if (body === null) return false;
          const request = fromBinary(CancelPartnerDelegationRequestSchema, body);
          return request.partnerId === first.partnerId && request.delegationId === cancellable.delegationId;
        }, { timeout: 30_000 }),
        stopDelegation.click().then(() => { cancellationClicked = true; })
      ]);
      expect(await pointerReceipt.evaluate(receipt => receipt.events.filter(event => event.originalButton).map(event => event.type)))
        .toEqual(["pointerdown", "pointerup", "click"]);
    } catch (cause) {
      const run = cancellable.runId === undefined ? undefined : fixture.application.store.findRun(cancellable.runId)?.descriptor;
      const queue = run?.sessionId === undefined ? undefined : fixture.application.store.findQueueItemByRunId(run.sessionId, run.id);
      const pendingAbort = nativeRpcs.findLast(receipt => receipt.command === "abort" && receipt.state === "pending");
      const transport = pendingAbort && activeTransports.get(pendingAbort.runtime);
      const afterAbort = transport === undefined ? undefined : await originalRequest.call(transport, { type: "get_state" }, { timeoutMs: 2_000 })
        .then(response => ({ state: nativeState(response) }), error => ({ errorCode: error instanceof PiAdapterError ? error.publicError.code : "UNCLASSIFIED" }));
      throw new Error(`The inline delegation cancellation did not settle: ${JSON.stringify({
        clicked: cancellationClicked, pointer: await pointerReceipt.evaluate(receipt => receipt.events).catch(() => []),
        requests: cancellationRequests, failures: cancellationFailures,
        card: (await cancelCard.textContent({ timeout: 5_000 }))?.slice(-2_000), browserErrors,
        nativeRpcs: nativeRpcs.slice(-48), nativeEvents: nativeEvents.slice(-48), afterAbort,
        cancelledChildProviderRequests: fixture.providerRequests.filter(request => latestUserText(request).includes(CANCEL_OBJECTIVE)).length,
        run: run === undefined ? undefined : { id: run.id, sessionId: run.sessionId, state: run.state,
          activeAttemptId: run.activeAttemptId, endedAt: run.endedAt, errorCode: run.error?.code },
        queue: queue === undefined ? undefined : { id: queue.id, state: queue.state, attemptId: queue.attemptId,
          backendInstanceGeneration: queue.backendInstanceGeneration }
      })}`, { cause });
    } finally {
      page.off("request", observeCancellation); page.off("requestfailed", observeCancellationFailure);
      await pointerReceipt.evaluate(receipt => receipt.stop()).catch(() => undefined);
      await pointerReceipt.dispose();
    }
    const cancellationRequest = fromBinary(CancelPartnerDelegationRequestSchema, required(cancelledRpc.request().postDataBuffer(), "the cancellation request"));
    const requestedRevision = required(cancellationRequest.expectedRevision, "the requested delegation revision").value;
    expect(requestedRevision).toBeGreaterThanOrEqual(currentCardRevision);
    expect(cancelledRpc.status()).toBe(200);
    const cancelled = required(fromBinary(CancelPartnerDelegationResponseSchema, await cancelledRpc.body()).delegation, "the cancellation response");
    expect(cancelled).toMatchObject({ delegationId: cancellable.delegationId, status: PartnerDelegationStatus.CANCELLED });
    expect(required(cancelled.revision, "the cancelled delegation revision").value).toBeGreaterThan(requestedRevision);
    const durableCancelled = await manager.clients.partner.getPartnerDelegation({ partnerId: first.partnerId, delegationId: cancellable.delegationId });
    expect(durableCancelled.delegation).toMatchObject({ revision: cancelled.revision, status: PartnerDelegationStatus.CANCELLED });
    await waitFor(() => cancelCard.textContent(), (text) => text?.includes("Cancelled") === true, "the cancelled inline delegation card", 30_000);
    releaseCancelledChild?.();
    releaseCancelledChild = undefined;

    await page.goto(`${fixture.baseUrl}/#/partners/${encodeURIComponent(first.partnerId)}`);
    const firstWorkspace = page.getByRole("dialog", { name: "Aster workspace" });
    await firstWorkspace.getByText(ARTIFACT_FILE, { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    await firstWorkspace.getByText(COMPLETE_TITLE, { exact: true }).waitFor({ state: "visible" });
    await firstWorkspace.getByText(CANCEL_TITLE, { exact: true }).waitFor({ state: "visible" });
    expect(await overflow(page)).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 390, height: 844 });
    await firstWorkspace.getByText(ARTIFACT_FILE, { exact: true }).waitFor({ state: "visible" });
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    expect(await firstWorkspace.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(browserErrors).toEqual([]);

    const authKey = manager.authKey;
    await fixture.close({ removeRoot: false });
    fixture = undefined;
    fixture = await RealPiSystemFixture.start({
      rootDirectory,
      webDirectory,
      port,
      internalPort,
      providerResponder: responder,
      enableInternalServer: true
    });
    const restarted = fixture.clients(authKey);
    const restartedPartners = await restarted.partner.listPartners({});
    expect(restartedPartners.partners.map((partner) => partner.displayName)).toEqual(expect.arrayContaining(["Aster", "Beryl"]));
    const restartedDelegations = await restarted.partner.listPartnerDelegations({ partnerId: first.partnerId });
    expect(restartedDelegations.delegations).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: COMPLETE_TITLE, status: PartnerDelegationStatus.COMPLETED, artifactCount: 1n }),
      expect.objectContaining({ title: CANCEL_TITLE, status: PartnerDelegationStatus.CANCELLED })
    ]));
    const restartedThread = await restarted.partner.getPartnerPrivateThread({
      partnerId: second.partnerId,
      threadId: privateThreadId
    });
    expect(restartedThread.messages).toEqual([
      expect.objectContaining({ content: PRIVATE_MESSAGE })
    ]);
    expect(restartedThread.readState?.throughSequence).toBe(1n);

    expect(new URL(page.url()).hash).toBe(`#/partners/${encodeURIComponent(first.partnerId)}`);
    const restartedDocument = await page.reload({ waitUntil: "domcontentloaded" });
    expect(restartedDocument?.ok()).toBe(true);
    // Automatic entry was not enabled. Reopen this exact saved node through
    // the real connection control before checking its durable workspace.
    await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await page.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl })
      .getByRole("button", { name: "Connect", exact: true }).click();
    const restartedWorkspace = page.getByRole("dialog", { name: "Aster workspace" });
    await restartedWorkspace.getByText(ARTIFACT_FILE, { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    await restartedWorkspace.getByText(COMPLETE_TITLE, { exact: true }).waitFor({ state: "visible" });
    await restartedWorkspace.getByText(CANCEL_TITLE, { exact: true }).waitFor({ state: "visible" });
    browserErrors.splice(0);
    await restartedWorkspace.locator(".partner-activity__summary").getByRole("button", { name: "Refresh" }).click();
    await restartedWorkspace.getByText(ARTIFACT_FILE, { exact: true }).waitFor({ state: "visible" });
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    expect(browserErrors).toEqual([]);
    if (process.env.RUNNER_TEMP !== undefined) {
      const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "partners");
      await mkdir(directory, { recursive: true });
      await restartedWorkspace.getByText(ARTIFACT_FILE, { exact: true }).scrollIntoViewIfNeeded({ timeout: 5_000 });
      const screenshot = await page.screenshot({ path: join(directory, "restarted-workspace.png"),
        mask: [restartedWorkspace.locator("input,textarea")], fullPage: true, timeout: 5_000 });
      await writeFile(join(directory, "restarted-workspace.json"), JSON.stringify({
        sourceCommit: process.env.GITHUB_SHA ?? "working-tree",
        navigationType: await page.evaluate(() => (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type),
        artifactVisible: await restartedWorkspace.getByText(ARTIFACT_FILE, { exact: true }).isVisible(),
        screenshotSha256: createHash("sha256").update(screenshot).digest("hex"), pageErrors: browserErrors.length
      }, null, 2));
    }
  }, 180_000);
});

function partnerResponder(
  targetPartnerId: () => string,
  cancelledChildGate: Promise<void>
): RealPiProviderResponder {
  return async ({ request, requestNumber }) => {
    const serialized = JSON.stringify(request.body);
    if (serialized.includes("You are a permission reviewer for one tool call")) {
      return {
        kind: "text",
        text: JSON.stringify({ verdict: "allow", reason: "The bounded local Partner fixture call is required and scoped." })
      };
    }
    if (lastMessageRole(request) === "tool") {
      return { kind: "text", text: `PARTNER_TOOL_SETTLED_E3:${requestNumber}` };
    }
    const advertisedTools = providerToolNames(request);
    const hasPartnerTools = advertisedTools.some((name) => name.startsWith("mcp__joko_partners__"));
    const currentUser = latestUserText(request);
    if (hasPartnerTools && currentUser.includes(PRIVATE_COMMAND)) {
      return {
        kind: "tool",
        name: requiredToolName(request, "send_private_message"),
        arguments: { target_partner_id: required(targetPartnerId(), "target Partner ID"), message: PRIVATE_MESSAGE },
        callId: `partner-private-e3-${requestNumber}`
      };
    }
    if (hasPartnerTools && currentUser.includes(COMPLETE_COMMAND)) {
      return {
        kind: "tool",
        name: requiredToolName(request, "start_delegation"),
        arguments: { target_partner_id: required(targetPartnerId(), "target Partner ID"), title: COMPLETE_TITLE, objective: COMPLETE_OBJECTIVE },
        callId: `partner-complete-e3-${requestNumber}`
      };
    }
    if (hasPartnerTools && currentUser.includes(CANCEL_COMMAND)) {
      return {
        kind: "tool",
        name: requiredToolName(request, "start_delegation"),
        arguments: { target_partner_id: required(targetPartnerId(), "target Partner ID"), title: CANCEL_TITLE, objective: CANCEL_OBJECTIVE },
        callId: `partner-cancel-e3-${requestNumber}`
      };
    }
    if (currentUser.includes(COMPLETE_OBJECTIVE)) return { kind: "text", text: COMPLETE_REPLY };
    if (currentUser.includes(CANCEL_OBJECTIVE)) {
      await cancelledChildGate;
      return { kind: "text", text: "LATE_CANCELLED_CHILD_E3" };
    }
    if (currentUser.includes(PRIVATE_MESSAGE)) return { kind: "text", text: PRIVATE_REPLY };
    return { kind: "text", text: `PARTNER_FALLBACK_E3:${requestNumber}` };
  };
}

async function createPartner(
  fixture: RealPiSystemFixture,
  manager: Awaited<ReturnType<RealPiSystemFixture["pair"]>>,
  displayName: string,
  avatar: string,
  preferences?: { gender: PartnerGender; allowSchedulerFollow: boolean }
): Promise<{ readonly partnerId: string; readonly canonicalSessionId: string }> {
  const directory = await manager.clients.partner.getPartnerDirectory({});
  const response = await manager.clients.partner.createPartner({
    requestId: `creation-request-${displayName}`,
    expectedDirectoryRevision: required(directory.directory?.revision, "Partner directory revision"),
    draft: create(PartnerDraftSchema, {
      displayName,
      ...preferences,
      avatar: { value: { case: "presetId", value: avatar } },
      identitySource: `You are ${displayName}, a durable mounted-browser Partner.`,
      templateId: "general",
      usesDirectoryDefaults: false,
      capabilities: create(PartnerCapabilitiesSchema, {
        modelChain: [create(PartnerModelRouteSchema, {
          backendId: "pi",
          providerId: REAL_PI_PROVIDER_ID,
          modelId: REAL_PI_MODEL_ID,
          fastMode: false
        })],
        permissionMode: PermissionMode.AUTO,
        planMode: false
      })
    })
  });
  const partner = required(response.partner, `${displayName} Partner`);
  return {
    partnerId: partner.partnerId,
    canonicalSessionId: required(partner.canonicalSessionId, `${displayName} canonical task`)
  };
}

async function sendPartnerPrompt(
  fixture: RealPiSystemFixture,
  manager: Awaited<ReturnType<RealPiSystemFixture["pair"]>>,
  sessionId: string,
  prompt: string
): Promise<string> {
  const generation = BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation);
  const submitted = await submit(
    manager.clients.operation,
    manager.connectionId,
    sendInputMutation(sessionId, generation, prompt)
  );
  const runId = queueRunIdFrom(submitted);
  let settled: Awaited<ReturnType<typeof manager.clients.run.getRun>>;
  try {
    settled = await waitFor(
      () => manager.clients.run.getRun({ runId }),
      (value) => value.run?.state === RunState.SUCCEEDED || value.run?.state === RunState.FAILED
        || value.run?.state === RunState.CANCELLED || value.run?.state === RunState.ABORTED,
      `${prompt} Partner run`,
      30_000
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} Provider trace: ${JSON.stringify(fixture.providerRequests.map(providerRequestSummary))}`,
      { cause: error }
    );
  }
  expect(settled.run?.state).toBe(RunState.SUCCEEDED);
  return runId;
}

async function waitForDelegation(
  manager: Awaited<ReturnType<RealPiSystemFixture["pair"]>>,
  partnerId: string,
  title: string,
  status: PartnerDelegationStatus
) {
  const response = await waitFor(
    () => manager.clients.partner.listPartnerDelegations({ partnerId }),
    (value) => value.delegations.some((delegation) => delegation.title === title && delegation.status === status),
    `${title} delegation state`,
    60_000
  );
  return required(response.delegations.find((delegation) => delegation.title === title), `${title} delegation`);
}

async function artifactForSession(
  fixture: RealPiSystemFixture,
  sessionId: string,
  bytes: Uint8Array,
  fileName: string
) {
  const staged = await fixture.application.artifacts.ingestBytes(bytes, {
    fileName,
    mimeType: "text/plain",
    expiresAt: Date.now() + 10 * 60_000
  });
  return fixture.application.store.transaction((store) => store.adoptSessionArtifact({
    blob: store.getArtifact(staged.id).blob,
    sessionId
  })).blob;
}

function requiredToolName(request: CapturedProviderRequest, suffix: string): string {
  const tools = Array.isArray(request.body["tools"]) ? request.body["tools"] : [];
  for (const candidate of tools) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const fn = (candidate as Record<string, unknown>)["function"];
    if (fn === null || typeof fn !== "object" || Array.isArray(fn)) continue;
    const name = (fn as Record<string, unknown>)["name"];
    if (typeof name === "string" && name.endsWith(`__${suffix}`)) return name;
  }
  throw new Error(`The Partner runtime did not advertise ${suffix}.`);
}

function lastMessageRole(request: CapturedProviderRequest): string | undefined {
  const messages = Array.isArray(request.body["messages"]) ? request.body["messages"] : [];
  const last = messages.at(-1);
  return last !== null && typeof last === "object" && !Array.isArray(last)
    ? String((last as Record<string, unknown>)["role"] ?? "")
    : undefined;
}

function independentTaskToolFailure(output: string) {
  const code = /"code"\s*:\s*"(TASK_[A-Z_]{1,56})"/u.exec(output.replace(/\\"/gu, '"'))?.[1]
    ?? /\[(resource_exhausted|artifact_unavailable|invalid_result)\]/u.exec(output)?.[1];
  const knownPhases = [
    "Tool arguments could not be frozen", "Ordered policy evaluation was unavailable or stale",
    "Joko policy changed", "Joko control file is unavailable", "Joko runtime generation fence mismatch",
    "Invalid policy generation", "Invalid permission control state", "Invalid execution mode control state",
    "Invalid immutable runtime policy", "Invalid approved-root control state", "Plan mode blocked a tool",
    "Auto-review blocked this tool call", "The user declined this tool call",
    "The current owner policy or delegated task authority denied this tool call",
    "This tool call requires explicit user confirmation", "The original tool turn was not acknowledged",
    "The original tool turn bridge is unavailable", "MCP bridge response exceeded",
    "MCP bridge returned an invalid JSON body", "MCP tool failed", "fetch failed"
  ];
  const phase = knownPhases.find(text => output.includes(text))
    ?? /MCP bridge request failed with status [0-9]{3}|\b(?:EACCES|EPERM|EBUSY|ENOENT)\b/u.exec(output)?.[0];
  return { bytes: Buffer.byteLength(output), code, phase };
}

function observeIndependentTaskTool(prompt: string) {
  const receipts: Array<{ readonly stage: string; readonly failure?: ReturnType<typeof independentTaskToolFailure>; response?: string }> = [];
  const pendingUi = new Map<string, (typeof receipts)[number]>();
  let transport: PiRpcTransport | undefined;
  let unobserve: (() => void) | undefined;
  const request = PiRpcTransport.prototype.request;
  const requests = vi.spyOn(PiRpcTransport.prototype, "request").mockImplementation(function (this: PiRpcTransport, command, options) {
    if (transport === undefined && command.type === "prompt" && typeof command.message === "string" && command.message.includes(prompt)) {
      transport = this;
      // The Adapter is already subscribed before issuing the real prompt.
      unobserve = this.onEvent(event => {
        if (receipts.length >= 24) return;
        if (isExtensionUiRequest(event) && "title" in event && typeof event.title === "string") {
          const stage = event.title.startsWith("joko:policy-decision/v1/") ? "ordered-policy"
            : event.title.startsWith("joko:tool-turn/v1/") ? "tool-turn"
              : event.title.startsWith("joko:permission:") ? "manual-permission" : undefined;
          if (stage === undefined) return;
          const row = { stage };
          receipts.push(row);
          pendingUi.set(event.id, row);
          return;
        }
        if (event.type !== "tool_execution_end" || !("toolName" in event) || typeof event.toolName !== "string"
          || !event.toolName.endsWith("start_session_task") || !("isError" in event) || event.isError !== true) return;
        const result = "result" in event ? event.result : undefined;
        receipts.push({ stage: "native-tool-error", failure: independentTaskToolFailure(JSON.stringify(result ?? null)) });
      });
    }
    return request.call(this, command, options);
  });
  const notify = PiRpcTransport.prototype.notify;
  const notifications = vi.spyOn(PiRpcTransport.prototype, "notify").mockImplementation(function (this: PiRpcTransport, command) {
    if (this === transport && command.type === "extension_ui_response") {
      const row = pendingUi.get(command.id);
      if (row !== undefined) {
        pendingUi.delete(command.id);
        const value = "value" in command && typeof command.value === "string" ? command.value : "";
        if ("cancelled" in command && command.cancelled === true) row.response = "cancelled";
        else if (row.stage === "ordered-policy") row.response = /^(?:\{"decision":")?(allow|deny|ask|default|stale|delegated_allow)(?:"|$)/u.exec(value)?.[1] ?? "unclassified";
        else if (row.stage === "tool-turn") row.response = value === "untracked" ? "untracked" : /^[A-Za-z0-9_-]{43}$/u.test(value) ? "acknowledged" : "unclassified";
        else row.response = "confirmed" in command && typeof command.confirmed === "boolean" ? String(command.confirmed) : "unclassified";
      }
    }
    return notify.call(this, command);
  });
  return { receipts, stop: () => { notifications.mockRestore(); requests.mockRestore(); unobserve?.(); } };
}

function latestUserText(request: CapturedProviderRequest): string {
  const messages = Array.isArray(request.body["messages"]) ? request.body["messages"] : [];
  for (const message of [...messages].reverse()) {
    if (message === null || typeof message !== "object" || Array.isArray(message)) continue;
    const record = message as Record<string, unknown>;
    if (record["role"] === "user") return JSON.stringify(record["content"] ?? "");
  }
  return "";
}

function providerRequestSummary(request: CapturedProviderRequest): Readonly<Record<string, unknown>> {
  const messages = Array.isArray(request.body["messages"]) ? request.body["messages"] : [];
  const lastMessage = messages.at(-1);
  return {
    roles: messages.map((message) => message !== null && typeof message === "object" && !Array.isArray(message)
      ? String((message as Record<string, unknown>)["role"] ?? "")
      : "invalid"),
    toolNames: providerToolNames(request),
    markers: [PRIVATE_COMMAND, PRIVATE_MESSAGE, COMPLETE_COMMAND, COMPLETE_OBJECTIVE, CANCEL_COMMAND, CANCEL_OBJECTIVE]
      .filter((marker) => JSON.stringify(request.body).includes(marker)),
    lastMessage: JSON.stringify(lastMessage).slice(0, 1_500)
  };
}

function providerToolNames(request: CapturedProviderRequest): readonly string[] {
  const tools = Array.isArray(request.body["tools"]) ? request.body["tools"] : [];
  return tools.flatMap((candidate) => {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const fn = (candidate as Record<string, unknown>)["function"];
    if (fn === null || typeof fn !== "object" || Array.isArray(fn)) return [];
    const name = (fn as Record<string, unknown>)["name"];
    return typeof name === "string" ? [name] : [];
  });
}

function observeBrowserErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror:${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") {
      const location = message.location();
      errors.push(`console:${message.text()}:${location.url}:${location.lineNumber}`);
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(`response:${response.status()}:${response.url()}`);
  });
  return errors;
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

async function pairPartnerBrowser(page: Page, node: RealPiSystemFixture, device: string): Promise<void> {
  const challenge = required((await node.anonymous.connection.beginPairing({ deviceDisplayName: device })).challenge, "pairing challenge");
  await page.goto(`${node.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
  await page.locator(".connection-tabs > button").nth(2).click();
  await page.locator("details.device-authorization__manual > summary").click();
  await page.getByLabel("Joko node address").fill(node.baseUrl);
  await page.getByLabel("Pairing code").fill(node.pairingCode(challenge.challengeId));
  await page.getByLabel("Device name").fill(device);
  await page.locator("form.pair-form button[type=submit]").click();
}

async function connectSavedPartnerBrowser(page: Page, node: RealPiSystemFixture, device: string): Promise<void> {
  await page.bringToFront();
  await page.goto(`${node.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
  await page.locator(".profile-card", { hasText: device }).getByRole("button", { name: "Connect", exact: true }).click();
}

function partnerCard(partnerId: string): string {
  return `.partner-card[data-partner-id="${partnerId}"]`;
}

function required<T>(value: T | null | undefined | "", label: string): T {
  if (value === undefined || value === null || value === "") throw new Error(`${label} is required.`);
  return value;
}

function bigintJson(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

function nonBlankEnvironment(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function requiredEnvironment(name: string): string {
  return required(nonBlankEnvironment(name), `${name} for the mounted Partner E3`);
}
