import { create, fromBinary } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import * as wire from "@joko/contracts";
import { networkHash } from "@joko/store";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { waitFor } from "./fixture.js";
import { submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture, type RealPiProviderResponder } from "./real-pi-fixture.js";

const browserPath = process.env["JOKO_BROWSER_EXECUTABLE"]?.trim(), webDirectory = process.env["JOKO_MOUNTED_WEB_DIR"]?.trim();
const mountedIt = browserPath && webDirectory ? it : it.skip;
let fixture: RealPiSystemFixture | undefined, browser: Browser | undefined;
afterEach(async ({ task }) => {
  const evidenceDirectory = process.env["JOKO_GROUP_EVIDENCE_DIR"]?.trim();
  if (task.result?.state === "fail" && browser && evidenceDirectory) {
    await mkdir(evidenceDirectory, { recursive: true }); const page = browser.contexts()[0]?.pages()[0];
    await page?.screenshot({ path: resolve(evidenceDirectory, "groups-web-failed.png"), fullPage: true });
  }
  try {
    // Let intercepted responses and their assertions finish while the request context is still live.
    for (const context of browser?.contexts() ?? []) {
      for (const page of context.pages()) await page.unrouteAll({ behavior: "wait" });
    }
  } finally {
    await browser?.close(); browser = undefined; await fixture?.close({ removeRoot: true }); fixture = undefined;
  }
});

async function verifyGroupPhoto(page: Page, settings: Locator, readGroup: () => Promise<{ avatarSha256?: string } | undefined>) {
  const { changeAvatar, resetAvatar } = wire.partnerGroupMessages("en");
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#00689a";
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  // The backend can publish a rename before its settings form finishes saving.
  // Use the enabled button so the picker belongs to the current, editable group.
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    settings.getByRole("button", { name: changeAvatar, exact: true }).click()
  ]);
  expect(await picker.element().getAttribute("aria-label")).toBe(changeAvatar);
  await picker.setFiles({
    name: "group-photo.png", mimeType: "image/png", buffer: Buffer.from(encoded, "base64")
  });
  const changed = await waitFor(readGroup, group => !!group?.avatarSha256, "the original group's stored avatar");
  expect(changed?.avatarSha256).toMatch(/^[a-f0-9]{64}$/u);
  const photo = page.locator(".partner-group-header img.partner-group-photo");
  await photo.waitFor();
  await expect.poll(() => photo.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(512);
  const uri = (await photo.getAttribute("src"))!;
  expect(createHash("sha256").update(Buffer.from(uri.split(",")[1]!, "base64")).digest("hex")).toBe(changed?.avatarSha256);
  await settings.getByRole("button", { name: resetAvatar, exact: true }).click();
  await waitFor(readGroup, group => group !== undefined && group.avatarSha256 === undefined, "the original group's reset avatar");
  await photo.waitFor({ state: "detached" });
  await settings.getByRole("button", { name: changeAvatar, exact: true }).waitFor();
}

mountedIt("recovers a new single-speaker group, delivers an attachment and decision to its hidden real Pi lane, then retains an existing work arrangement across service restart", async () => {
  let members: string[] = [];
  let appliedGroupPrompt = false;
  let requestedDelivery = false;
  const report = "group-report.txt", originalReport = "Report from the original Aster task.";
  const groupPrompt = "Use the group name Aster Research in this room.";
  const responder: RealPiProviderResponder = ({ request }) => {
    const serialized = JSON.stringify(request.body), messages = Array.isArray(request.body["messages"]) ? request.body["messages"] : [];
    const latest = [...messages].reverse().map(record).find(message => message?.["role"] === "user");
    const text = JSON.stringify(latest?.["content"] ?? "");
    if (serialized.includes("You are the organizer of a group chat")) return { kind: "text", text: JSON.stringify(text.includes("GROUP_WORK_REQUEST")
      ? { needsPlan: true, steps: [{ partnerId: members[0], task: "Write result" }, { partnerId: members[1], task: "Review result" }] }
      : { needsPlan: false, steps: [] }) };
    if (serialized.includes("You are a permission reviewer")) return { kind: "text", text: JSON.stringify({ verdict: "allow", reason: "The local group fixture writes only its approved work folder." }) };
    if (record(messages.at(-1))?.["role"] === "tool") {
      if (appliedGroupPrompt && !requestedDelivery && serialized.includes(groupPrompt)) {
        requestedDelivery = true;
        const tools = request.body["tools"] as readonly { function?: { name?: string } }[];
        expect(tools.map(tool => tool.function?.name)).toContain("deliver_files");
        return { kind: "tool", name: "deliver_files", arguments: { files: [{ path: report }] } };
      }
      return { kind: "text", text: "GROUP_TOOL_FINISHED" };
    }
    if (text.includes("The user approved a plan")) {
      const step = text.includes("step 1 is yours") ? 1 : 2;
      return { kind: "tool", name: "write", arguments: { path: `group-result-${step}.txt`, content: `Group step ${step} completed.\n` } };
    }
    if (text.includes("GROUP_ASSISTANT_REQUEST") && text.includes("You are Joko, the group assistant") && !serialized.includes(groupPrompt)) {
      return { kind: "text", text: "GROUP_ASSISTANT_FINISHED" };
    }
    if (text.includes("GROUP_QUESTION") && serialized.includes(groupPrompt)) appliedGroupPrompt = true;
    if (text.includes("GROUP_QUESTION")) return { kind: "tool", name: "ask_user_question", arguments: { questions: [{ question: "Which group result should I produce?", options: [{ label: "Short result" }, { label: "Detailed result" }] }] } };
    return { kind: "text", text: "GROUP_REPLY_READY" };
  };
  fixture = await RealPiSystemFixture.start({ webDirectory: webDirectory!, providerResponder: responder, enableInternalServer: true });
  let manager = await fixture.pair("Group manager");
  const profiles: wire.PartnerProfile[] = [];
  for (const name of ["Aster", "Beryl"]) {
    const directory = await manager.clients.partner.getPartnerDirectory({});
    const created = await manager.clients.partner.createPartner({ requestId: `group-member-create-${name}`, expectedDirectoryRevision: directory.directory!.revision,
      draft: create(wire.PartnerDraftSchema, { displayName: name, avatar: { value: { case: "presetId", value: "mint-crane" } }, templateId: "general", identitySource: `You are ${name}.`, usesDirectoryDefaults: false,
        capabilities: { modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }], permissionMode: wire.PermissionMode.AUTO, planMode: false } }) });
    expect(created.partner?.initializationState).toBe(wire.PartnerInitializationState.READY); profiles.push(created.partner!);
  }
  const auxiliary = (await manager.clients.settings.getSettings({})).settings!.auxiliaryText!;
  await submit(manager.clients.operation, manager.connectionId, create(wire.OperationMutationSchema, { payload: { case: "updateAuxiliaryTextSettings", value: {
    expectedRevision: auxiliary.revision, models: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }] } } }));
  browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "en-US" }), errors: string[] = [];
  await page.emulateMedia({ colorScheme: "light" });
  page.on("pageerror", error => errors.push(error.message));
  await pairPage(page, fixture);
  // The group assistant runs on the requesting user's app default, separately
  // from both the named companions and the auxiliary planning model.
  const defaults = createClient(wire.AppDefaultModelService, createConnectTransport({
    baseUrl: fixture.baseUrl, httpVersion: "1.1",
    interceptors: [next => request => { request.header.set("authorization", `Bearer ${manager.authKey}`); return next(request); }]
  }));
  await waitFor(() => defaults.getAppDefaultModel({}), state => state.hasLiveOwner, "the connected browser's model picker");
  const requested = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID };
  expect((await defaults.requestAppDefaultModel({ requested })).current).toMatchObject(requested);
  const creationIds: string[] = [];
  await page.route("**/joko.v1.PartnerNetworkService/CreatePartnerNetwork", async route => {
    creationIds.push(fromBinary(wire.CreatePartnerNetworkRequestSchema, route.request().postDataBuffer()!).operationId);
    const response = await route.fetch(); expect(response.status()).toBe(200);
    if (creationIds.length === 1) await route.abort("failed"); else await route.fulfill({ response });
  });
  await page.getByRole("region", { name: "Group conversations", exact: true }).getByRole("button", { name: "Start a group", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Start a group", exact: true });
  expect(await dialog.getByLabel("Enable Joko as group assistant", { exact: true }).isChecked()).toBe(true);
  await dialog.getByLabel("Group name", { exact: true }).fill("Shared work");
  await dialog.getByLabel("Your display name", { exact: true }).fill("Group owner");
  await dialog.getByLabel("Aster", { exact: true }).check(); await dialog.getByLabel("Beryl", { exact: true }).check();
  await dialog.getByRole("button", { name: "Start a group", exact: true }).click();
  await dialog.getByRole("alert").waitFor();
  const receipt = await waitFor(() => manager.clients.partnerNetwork.listPartnerNetwork({}), value => value.rooms.length === 1, "the committed group receipt");
  const groupId = receipt.rooms[0]!.id;
  members = profiles.map(profile => receipt.rooms[0]!.members.find(actor => actor.partnerId === profile.partnerId)!.id);
  await dialog.getByRole("button", { name: "Start a group", exact: true }).click();
  await page.locator(".partner-group-header h1").filter({ hasText: "Shared work" }).waitFor();
  expect(creationIds).toHaveLength(2); expect(new Set(creationIds).size).toBe(1);
  expect((await manager.clients.partnerNetwork.listPartnerNetwork({})).rooms).toHaveLength(1);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("joko.conversation-entry.v1:"))
    .every(key => JSON.parse(localStorage.getItem(key)!).confirmed === true))).toBe(true);
  expect(receipt.rooms[0]!.singleSpeaker).toBe(true);
  await page.getByRole("button", { name: "Group settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Group settings", exact: true });
  expect(await settings.getByRole("combobox", { name: /^Reply mode/ }).inputValue()).toBe("all");
  expect(await settings.getByRole("combobox", { name: /^Speaking mode/ }).count()).toBe(0);
  await settings.getByLabel("Group name", { exact: true }).fill("Shared conversation");
  await settings.locator(".partner-group-form > button").filter({ hasText: /^Save$/u }).click();
  await waitFor(() => manager.clients.partnerNetwork.getPartnerNetwork({ roomId: groupId }), value => value.snapshot?.room?.name === "Shared conversation", "the shared group name setting");
  await verifyGroupPhoto(page, settings, async () => (await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: groupId })).snapshot?.room);
  const c = wire.companionLabels("en");
  const aster = settings.locator(".partner-network-member").filter({ has: page.locator("strong").filter({ hasText: /^Aster/ }) });
  await aster.getByRole("button", { name: c.open, exact: true }).click();
  await aster.getByLabel(c.project, { exact: true }).selectOption("none");
  const originalActor = receipt.rooms[0]!.members.find(member => member.id === members[0])!;
  const readSettings = () => manager.clients.partnerNetwork.configurePartnerNetworkCompanion({
    roomId: groupId, hostServerId: receipt.rooms[0]!.hostServerId, actorId: originalActor.id, partnerId: originalActor.partnerId,
    accessRevision: originalActor.accessRevision });
  const initial = await readSettings();
  const index = initial.models.findIndex(item => item.route?.backendId === "pi" && item.route.selection?.model?.providerId === REAL_PI_PROVIDER_ID
    && item.route.selection.model.modelId === REAL_PI_MODEL_ID);
  expect(index).toBeGreaterThanOrEqual(0);
  await aster.getByLabel(c.model, { exact: true }).selectOption(String(index));
  await aster.getByLabel(c.prompt, { exact: true }).fill(groupPrompt);
  await aster.getByRole("button", { name: c.save, exact: true }).click();
  await aster.getByText(c.saved, { exact: true }).waitFor();
  expect((await readSettings()).settings).toMatchObject({ systemPrompt: groupPrompt, projectMode: "none", modelOverride: { backendId: "pi" } });
  await page.setViewportSize({ width: 390, height: 844 });
  await aster.getByLabel(c.prompt, { exact: true }).scrollIntoViewIfNeeded();
  expect(await settings.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  const evidence = process.env["JOKO_GROUP_EVIDENCE_DIR"];
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await page.screenshot({ path: resolve(evidence, "group-companion-390.png") });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  expect(await page.getByRole("button", { name: "Arrange work", exact: true }).count()).toBe(0);
  const reportPath = resolve(fixture.application.store.getTarget(profiles[0]!.homeTargetId).descriptor.workspaceRoot, report);
  await writeFile(reportPath, originalReport);
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await page.locator(".partner-network-composer summary").click();
  await page.getByRole("button", { name: "@Aster (Group owner)", exact: true }).click();
  await composer.press("End"); await composer.pressSequentially(" GROUP_QUESTION");
  await page.locator(".partner-network-composer").dispatchEvent("drop", { dataTransfer: await page.evaluateHandle(() => {
    const transfer = new DataTransfer(); transfer.items.add(new File(["Group attachment bytes"], "group-notes.txt", { type: "text/plain" })); return transfer;
  }) });
  await page.locator(".attachment-list").getByText("group-notes.txt", { exact: true }).waitFor();
  await page.locator(".partner-network-composer").getByRole("button", { name: "Send", exact: true }).click();
  await page.getByText("Which group result should I produce?", { exact: true }).waitFor({ timeout: 30_000 });
  await page.locator(".question-choice-grid label").filter({ hasText: "Short result" }).click();
  const approval = page.locator(".interaction-dialog").filter({ hasText: "joko-file-delivery/deliver_files" }).filter({ hasText: report });
  await approval.waitFor({ timeout: 30_000 });
  const pending = await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: groupId });
  expect(pending.snapshot!.messages.flatMap(message => message.attachments.map(item => item.name))).not.toContain(report);
  await approval.getByRole("button", { name: /^Allow once\b/u }).click();
  await page.locator(".partner-group-timeline").getByText("GROUP_TOOL_FINISHED", { exact: true }).waitFor({ timeout: 30_000 });
  expect(appliedGroupPrompt).toBe(true);
  expect(requestedDelivery).toBe(true);
  const conversation = await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: groupId });
  expect(JSON.stringify(conversation.snapshot, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(groupPrompt);
  const delivered = conversation.snapshot!.messages.find(message => message.authorId === originalActor.id && message.text === "GROUP_TOOL_FINISHED")!;
  expect(delivered.attachments.map(item => item.name)).toEqual([report]);
  // The download must use the authorized group snapshot even after the source has changed.
  await writeFile(reportPath, "Later unrelated edit.");
  const reply = page.locator(".partner-group-timeline article").filter({ has: page.getByText("GROUP_TOOL_FINISHED", { exact: true }) });
  const reportDownload = page.waitForEvent("download");
  await reply.getByRole("button", { name: report + " · Download", exact: true }).click();
  const downloadedReport = await reportDownload;
  expect(await readFile((await downloadedReport.path())!, "utf8")).toBe(originalReport);
  await reply.getByRole("button", { name: "Quote reply", exact: true }).click();
  expect(await composer.inputValue()).toBe("@Aster (Group owner) ");
  expect(conversation.snapshot!.messages.find(message => message.authorId === conversation.snapshot!.room!.selfId && message.text.includes("GROUP_QUESTION"))?.attachments).toHaveLength(1);
  expect((await manager.clients.partnerNetwork.getPartnerNetworkOwnerControls({ roomId: groupId })).controls).toHaveLength(0);
  expect(fixture.application.partners!.listSessions(profiles[0]!.partnerId).every(item => item.link.role !== "group")).toBe(true);
  const downloadPromise = page.waitForEvent("download");
  await page.locator(".partner-network-media").getByRole("button", { name: "group-notes.txt · Download", exact: true }).click();
  const download = await downloadPromise; expect(await readFile((await download.path())!, "utf8")).toBe("Group attachment bytes");

  expect(conversation.localTasks).toEqual([]);
  expect(conversation.snapshot!.room!.assistantId).toBeTruthy();
  await page.getByRole("button", { name: "Clear quote", exact: true }).click();
  await composer.fill("GROUP_ASSISTANT_REQUEST");
  await page.locator(".partner-network-composer").getByRole("button", { name: "Send", exact: true }).click();
  await page.locator(".partner-group-timeline").getByText("GROUP_ASSISTANT_FINISHED", { exact: true }).waitFor({ timeout: 30_000 });
  const answered = await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: groupId });
  expect(answered.localTasks).toHaveLength(1);
  const localTask = answered.localTasks[0]!;
  expect(fixture.application.store.getSession(localTask.sessionId).descriptor).toMatchObject(requested);
  expect(localTask).toMatchObject({ current: true, archived: false, threadRootId: "" });
  expect(answered.snapshot!.messages.at(-1)).toMatchObject({ authorId: receipt.rooms[0]!.assistantId, text: "GROUP_ASSISTANT_FINISHED" });
  expect(JSON.stringify(answered.snapshot, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(localTask.sessionId);
  const taskGroup = (await manager.clients.partner.listPartners({})).taskGroups.find(group => group.roomId === groupId && group.assistant)!;
  expect(taskGroup).toMatchObject({ partnerId: "", actorId: receipt.rooms[0]!.assistantId, hostServerId: receipt.rooms[0]!.hostServerId });
  const glance = () => manager.clients.partner.getPartnerGlance({ assistantGroup: taskGroup });
  const original = await glance();
  expect(original.partnerRevision).toBeUndefined();
  expect(original.rows).toMatchObject([{ sessionId: localTask.sessionId, group: taskGroup, online: true }]);
  expect(original.rows[0]!.creatorPartnerId).toBeUndefined();
  await expect(manager.clients.partner.getPartnerGlance({ assistantGroup: taskGroup, partnerId: originalActor.partnerId })).rejects.toThrow();
  await expect(manager.clients.partner.getPartnerGlance({ assistantGroup: { ...taskGroup, accessRevision: taskGroup.accessRevision + 1n } })).rejects.toThrow();
  await page.getByRole("button", { name: "Group settings", exact: true }).click();
  await settings.getByText("My group assistant tasks", { exact: true }).click();
  const openAssistant = settings.getByRole("button", { name: "Current task · " + localTask.title, exact: true });
  await openAssistant.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await openAssistant.scrollIntoViewIfNeeded();
  expect(await settings.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  if (evidence) await page.screenshot({ path: resolve(evidence, "group-assistant-390.png") });
  await page.setViewportSize({ width: 1440, height: 960 });
  await settings.getByRole("button", { name: "Close", exact: true }).click();

  // New groups use talk queues. A retained current-v1 work arrangement still
  // owns its original settings, approval, shared folder and restart recovery.
  const retained = fixture.application.partnerNetwork!.options.host.storage.create({ operationId: "retained-work-group", singleSpeaker: false,
    serverId: receipt.rooms[0]!.hostServerId, origin: receipt.rooms[0]!.hostOrigin, name: "Retained shared work", displayName: "Group owner",
    partners: profiles.map(profile => ({ id: profile.partnerId, name: profile.displayName, description: profile.description })) });
  members = profiles.map(profile => retained.members.find(actor => actor.kind === "partner" && actor.state === "joined" && actor.partnerId === profile.partnerId)!.id);
  const workGroupId = retained.id;
  await page.goto(`${fixture.baseUrl}/#/partners/groups/${encodeURIComponent(`network:host:${workGroupId}`)}`, { waitUntil: "domcontentloaded" });
  await page.locator(".partner-group-header h1").filter({ hasText: "Retained shared work" }).waitFor();
  expect((await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: workGroupId })).snapshot!.room!.singleSpeaker).toBe(false);
  await page.getByRole("button", { name: "Group settings", exact: true }).click();
  await settings.getByRole("combobox", { name: /^Reply mode/ }).selectOption("mentioned");
  await waitFor(() => manager.clients.partnerNetwork.getPartnerNetwork({ roomId: workGroupId }), value => value.snapshot?.room?.replyMode === "mentioned", "the retained work group's reply setting");
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await composer.fill("GROUP_WORK_REQUEST"); await page.getByRole("button", { name: "Arrange work", exact: true }).click();
  await page.locator(".partner-network-composer").getByRole("button", { name: "Send", exact: true }).click();
  await page.locator(".partner-group-plan").getByRole("button", { name: "Start", exact: true }).waitFor({ timeout: 30_000 });
  await captureGroupEvidence(page, "groups-web-proposed-wide-dark");
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.locator(".panel-scrim--navigation").isVisible()) await page.locator(".sidebar").getByRole("button", { name: "Close navigation", exact: true }).click();
  await captureGroupEvidence(page, "groups-web-proposed-narrow-dark"); await page.setViewportSize({ width: 1440, height: 960 });
  await page.locator(".partner-group-plan").getByRole("button", { name: "Start", exact: true }).click();
  await page.getByRole("button", { name: "Continue to next partner", exact: true }).waitFor({ timeout: 30_000 });
  const firstStep = await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: workGroupId }), plan = firstStep.snapshot!.plans.at(-1)!;
  expect(plan.steps[0]!.status).toBe("completed");
  const workDirectory = planWorkDirectory(fixture, firstStep.snapshot!.room!, plan);
  const handoff = firstStep.snapshot!.messages.find(message => message.id === plan.steps[0]!.resultMessageId)!;
  const file = await manager.clients.partnerNetwork.mediaPartnerNetwork({ roomId: workGroupId, action: "read", mediaId: handoff.attachments.find(file => file.name === "group-result-1.txt")!.id });
  expect(new TextDecoder().decode(file.data)).toBe("Group step 1 completed.\n");
  await captureGroupEvidence(page, "groups-web-wide-dark");
  await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: "dark" });
  if (await page.locator(".panel-scrim--navigation").isVisible()) await page.locator(".sidebar").getByRole("button", { name: "Close navigation", exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await captureGroupEvidence(page, "groups-web-narrow-dark");
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`${fixture.baseUrl}/#/settings`, { waitUntil: "domcontentloaded" });
  await page.getByRole("radio", { name: "Light", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  await page.goto(`${fixture.baseUrl}/#/partners/groups/${encodeURIComponent(`network:host:${workGroupId}`)}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Continue to next partner", exact: true }).waitFor();
  await captureGroupEvidence(page, "groups-web-wide-light");
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.locator(".panel-scrim--navigation").isVisible()) await page.locator(".sidebar").getByRole("button", { name: "Close navigation", exact: true }).click();
  await captureGroupEvidence(page, "groups-web-narrow-light");
  const authKey = manager.authKey, connectionId = manager.connectionId, deviceId = manager.deviceId, rootDirectory = fixture.rootDirectory, port = Number(new URL(fixture.baseUrl).port), internalPort = fixture.application.config.internalPort;
  await browser.close(); browser = undefined;
  await fixture.close({ removeRoot: false }); fixture = undefined;
  fixture = await RealPiSystemFixture.start({ rootDirectory, webDirectory: webDirectory!, port, internalPort, providerResponder: responder, enableInternalServer: true });
  manager = { authKey, connectionId, deviceId, clients: fixture.clients(authKey) };
  const restored = await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: workGroupId });
  const persisted = await readSettings();
  expect((await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: groupId })).localTasks).toEqual([localTask]);
  const readReport = (roomId: string) => manager.clients.partnerNetwork.mediaPartnerNetwork({
    roomId, action: "read", mediaId: delivered.attachments[0]!.id
  });
  expect(new TextDecoder().decode((await readReport(groupId)).data)).toBe(originalReport);
  await expect(readReport(workGroupId)).rejects.toMatchObject({ code: Code.NotFound });
  expect(wire.samePartnerGlanceTask(original.rows[0]!, (await glance()).rows[0]!)).toBe(true);
  expect(persisted.settings).toMatchObject({ systemPrompt: groupPrompt, projectMode: "none", modelOverride: { backendId: "pi" } });
  expect(persisted.revision).toBe(initial.revision + 1n);
  expect(planWorkDirectory(fixture, restored.snapshot!.room!, restored.snapshot!.plans.at(-1)!)).toBe(workDirectory);
  await manager.clients.partnerNetwork.planPartnerNetwork({ roomId: workGroupId, operationId: crypto.randomUUID(), planId: plan.id, expectedRevision: restored.snapshot!.plans.at(-1)!.revision, action: "continue" });
  const done = await waitFor(() => manager.clients.partnerNetwork.getPartnerNetwork({ roomId: workGroupId }), value => value.snapshot!.plans.at(-1)?.status === "completed", "the second group's shared work step", 30_000);
  expect(done.snapshot!.plans.at(-1)!.steps.every(step => step.status === "completed")).toBe(true);
  expect(await readFile(resolve(workDirectory, "group-result-2.txt"), "utf8")).toBe("Group step 2 completed.\n");
  const final = done.snapshot!.room!; await manager.clients.partnerNetwork.managePartnerNetwork({ roomId: workGroupId, operationId: crypto.randomUUID(), expectedRevision: final.revision, action: "dissolve" });
  expect((await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: workGroupId })).snapshot!.room!.state).toBe("dissolved");
  const currentGroup = (await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: groupId })).snapshot!.room!;
  expect(currentGroup.singleSpeaker).toBe(true);
  await manager.clients.partnerNetwork.managePartnerNetwork({ roomId: groupId, operationId: crypto.randomUUID(), expectedRevision: currentGroup.revision, action: "dissolve" });
  expect((await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: groupId })).snapshot!.room!.state).toBe("dissolved");
  await expect(glance()).rejects.toThrow();
  expect((await manager.clients.partner.listPartners({})).taskGroups.some(group => group.roomId === groupId)).toBe(false);
  for (const profile of profiles) expect(fixture.application.store.getSession(profile.canonicalSessionId!).descriptor.archived).toBe(false);
  expect(errors).toEqual([]);
}, 180_000);

mountedIt("opens a local group from the ordinary Partners page and submits its dropped file to the same group", async () => {
  fixture = await RealPiSystemFixture.start({ webDirectory: webDirectory!, enableInternalServer: true,
    providerResponder: () => ({ kind: "text", text: "Received the local group note." }) });
  const manager = await fixture.pair("Local group manager");
  const memberIds: string[] = [];
  for (const displayName of ["Aster", "Beryl"]) {
    const { directory } = await manager.clients.partner.getPartnerDirectory({});
    const { partner } = await manager.clients.partner.createPartner({
      requestId: `local-group-member-${displayName}`, expectedDirectoryRevision: directory!.revision,
      draft: create(wire.PartnerDraftSchema, {
        displayName, avatar: { value: { case: "presetId", value: "mint-crane" } },
        templateId: "general", identitySource: `You are ${displayName}.`, usesDirectoryDefaults: false,
        capabilities: { modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }], permissionMode: wire.PermissionMode.AUTO }
      })
    });
    expect(partner?.initializationState).toBe(wire.PartnerInitializationState.READY);
    memberIds.push(partner!.partnerId);
  }
  const { revision } = await manager.clients.partnerGroup.listPartnerGroups({});
  const { group } = await manager.clients.partnerGroup.createPartnerGroup({
    requestId: "local-group-formal-entry", name: "Local meeting board", memberIds, expectedDirectoryRevision: revision
  });
  const quiet = await manager.clients.partnerGroup.updatePartnerGroup({ groupId: group!.id,
    expectedRevision: group!.revision, replyMode: wire.PartnerGroupReplyMode.MENTIONED });
  const seen = await manager.clients.partnerGroup.sendPartnerGroupMessage({ groupId: group!.id,
    clientId: "local-group-visible-note", expectedRevision: quiet.group!.revision, text: "Minutes for today's meeting" });
  expect(seen.message?.sequence).toBeGreaterThan(0n);
  browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
  await pairPage(page, fixture);
  const reads: bigint[] = [];
  const acknowledged: bigint[] = [];
  await page.route("**/joko.v1.PartnerGroupService/MarkPartnerGroupRead", async route => {
    const read = fromBinary(wire.MarkPartnerGroupReadRequestSchema, route.request().postDataBuffer()!);
    expect(read.groupId).toBe(group!.id);
    reads.push(read.throughSequence);
    if (reads.length === 1) {
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "unavailable", message: "Group node busy" }) });
      return;
    }
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.fulfill({ response });
    acknowledged.push(read.throughSequence);
  });
  const directory = page.locator(".partner-groups-section");
  const pin = directory.getByRole("button", { name: "Pin Local meeting board", exact: true });
  await pin.waitFor();
  expect(await pin.getAttribute("aria-pressed")).toBe("false");
  await directory.getByRole("button", { name: /^Local meeting board(?:\s|$)/u }).click();
  await page.getByRole("heading", { name: "Local meeting board", exact: true }).waitFor();
  await page.getByText("Minutes for today's meeting", { exact: true }).last().waitFor();
  await expect.poll(() => acknowledged.length, { timeout: 15_000 }).toBeGreaterThan(0);
  expect(reads).toEqual([seen.message!.sequence, seen.message!.sequence]);
  expect(acknowledged).toEqual([seen.message!.sequence]);
  await page.getByRole("button", { name: "Group settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Group settings", exact: true });
  await verifyGroupPhoto(page, settings, async () => (await manager.clients.partnerGroup.getPartnerGroup({ groupId: group!.id })).detail?.group);
  await settings.getByRole("button", { name: wire.partnerGroupMessages("en").cancel, exact: true }).click();
  await settings.waitFor({ state: "detached" });
  const composer = page.getByRole("textbox", { name: "Message the group · @mention a partner" });
  await composer.fill("@Aster keep this local");
  await page.locator(".partner-group-page").evaluate(pageRoot => {
    const files = new DataTransfer();
    files.items.add(new File(["Minutes from the local group."], "minutes.txt", { type: "text/plain" }));
    pageRoot.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: files }));
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const saved = await waitFor(() => manager.clients.partnerGroup.getPartnerGroup({ groupId: group!.id }),
    value => value.detail?.messages.some(message => message.content === "@Aster keep this local"
      && message.attachments.some(file => file.name === "minutes.txt")) === true,
    "the local group's user message and dropped file");
  expect(saved.detail?.group?.id).toBe(group!.id);
  const delivered = saved.detail!.messages.find(message => message.content === "@Aster keep this local"
    && message.attachments.some(file => file.name === "minutes.txt"))!;
  expect(delivered.sequence).toBeGreaterThan(seen.message!.sequence);
  await expect.poll(() => acknowledged.some(sequence => sequence >= delivered.sequence), { timeout: 15_000 }).toBe(true);
  expect((await manager.clients.partnerNetwork.listPartnerNetwork({})).rooms).toHaveLength(0);
}, 120_000);

async function pairPage(page: Page, system: RealPiSystemFixture) {
  const begun = await system.anonymous.connection.beginPairing({ deviceDisplayName: "Group Web" });
  await page.goto(`${system.baseUrl}/#/partners`, { waitUntil: "domcontentloaded" });
  await page.locator(".connection-tabs > button").nth(2).click();
  await page.locator('details.device-authorization__manual > summary').click();
  await page.locator("form.pair-form input[type=url]").fill(system.baseUrl);
  await page.getByLabel("Pairing code", { exact: true }).fill(system.pairingCode(begun.challenge!.challengeId));
  await page.getByLabel("Device name", { exact: true }).fill("Group Web");
  await page.locator("form.pair-form button[type=submit]").click();
  await page.getByRole("region", { name: "Group conversations", exact: true }).waitFor({ state: "visible", timeout: 30_000 });
}
function planWorkDirectory(system: RealPiSystemFixture, room: wire.PartnerNetworkRoom, plan: wire.PartnerNetworkPlan): string {
  const { host, planWorkspaces: workspaces } = system.application.partnerNetwork!.options;
  const ownerExecution = host.storage.executions(room.id).find(job => job.planId === plan.id && job.accessMode === "owner");
  expect(ownerExecution, "the original owner execution for the group plan").toBeDefined();
  const scope = `owner:${ownerExecution!.accessRevision}`;
  const settingKey = networkHash([room.hostServerId, room.id, plan.id, scope]);
  const saved = workspaces!.store.getSetting<{ localPlanId: string; accessScope: string }>("service", "partner-network-plan-workspaces", settingKey);
  expect(saved.value.accessScope).toBe(scope);
  const directory = workspaces!.lanes.getPlan(saved.value.localPlanId).workDir;
  expect(directory).toBeTruthy(); return directory!;
}
function record(value: unknown): Record<string, unknown> | undefined { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
async function captureGroupEvidence(page: Page, name: string): Promise<void> {
  const directory = process.env["JOKO_GROUP_EVIDENCE_DIR"]?.trim(); if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.waitForFunction(() => {
    const actions = document.querySelector(".partner-group-follow-up-actions"), timeline = document.querySelector(".partner-group-timeline");
    if (!actions || !timeline) return true;
    const bounds = actions.getBoundingClientRect(), viewport = timeline.getBoundingClientRect();
    return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
  });
  await page.screenshot({ path: resolve(directory, `${name}.png`) });
  const metrics = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, dpr: devicePixelRatio, viewport: { width: innerWidth, height: innerHeight },
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    elements: [".partner-group-timeline", ".partner-group-timeline-content", ".partner-group-plan-card", ".partner-network-composer", ".partner-group-follow-up", ".partner-group-follow-up-actions"].map(selector => {
      const element = document.querySelector(selector), rect = element?.getBoundingClientRect(), style = element && getComputedStyle(element);
      return { selector, x: rect?.x, y: rect?.y, bottom: rect?.bottom, width: rect?.width, height: rect?.height, gap: style?.gap, padding: style?.padding, font: style?.font };
    }) }));
  expect(metrics.overflow).toBeLessThanOrEqual(1);
  await writeFile(resolve(directory, `${name}.json`), JSON.stringify(metrics, null, 2));
}
