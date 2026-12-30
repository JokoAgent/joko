import {
  CollaborationDispatchStatus,
  CollaborationGoalStatus,
  CollaborationWorkerStatus,
  GetTaskProviderGroupUsageRequestSchema,
  PartnerDraftSchema,
  PermissionMode,
  TaskModelGroupSchema,
  TaskModelGroupStrategy
} from "@joko/contracts";
import { create, fromBinary } from "@bufbuild/protobuf";
import { captureCollaboration } from "./collaboration-evidence.js";
import { chromium, type Browser, type Page, type Request, type Route } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";

import { createSessionMutation, pauseQueueMutation, sessionIdFrom, submit } from "./operations.js";
import {
  REAL_PI_MODEL_ID,
  REAL_PI_PROVIDER_ID,
  RealPiSystemFixture
} from "./real-pi-fixture.js";
import { pairMountedNode, waitFor } from "./fixture.js";
import { readerLaunch, withAnnouncement } from "./screen-reader.js";

const GOAL_TITLE = "Mounted collaboration Goal";
const GOAL_OBJECTIVE = "Prove the production Web collaboration lifecycle and durable recovery.";
const WORKER_LABEL = "Mounted worker";
const FIRST_MESSAGE = "Mounted queue message one";
const EDITED_FIRST_MESSAGE = "Mounted queue message one, edited";
const SECOND_MESSAGE = "Mounted queue message two";
const THIRD_MESSAGE = "Mounted queue message three";

const MOUNTED_CHAIN_ENABLED = nonBlankEnvironment("JOKO_BROWSER_EXECUTABLE") !== undefined
  && nonBlankEnvironment("JOKO_MOUNTED_WEB_DIR") !== undefined;
const mountedIt = MOUNTED_CHAIN_ENABLED ? it : it.skip;

describe("mounted Collaboration Goal product chain", () => {
  let fixture: RealPiSystemFixture | undefined;
  let browser: Browser | undefined;

  afterEach(async ({ task }) => {
    if (task.result?.state === "fail") {
      try {
        const page = browser?.contexts()[0]?.pages()[0];
        if (page !== undefined) await captureCollaboration(page, "product-chain-failed", {
          connectionPageVisible: await page.locator(".connection-screen").isVisible(),
          dialogs: await page.getByRole("dialog").count(),
          locale: await page.locator("html").getAttribute("lang") ?? ""
        });
      } catch { console.info("Collaboration failure capture was unavailable."); }
    }
    await browser?.close();
    browser = undefined;
    await fixture?.close({ removeRoot: true });
    fixture = undefined;
  });

  mountedIt("reviews a new task team and recovers a lost Worker receipt without repeating the Lead or an assignment", { timeout: 150_000 }, async () => {
    const node = fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), workspaceTrusted: true, enableInternalServer: true,
      providerResponder: () => ({ kind: "text", text: "TEAM_ASSIGNMENT_SETTLED" })
    });
    const { clients: { collaboration, partner } } = await node.pair("Team setup manager");
    const directory = required((await partner.getPartnerDirectory({})).directory, "team Partner directory");
    const identitySource = "You are the selected Violet test reviewer.";
    const profile = required((await partner.createPartner({
      requestId: "team-setup-identity", expectedDirectoryRevision: directory.revision,
      draft: create(PartnerDraftSchema, { displayName: "Violet", description: "Test reviewer", identitySource,
        avatar: { value: { case: "presetId", value: "mint-crane" } }, templateId: "general", usesDirectoryDefaults: false,
        capabilities: { modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }],
          permissionMode: PermissionMode.AUTO } })
    })).partner, "new task Worker profile");
    const store = node.application.store, targetId = "workspace-real-pi";
    const objective = "Check both project reviews before reporting back.";
    const labels = ["Source reviewer", "Test reviewer"];
    const assignments = ["Review the project sources.", "Propose a test strategy in the empty dialogue."];
    browser = await chromium.launch(readerLaunch(requiredEnvironment("JOKO_BROWSER_EXECUTABLE")));
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await page.goto(node.baseUrl + "/#/tasks/new?target=" + targetId, { waitUntil: "domcontentloaded" });
    await pairMountedNode(page, node, "Team setup Web");
    const composer = page.locator(".new-task-composer");
    await composer.locator(".model-picker-trigger").click();
    await page.getByRole("button", { name: "All models", exact: true }).click();
    await page.getByPlaceholder("Search models and Providers").fill(REAL_PI_MODEL_ID);
    await page.getByRole("option").filter({ hasText: "Joko real Pi E2E model" }).click();
    const editor = page.locator(".new-task-team");
    let dialogueTarget: string | undefined;
    const click = (name: string) => editor.getByRole("button", { name, exact: true }).click();
    const review = async (count: number, total = count) => {
      await click("Review member");
      await editor.locator("summary").filter({ hasText: count + " / " + total + " reviewed" }).waitFor();
    };
    const add = async (index: number) => {
      await click("Add worker");
      await editor.getByLabel("Label", { exact: true }).fill(labels[index]!);
      await editor.getByLabel("Role", { exact: true }).fill("Review");
      await editor.getByLabel("Initial assignment (optional)", { exact: true }).fill(assignments[index]!);
      if (index === 1) {
        await click("Use an empty dialogue");
        await click("Create and trust dialogue workspace");
        const selected = editor.locator("select > option:checked").filter({ hasText: "Team dialogue" });
        await selected.waitFor({ state: "attached" });
        dialogueTarget = required((await selected.getAttribute("value")) ?? undefined, "approved Worker dialogue");
        expect(dialogueTarget).not.toBe(targetId);
        expect(store.getTarget(dialogueTarget).descriptor).toMatchObject({ trusted: true, managed: true, backendId: "pi" });
        expect(store.listSessions({ targetId: dialogueTarget })).toHaveLength(0);
        await editor.getByRole("radio", { name: profile.displayName, exact: true }).check();
        await editor.locator("select > option:checked").filter({ hasText: "Use Partner model" }).waitFor({ state: "attached" });
      }
      await review(index + 1);
    };
    await editor.locator("summary").click();
    await add(0);
    await editor.getByLabel("Template name").fill("Review team");
    await click("Save team template");
    await editor.getByLabel("Team templates").waitFor();
    await click("Remove member");
    await editor.getByLabel("Team templates").selectOption("Review team");
    await click("Apply");
    expect(await editor.getByLabel("Initial assignment (optional)", { exact: true }).inputValue()).toBe("");
    await editor.getByText("Review required", { exact: true }).waitFor();
    await editor.getByLabel("Initial assignment (optional)", { exact: true }).fill(assignments[0]!);
    await review(1);
    await add(1);
    const previousDialogue = required(dialogueTarget, "first approved Worker dialogue");
    const availableTargets = store.listTargets().length;
    await editor.getByLabel("Template name").fill("Mixed projects");
    await click("Save team template");
    await editor.getByLabel("Team templates").selectOption("Mixed projects");
    await click("Apply");
    await click("Replace current team");
    await editor.locator("summary").filter({ hasText: "0 / 2 reviewed" }).waitFor();
    expect(await editor.getByLabel("Follow Lead project").isChecked()).toBe(true);
    await editor.getByLabel("Initial assignment (optional)", { exact: true }).fill(assignments[0]!);
    await review(1, 2);
    await click(labels[1]!);
    expect(await editor.getByLabel("Initial assignment (optional)", { exact: true }).inputValue()).toBe("");
    expect(await editor.getByRole("button", { name: "Review member", exact: true }).isDisabled()).toBe(true);
    await click("Use an empty dialogue");
    await click("Cancel");
    expect(store.listTargets()).toHaveLength(availableTargets);
    await click("Use an empty dialogue");
    await click("Create and trust dialogue workspace");
    const fresh = editor.locator("select > option:checked").filter({ hasText: "Team dialogue" });
    await fresh.waitFor({ state: "attached" });
    dialogueTarget = required((await fresh.getAttribute("value")) ?? undefined, "newly approved dialogue");
    expect(dialogueTarget).not.toBe(previousDialogue);
    expect(dialogueTarget).not.toBe(targetId);
    expect(store.getTarget(dialogueTarget).descriptor).toMatchObject({ trusted: true, managed: true, backendId: "pi" });
    expect(store.listSessions({ targetId: previousDialogue })).toHaveLength(0);
    await editor.getByRole("radio", { name: profile.displayName, exact: true, checked: true }).waitFor();
    await editor.getByLabel("Initial assignment (optional)", { exact: true }).fill(assignments[1]!);
    await review(2);
    expect(store.listCollaborationGoals()).toHaveLength(0);
    expect(store.listSessions({ targetId }).every(item => store.listQueueItems({ sessionId: item.descriptor.id }).length === 0)).toBe(true);
    await captureCollaboration(page, "new-team-reviewed", { members: labels.length, goalCount: 0 });
    await editor.locator("summary").click();
    const deliveries: { workers: number; accepted: number }[] = [];
    await page.route("**/joko.v1.CollaborationService/SendCollaborationWorkerMessage", async route => {
      const [goal] = store.listCollaborationGoals();
      deliveries.push({ workers: goal ? store.listCollaborationWorkers({ goalId: goal.id }).length : 0,
        accepted: goal ? store.listQueueItems({ sessionId: goal.leadSessionId }).filter(item => item.body.text === objective).length : 0 });
      if (deliveries.length !== 1) return route.continue();
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "unavailable", message: "Lost Worker receipt" }) });
    });
    await composer.locator(".composer-rich-editor__content").fill(objective);
    await composer.locator(".send-button").click();
    const [goal] = await waitFor(async () => store.listCollaborationGoals(), goals => goals.length === 1,
      "the reviewed team Goal", 30_000);
    const { id: goalId, leadSessionId: viewerSessionId } = required(goal, "new team Goal");
    const read = () => collaboration.getCollaborationGoal({ goalId, viewerSessionId });
    const partial = await waitFor(read, value => value.tree?.workers.length === 2
      && value.tree.workers.some(worker => worker.label === labels[0] && worker.status === CollaborationWorkerStatus.COMPLETED),
    "the first real Worker assignment after a lost response", 50_000);
    expect(partial.tree?.workers.find(worker => worker.label === labels[1])?.status).toBe(CollaborationWorkerStatus.IDLE);
    expect(deliveries).toEqual([{ workers: 2, accepted: 1 }]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Open collaboration", exact: true }).click();
    const recovery = page.locator(".new-task-team-recovery");
    await recovery.getByText(labels[0] + " · Awaiting receipt", { exact: true }).waitFor();
    await recovery.getByRole("button", { name: "Check receipts and continue" }).click();
    await recovery.waitFor({ state: "hidden" });
    const complete = await waitFor(read, value => value.tree?.workers.length === 2
      && value.tree.workers.every(worker => worker.status === CollaborationWorkerStatus.COMPLETED),
    "the original team to settle after reloading the Lead", 50_000);
    expect(deliveries).toEqual([{ workers: 2, accepted: 1 }, { workers: 2, accepted: 1 }]);
    expect(store.listCollaborationGoals()).toHaveLength(1);
    expect(store.listQueueItems({ sessionId: viewerSessionId }).filter(row => row.body.text === objective)).toHaveLength(1);
    for (const [index, label] of labels.entries()) {
      const worker = required(complete.tree?.workers.find(item => item.label === label), "reviewed team member");
      expect(worker).toMatchObject({ role: "Review", route: { targetId: index ? dialogueTarget : targetId,
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID } });
      if (index === 1) expect(worker.partner).toMatchObject({ id: profile.partnerId, displayName: profile.displayName, profileVersion: profile.profileVersion });
      else expect(worker.partner).toBeUndefined();
      const sessionId = required(worker.sessionId, "team member Session");
      expect(store.listQueueItems({ sessionId }).map(item => item.body.text)).toEqual([assignments[index]]);
    }
    expect(node.providerRequests.some(request => JSON.stringify(request.body).includes(identitySource)
      && JSON.stringify(request.body).includes(assignments[1]!))).toBe(true);
    await captureCollaboration(page, "new-team-recovered", { members: labels.length, deliveries: deliveries.length });
    expect(store.listSessions({ targetId: previousDialogue })).toHaveLength(0);
  });

  mountedIt("selects the original Worker Partner by keyboard and dispatches its saved identity through production Web", { timeout: 120_000 }, async () => {
    const node = fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), workspaceTrusted: true, enableInternalServer: true,
      providerResponder: () => ({ kind: "text", text: "PARTNER_WORKER_SETTLED" })
    });
    const manager = await node.pair("Worker identity manager");
    const { partner, collaboration, operation } = manager.clients;
    const directory = required((await partner.getPartnerDirectory({})).directory, "Partner directory");
    const identitySource = "You are the original Indigo reviewer. Verify the workspace summary.";
    const description = "Reviews the original workspace summary";
    const original = required((await partner.createPartner({
      requestId: "mounted-worker-partner", expectedDirectoryRevision: directory.revision,
      draft: create(PartnerDraftSchema, {
        displayName: "Indigo", description, identitySource, avatar: { value: { case: "presetId", value: "mint-crane" } },
        templateId: "general", usesDirectoryDefaults: false,
        capabilities: { modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }],
          permissionMode: PermissionMode.AUTO }
      })
    })).partner, "original Worker Partner");
    const sessionId = sessionIdFrom(await submit(operation, manager.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Identity lead",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off", permissionMode: PermissionMode.AUTO
    }), "mounted-worker-identity-lead"));
    browser = await chromium.launch(readerLaunch(requiredEnvironment("JOKO_BROWSER_EXECUTABLE")));
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await page.goto(`${node.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    await pairMountedNode(page, node, "Worker identity Web");
    await page.getByRole("button", { name: "Open collaboration", exact: true }).click();
    const panel = page.locator(".collaboration-panel");
    await panel.getByLabel("Goal title").fill(GOAL_TITLE);
    await panel.getByLabel("Objective").fill(GOAL_OBJECTIVE);
    await panel.getByRole("button", { name: "Create Goal", exact: true }).click();
    await panel.locator(".collaboration-panel__create-worker > summary").click();
    const form = panel.locator(".collaboration-panel__create-worker form");
    const picker = form.getByRole("group", { name: "Worker Partner", exact: true });
    const standard = picker.getByRole("radio", { name: "Standard Worker", exact: true });
    const indigo = picker.getByRole("radio", { name: original.displayName, exact: true });
    await picker.locator(".partner-avatar--mint-crane").waitFor({ state: "visible" });
    expect(await standard.isChecked()).toBe(true);
    await withAnnouncement("local standard", ["Standard Worker"], standard);
    await withAnnouncement("local partner", [original.displayName, description], indigo, standard);
    expect(await indigo.isChecked()).toBe(true);
    await page.keyboard.press("ArrowLeft");
    expect(await standard.isChecked()).toBe(true);
    expect(await picker.locator("p").count()).toBe(0);
    await page.keyboard.press("ArrowRight");
    await picker.getByText(description, { exact: true }).waitFor();
    expect(await indigo.evaluate(input => input === document.activeElement
      && getComputedStyle(input.closest("label")!).outlineWidth === "2px")).toBe(true);
    const ax = await page.context().newCDPSession(page);
    const { root } = await ax.send("DOM.getDocument");
    const { nodeId } = await ax.send("DOM.querySelector", { nodeId: root.nodeId, selector: ".worker-identity-picker input:checked" });
    const { nodes: [radio] } = await ax.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
    expect(radio).toMatchObject({ ignored: false, role: { value: "radio" }, name: { value: original.displayName },
      description: { value: description } });
    expect(radio?.properties?.find(property => property.name === "checked")?.value.value).toBe("true");
    await ax.detach();
    await captureCollaboration(page, "worker-partner-keyboard", { partner: original.displayName, description, checked: true });
    await form.getByLabel("Label").fill(WORKER_LABEL);
    await form.getByLabel("Role").fill("Reviewer");
    await form.getByLabel("Initial assignment").fill("Summarize the original workspace.");
    await form.getByRole("button", { name: "Add worker", exact: true }).click();
    await panel.locator(".collaboration-worker").filter({ hasText: WORKER_LABEL }).waitFor();
    const goals = await collaboration.listCollaborationGoals({ sessionId });
    const goalId = required(goals.access.find(row => row.goal?.title === GOAL_TITLE)?.goal?.goalId, "identity Goal");
    const { tree } = await waitFor(() => collaboration.getCollaborationGoal({ goalId, viewerSessionId: sessionId }),
      result => result.tree?.workers.some(worker => worker.status === CollaborationWorkerStatus.COMPLETED) === true,
      "the Partner Worker to finish the original assignment", 60_000);
    expect(tree?.workers).toHaveLength(1);
    expect(tree?.workers[0]).toMatchObject({ label: WORKER_LABEL,
      partner: { id: original.partnerId, displayName: original.displayName, profileVersion: original.profileVersion },
      route: { targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID } });
    expect(node.providerRequests.some(request => JSON.stringify(request.body).includes(identitySource))).toBe(true);
  });

  mountedIt("keeps new Worker preferences separate from the existing Worker's runtime through production Web", { timeout: 120_000 }, async () => {
    const node = fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), workspaceTrusted: true, enableInternalServer: true,
      providerSupportsThinking: true, providerResponder: () => ({ kind: "text", text: "WORKER_RUNTIME_SETTLED" })
    });
    const owner = await node.pair("Worker settings manager");
    const { collaboration, operation } = owner.clients;
    const targetId = "workspace-real-pi";
    const sessionId = sessionIdFrom(await submit(operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
      effortId: "off", permissionMode: PermissionMode.AUTO
    }), "mounted-worker-settings-lead"));
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await page.goto(`${node.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    await pairMountedNode(page, node, "Worker settings Web");
    const open = page.getByRole("button", { name: "Open collaboration", exact: true });
    await open.click();
    const panel = page.locator(".collaboration-panel");
    await panel.getByLabel("Goal title").fill(GOAL_TITLE);
    await panel.getByLabel("Objective").fill(GOAL_OBJECTIVE);
    await panel.getByRole("button", { name: "Create Goal", exact: true }).click();
    const add = panel.locator(".collaboration-panel__create-worker > summary");
    await add.click();
    const form = panel.locator(".collaboration-panel__create-worker form");
    const permission = form.getByLabel("Permission");
    expect(await permission.inputValue()).toBe("default");
    expect(await permission.locator("option:checked").textContent()).toBe("Follow default · Ask");
    await form.getByLabel("Label").fill(WORKER_LABEL);
    await form.getByLabel("Role").fill("Independent reviewer");
    await form.getByLabel("Initial assignment").fill("Summarize your assigned project.");
    await form.getByLabel("Effort").selectOption("low");
    await permission.selectOption("auto");
    await form.getByRole("button", { name: "Add worker", exact: true }).click();
    await panel.locator(".collaboration-panel__worker-header").getByText("Completed", { exact: true }).waitFor();
    const goals = await collaboration.listCollaborationGoals({ sessionId });
    const goalId = required(goals.access.find(row => row.goal?.title === GOAL_TITLE)?.goal?.goalId, "Worker settings Goal");
    const read = async () => (await collaboration.getCollaborationGoal({ goalId, viewerSessionId: sessionId })).tree?.workers;
    const worker = required((await read())?.[0], "original Worker");
    const workerSession = required(worker.sessionId, "original Worker Session");
    expect(worker.route).toMatchObject({ targetId, permissionMode: PermissionMode.AUTO, effort: "low" });
    await panel.getByRole("button", { name: "Change runtime", exact: true }).click();
    const edit = panel.locator(".collaboration-panel__worker-runtime-edit");
    await edit.getByLabel("Effort").selectOption("high");
    await edit.getByRole("button", { name: "Save", exact: true }).click();
    await panel.getByText("Worker runtime updated.", { exact: true }).waitFor();
    expect(await read()).toMatchObject([{ workerId: worker.workerId, sessionId: workerSession,
      route: { targetId, permissionMode: PermissionMode.AUTO, effort: "high" } }]);
    // Runtime controls keep a separate effective profile. Changing effort
    // on a live Pi worker must not rewrite the durable creation baseline.
    expect(node.application.store.getSession(workerSession).descriptor).toMatchObject({ targetId, permissionMode: "auto", effort: "low" });
    const message = "Apply the new effort to the same project.";
    await panel.getByLabel("Message worker").fill(message);
    await panel.getByRole("button", { name: "Send", exact: true }).click();
    await waitFor(read, workers => workers?.[0]?.status === CollaborationWorkerStatus.COMPLETED
      && node.providerRequests.some(request => JSON.stringify(request.body).includes(message)), "the same Worker's next dispatch", 60_000);
    expect(node.application.sessionHost.getSessionRuntimeControl(workerSession).effective).toMatchObject({
      backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effort: "high"
    });
    expect(node.application.store.getSession(workerSession).descriptor).toMatchObject({ targetId, permissionMode: "auto", effort: "low" });
    expect(node.application.sessionHost.getSessionRuntimeControl(sessionId).effective?.effort).toBe("off");
    expect(node.application.store.getSession(sessionId).descriptor.effort).toBe("off");
    await panel.getByRole("button", { name: "Close", exact: true }).click();
    await open.click();
    await add.click();
    expect(await form.getByLabel("Role").inputValue()).toBe("Independent reviewer");
    expect(await form.getByLabel("Effort").inputValue()).toBe("low");
    expect(await permission.inputValue()).toBe("auto");
    expect(await form.getByLabel("Label").inputValue()).toBe("");
    expect(await form.getByLabel("Initial assignment").inputValue()).toBe("");
  });

  mountedIt("keeps a withdrawn Worker group visible without assigning its same-name replacement through production Web", { timeout: 120_000 }, async () => {
    const node = fixture = await RealPiSystemFixture.start({
      webDirectory: requiredEnvironment("JOKO_MOUNTED_WEB_DIR"), workspaceTrusted: true, enableInternalServer: true
    });
    const owner = await node.pair("Worker group manager");
    const { collaboration, operation } = owner.clients;
    const targetId = "workspace-real-pi";
    const sessionId = sessionIdFrom(await submit(operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    }), "mounted-worker-group-lead"));
    const models = node.application.providerGroups!.taskModels;
    const source = required(models.list().sources.find(item => item.available && item.source?.backendId === "pi"
      && item.source.providerId === REAL_PI_PROVIDER_ID && item.source.modelId === REAL_PI_MODEL_ID)?.source, "Worker group source");
    const save = (groupId: string) => models.save(models.list().config?.revision ?? 0n, [create(TaskModelGroupSchema, {
      groupId, name: "Review group", strategy: TaskModelGroupStrategy.ORDERED, candidates: [{ source }]
    })]);
    save("review-original");
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await page.goto(node.baseUrl + "/#/tasks/" + encodeURIComponent(sessionId));
    await pairMountedNode(page, node, "Worker group Web");
    const open = page.getByRole("button", { name: "Open collaboration", exact: true });
    const panel = page.locator(".collaboration-panel");
    await open.click();
    await panel.getByLabel("Goal title").fill(GOAL_TITLE);
    await panel.getByLabel("Objective").fill(GOAL_OBJECTIVE);
    await panel.getByRole("button", { name: "Create Goal", exact: true }).click();
    const add = panel.locator(".collaboration-panel__create-worker > summary");
    const form = panel.locator(".collaboration-panel__create-worker form");
    const group = form.getByLabel("Model groups");
    const createWorker = form.getByRole("button", { name: "Add worker", exact: true });
    await add.click();
    await form.getByLabel("Label").fill("First reviewer");
    await form.getByLabel("Role").fill("Read changes");
    const review = page.getByRole("option", { name: "Review group", exact: true });
    await group.click();
    await review.click();
    await createWorker.click();
    await expect.poll(() => form.getByLabel("Label").inputValue(), { timeout: 30_000 }).toBe("");
    const access = await collaboration.listCollaborationGoals({ sessionId });
    const goalId = required(access.access.find(row => row.goal?.title === GOAL_TITLE)?.goal?.goalId, "Worker group Goal");
    const workers = async () => (await collaboration.getCollaborationGoal({ goalId, viewerSessionId: sessionId })).tree?.workers;
    const first = required((await workers())?.[0]?.sessionId, "original Worker");
    expect(models.binding(first)).toMatchObject({ groupId: "review-original", rotationCommitted: false });
    await panel.getByRole("button", { name: "Close", exact: true }).click();
    save("review-replacement");
    await open.click();
    await add.click();
    expect(await form.getByLabel("Role").inputValue()).toBe("Read changes");
    await form.getByLabel("Label").fill("Second reviewer");
    await group.click();
    await review.waitFor();
    expect(await page.getByRole("option", { name: "review-original", exact: true }).getAttribute("aria-selected")).toBe("true");
    expect(await review.getAttribute("aria-selected")).toBe("false");
    expect(await createWorker.isDisabled()).toBe(true);
    expect(await workers()).toHaveLength(1);
    await review.click();
    await createWorker.click();
    await expect.poll(() => form.getByLabel("Label").inputValue(), { timeout: 30_000 }).toBe("");
    const after = await workers();
    expect(after).toHaveLength(2);
    expect(after?.find(worker => worker.sessionId === first)?.route?.taskModelGroupId).toBe("review-original");
    const second = required(after?.find(worker => worker.sessionId !== first)?.sessionId, "new Worker");
    expect(models.binding(second)).toMatchObject({ groupId: "review-replacement", rotationCommitted: false });
    expect(node.providerRequests).toHaveLength(0);
  });

  mountedIt("drives Queue editing, responsive focus, locale, lifecycle confirmation, and restart recovery through production Web", { timeout: 180_000 }, async (context) => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const webDirectory = requiredEnvironment("JOKO_MOUNTED_WEB_DIR");
    fixture = await RealPiSystemFixture.start({
      webDirectory,
      keepRoot: true,
      enableInternalServer: true,
      providerResponder: ({ requestNumber }) => ({
        kind: "text",
        text: `MOUNTED_COLLABORATION_SETTLED_${requestNumber}`
      })
    });
    const rootDirectory = fixture.rootDirectory;
    const port = Number(new URL(fixture.baseUrl).port);
    const internalPort = fixture.application.config.internalPort;
    const paired = await fixture.pair("Mounted collaboration manager");
    const leadSessionId = sessionIdFrom(await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: "Mounted collaboration lead",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off",
        permissionMode: PermissionMode.AUTO
      }),
      "mounted-collaboration-lead"
    ));

    const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Mounted collaboration Web" });
    if (challenge.challenge === undefined) throw new Error("Mounted collaboration Web pairing returned no challenge.");
    const pairingCode = fixture.pairingCode(challenge.challenge.challengeId);
    const taskUrl = `${fixture.baseUrl}/#/tasks/${encodeURIComponent(leadSessionId)}`;

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    let generationBeforeRestart: bigint | undefined;
    let usagePhase = "initial", usageWindowStart = 0;
    const permittedUsageErrors: string[] = [];
    const { errors: browserErrors, settle: settleBrowserErrors, pauseUsageCapture, resumeUsageCapture, usageDiagnostics } = await observeBrowserErrors(
      page, new URL("/joko.v1.ProviderGroupService/GetTaskProviderGroupUsage", fixture.baseUrl).href, stale => {
        if (generationBeforeRestart === undefined || stale.sessionId !== leadSessionId
          || stale.generation <= 0n || stale.generation !== generationBeforeRestart || fixture === undefined) return false;
        const current = BigInt(fixture.application.store.getSession(leadSessionId).descriptor.binding.generation);
        if (stale.generation >= current) return false;
        permittedUsageErrors.push(stale.responseError, stale.consoleError);
        return true;
      }, usage => ({
        sessionMatchesOriginal: usage.sessionId === leadSessionId,
        generationPositive: usage.generation > 0n,
        vsOriginal: generationRelation(usage.generation, generationBeforeRestart),
        vsCurrent: generationRelation(usage.generation, fixture === undefined ? undefined
          : BigInt(fixture.application.store.getSession(leadSessionId).descriptor.binding.generation))
      }), () => usagePhase);
    context.onTestFailed(() => console.error("[collaboration-usage-classification]", JSON.stringify({
      phase: usagePhase, windowStartResponseCount: usageWindowStart, browserErrorCount: browserErrors.length,
      permittedErrorCount: permittedUsageErrors.length, ...usageDiagnostics()
    })));
    await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(pairingCode);
    await page.getByLabel("Device name").fill("Mounted collaboration Web");
    await page.locator("form.pair-form button[type=submit]").click();

    const collaborationTrigger = page.getByRole("button", { name: "Open collaboration", exact: true });
    await collaborationTrigger.waitFor({ state: "visible", timeout: 30_000 });
    usagePhase = "initial-drain";
    await pauseUsageCapture();
    await settleBrowserErrors();
    browserErrors.splice(0);
    const project = required((await paired.clients.workspace.getWorkspace({
      workspaceId: "workspace-real-pi"
    })).workspace, "mounted worker project");
    expect(project).toMatchObject({
      workspaceId: "workspace-real-pi",
      targetId: "workspace-real-pi",
      serverPathDisplay: fixture.workspaceDirectory,
      trusted: false
    });
    await page.locator(".sidebar__utility").getByRole("button", { name: /^Projects(?:\s*\d+)?$/u }).click();
    const projectCard = page.locator(".project-card").filter({
      has: page.getByRole("heading", { name: project.displayName, exact: true })
    });
    await projectCard.getByText(project.serverPathDisplay, { exact: true }).waitFor({ state: "visible" });
    expect(await projectCard.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await projectCard.getByRole("button", { name: "Review trust", exact: true }).click();
    const trustDialog = page.getByRole("dialog", { name: "Trust this workspace?", exact: true });
    await trustDialog.getByText(project.serverPathDisplay, { exact: true }).waitFor({ state: "visible" });
    await trustDialog.getByRole("button", { name: "Trust workspace", exact: true }).click();
    try {
      await projectCard.getByRole("button", { name: "Revoke trust", exact: true }).waitFor({ state: "visible" });
    } catch (cause) {
      const current = (await paired.clients.workspace.getWorkspace({ workspaceId: project.workspaceId })).workspace;
      throw new Error(`The project card did not show the trust change. ${JSON.stringify({
        serverTrusted: current?.trusted, dialogOpen: await trustDialog.isVisible(),
        reviewVisible: await projectCard.getByRole("button", { name: "Review trust", exact: true }).isVisible()
      })}`, { cause });
    }
    expect((await paired.clients.workspace.getWorkspace({ workspaceId: project.workspaceId })).workspace).toMatchObject({
      workspaceId: project.workspaceId,
      targetId: project.targetId,
      serverPathDisplay: project.serverPathDisplay,
      trusted: true
    });
    await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
    await collaborationTrigger.waitFor({ state: "visible", timeout: 30_000 });
    usagePhase = "active";
    await resumeUsageCapture();
    await collaborationTrigger.click();
    let panel = page.locator(".collaboration-panel");
    await panel.waitFor({ state: "visible" });
    await waitFor(
      () => panel.evaluate((node) => node.ownerDocument.activeElement === node),
      (focused) => focused,
      "the collaboration panel focus"
    );
    await panel.press("Escape");
    await panel.waitFor({ state: "hidden" });
    expect(await collaborationTrigger.evaluate((node) => node.ownerDocument.activeElement === node)).toBe(true);
    await collaborationTrigger.press("Enter");
    panel = page.locator(".collaboration-panel");
    await panel.waitFor({ state: "visible" });

    await panel.getByLabel("Goal title").fill(GOAL_TITLE);
    await panel.getByLabel("Objective").fill(GOAL_OBJECTIVE);
    await panel.getByLabel("Worker limit").fill("4");
    await panel.getByRole("button", { name: "Create Goal", exact: true }).click();
    await panel.getByText(GOAL_TITLE, { exact: true }).waitFor({ state: "visible", timeout: 30_000 });

    const listed = await waitFor(
      () => paired.clients.collaboration.listCollaborationGoals({ sessionId: leadSessionId, includeArchived: true }),
      (value) => value.access.some((entry) => entry.goal?.title === GOAL_TITLE),
      "the Goal created through production Web"
    );
    const goalId = required(
      listed.access.find((entry) => entry.goal?.title === GOAL_TITLE)?.goal?.goalId,
      "mounted Goal ID"
    );

    await panel.locator(".collaboration-panel__create-worker > summary").click();
    const workerForm = panel.locator(".collaboration-panel__create-worker form");
    await workerForm.getByLabel("Label").fill(WORKER_LABEL);
    await workerForm.getByLabel("Role").fill("Browser verifier");
    await workerForm.getByLabel("Initial assignment").fill("Return one deterministic mounted-browser result.");
    await workerForm.getByLabel("Permission").selectOption("auto");
    await workerForm.getByRole("button", { name: "Add worker", exact: true }).click();
    await panel.locator(".collaboration-worker").filter({ hasText: WORKER_LABEL }).waitFor({ state: "visible", timeout: 30_000 });

    let tree = required((await waitFor(
      () => paired.clients.collaboration.getCollaborationGoal({ goalId, viewerSessionId: leadSessionId }),
      (value) => value.tree?.workers.some((worker) => worker.label === WORKER_LABEL
        && worker.status === CollaborationWorkerStatus.COMPLETED) === true,
      "the worker created through production Web to settle",
      60_000
    )).tree, "settled mounted collaboration tree");
    const mountedWorker = required(tree.workers.find((worker) => worker.label === WORKER_LABEL), "mounted worker");
    expect(mountedWorker).toMatchObject({
      route: { targetId: project.targetId },
      workspace: { workingDirectory: project.serverPathDisplay }
    });
    // The initial assignment must settle in the actual Web projection too.
    // A backend-only read can otherwise race the next poll and submit stale CAS.
    await panel.locator(".collaboration-panel__worker-header").getByText("Completed", { exact: true })
      .waitFor({ state: "visible", timeout: 30_000 });
    const workerSessionId = required(mountedWorker.sessionId, "mounted worker Session");
    const queueControl = required(
      (await paired.clients.queue.getQueueControl({ sessionId: workerSessionId })).queueControl,
      "mounted worker Queue control"
    );
    await submit(
      paired.clients.operation,
      paired.connectionId,
      pauseQueueMutation(queueControl, "Hold mounted collaboration messages for Web Queue editing"),
      "mounted-collaboration-pause"
    );

    for (const message of [FIRST_MESSAGE, SECOND_MESSAGE, THIRD_MESSAGE]) {
      await panel.getByLabel("Message worker").fill(message);
      await panel.getByRole("button", { name: "Send", exact: true }).click();
      try {
        await panel.locator(".collaboration-queue-item").filter({ hasText: message }).waitFor({ state: "visible", timeout: 30_000 });
      } catch (error) {
        const diagnosticTree = await paired.clients.collaboration.getCollaborationGoal({
          goalId,
          viewerSessionId: leadSessionId
        });
        throw new Error(`${error instanceof Error ? error.message : String(error)} Diagnostics: ${JSON.stringify({
          panel: (await panel.innerText()).slice(-8_000),
          tree: diagnosticTree,
          queueControl: await paired.clients.queue.getQueueControl({ sessionId: workerSessionId }),
          operations: fixture.application.store.listOperations().slice(-12).map((operation) => ({
            kind: operation.kind,
            status: operation.status,
            error: operation.error
          }))
        }, bigintJson)}`, { cause: error });
      }
    }

    let firstCard = panel.locator(".collaboration-queue-item").filter({ hasText: FIRST_MESSAGE });
    await firstCard.getByRole("button", { name: "Edit queued message", exact: true }).click();
    await firstCard.locator("textarea").fill(EDITED_FIRST_MESSAGE);
    await firstCard.getByRole("button", { name: "Save", exact: true }).click();
    firstCard = panel.locator(".collaboration-queue-item").filter({ hasText: EDITED_FIRST_MESSAGE });
    await firstCard.waitFor({ state: "visible" });
    const secondCard = panel.locator(".collaboration-queue-item").filter({ hasText: SECOND_MESSAGE });
    await firstCard.getByLabel("Select queued message").check();
    await secondCard.getByLabel("Select queued message").check();
    await panel.getByRole("button", { name: "Merge selected", exact: true }).click();
    await waitFor(
      () => panel.locator(".collaboration-queue-item").count(),
      (count) => count === 2,
      "the merged Queue card count"
    );
    await panel.getByText(`${EDITED_FIRST_MESSAGE}\n\n${SECOND_MESSAGE}`, { exact: true }).waitFor({ state: "visible" });
    const thirdCard = panel.locator(".collaboration-queue-item").filter({ hasText: THIRD_MESSAGE });
    await thirdCard.getByRole("button", { name: "Cancel queued message", exact: true }).click();
    await thirdCard.waitFor({ state: "hidden" });

    tree = required((await paired.clients.collaboration.getCollaborationGoal({
      goalId,
      viewerSessionId: leadSessionId
    })).tree, "mounted Queue tree");
    expect(tree.queue).toEqual(expect.arrayContaining([
      expect.objectContaining({
        dispatch: expect.objectContaining({
          message: `${EDITED_FIRST_MESSAGE}\n\n${SECOND_MESSAGE}`,
          status: CollaborationDispatchStatus.QUEUED
        })
      }),
      expect.objectContaining({
        dispatch: expect.objectContaining({ status: CollaborationDispatchStatus.MERGED })
      }),
      expect.objectContaining({
        dispatch: expect.objectContaining({ status: CollaborationDispatchStatus.CANCELLED })
      })
    ]));
    expect(await overflow(page)).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 390, height: 844 });
    await panel.getByText(WORKER_LABEL, { exact: true }).first().waitFor({ state: "visible" });
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${fixture.baseUrl}/#/settings/general`);
    await page.getByLabel("Language", { exact: true }).click();
    await page.getByRole("option", { name: "简体中文", exact: true }).click();
    await waitFor(
      () => page.evaluate(() => document.documentElement.lang),
      (locale) => locale === "zh-CN",
      "the persisted Chinese locale"
    );
    await page.goto(taskUrl);
    const chineseTrigger = page.getByRole("button", { name: "打开协作面板", exact: true });
    await chineseTrigger.waitFor({ state: "visible", timeout: 30_000 });
    await chineseTrigger.click();
    panel = page.locator(".collaboration-panel");
    await panel.getByText(GOAL_TITLE, { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("zh-CN");
    expect(await panel.locator(".collaboration-panel__goal-copy > small").textContent()).toContain("年");

    await panel.getByRole("button", { name: "停止 Goal", exact: true }).click();
    const stopDialog = page.getByRole("dialog", { name: "停止这个 Goal？" });
    await stopDialog.waitFor({ state: "visible" });
    await stopDialog.getByRole("button", { name: "取消", exact: true }).click();
    expect(required((await paired.clients.collaboration.getCollaborationGoal({
      goalId,
      viewerSessionId: leadSessionId
    })).tree, "Goal after cancelled stop").goal?.status).toBe(CollaborationGoalStatus.ACTIVE);

    await panel.getByRole("button", { name: "停止 Goal", exact: true }).click();
    await page.getByRole("dialog", { name: "停止这个 Goal？" })
      .getByRole("button", { name: "停止 Goal 与全部 Worker", exact: true }).click();
    tree = required((await waitFor(
      () => paired.clients.collaboration.getCollaborationGoal({ goalId, viewerSessionId: leadSessionId }),
      (value) => value.tree?.goal?.status === CollaborationGoalStatus.STOPPED
        && value.tree.workers.every((worker) => worker.status === CollaborationWorkerStatus.ARCHIVED && worker.runtimeReleased),
      "the confirmed Goal stop to archive every worker",
      30_000
    )).tree, "stopped mounted Goal tree");
    await panel.getByRole("button", { name: "归档 Goal", exact: true }).click();
    await panel.getByText("开始新的 Goal", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });

    const authKey = paired.authKey;
    generationBeforeRestart = BigInt(fixture.application.store.getSession(leadSessionId).descriptor.binding.generation);
    usagePhase = "before-restart-drain";
    await pauseUsageCapture();
    await settleBrowserErrors();
    usagePhase = "service-stop";
    await fixture.close({ removeRoot: false });
    fixture = undefined;
    fixture = await RealPiSystemFixture.start({
      rootDirectory,
      webDirectory,
      port,
      internalPort,
      enableInternalServer: true,
      providerResponder: ({ requestNumber }) => ({
        kind: "text",
        text: `MOUNTED_COLLABORATION_RESTARTED_${requestNumber}`
      })
    });
    const restarted = fixture.clients(authKey);
    expect((await restarted.workspace.getWorkspace({ workspaceId: project.workspaceId })).workspace).toMatchObject({
      workspaceId: project.workspaceId,
      targetId: project.targetId,
      serverPathDisplay: project.serverPathDisplay,
      trusted: true
    });
    tree = required((await restarted.collaboration.getCollaborationGoal({
      goalId,
      viewerSessionId: leadSessionId
    })).tree, "restarted mounted Goal tree");
    expect(tree.goal?.status).toBe(CollaborationGoalStatus.ARCHIVED);
    expect(tree.workers).toEqual([
      expect.objectContaining({ status: CollaborationWorkerStatus.ARCHIVED, runtimeReleased: true })
    ]);
    expect(tree.queue).toEqual(expect.arrayContaining([
      expect.objectContaining({ dispatch: expect.objectContaining({ message: `${EDITED_FIRST_MESSAGE}\n\n${SECOND_MESSAGE}` }) })
    ]));

    usagePhase = "reconnect-document";
    // Neither retiring document should acquire a new capture before reload.
    await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
    const restartedDocument = await page.reload({ waitUntil: "domcontentloaded" });
    expect(restartedDocument?.ok()).toBe(true);
    usagePhase = "reconnect-ready";
    await resumeUsageCapture();
    // Automatic entry was not enabled. Reopen the exact saved node from a
    // fresh document before verifying the archived Goal and durable queue.
    await page.locator(".connection-tabs > button").nth(1).click();
    await page.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl })
      .getByRole("button", { name: /^(?:Connect|连接)$/u }).click();
    await page.getByRole("button", { name: "打开协作面板", exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    usagePhase = "reconnect-drain";
    await pauseUsageCapture();
    await settleBrowserErrors();
    browserErrors.splice(0);
    permittedUsageErrors.splice(0);
    usageWindowStart = usageDiagnostics().responses400;
    usagePhase = "restarted-goal";
    await resumeUsageCapture();
    await page.getByRole("button", { name: "打开协作面板", exact: true }).click();
    panel = page.locator(".collaboration-panel");
    await panel.getByText(GOAL_TITLE, { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    await panel.getByText("开始新的 Goal", { exact: true }).waitFor({ state: "visible" });
    expect(await panel.getByLabel("Goal").locator("option").allTextContents()).toEqual([
      expect.stringContaining("已归档")
    ]);
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    usagePhase = "final-drain";
    await pauseUsageCapture();
    await settleBrowserErrors();
    expect(permittedUsageErrors.length).toBeLessThanOrEqual(2);
    expect(browserErrors.toSorted()).toEqual(permittedUsageErrors.toSorted());
    await captureCollaboration(page, "restarted-goal", {
      locale: await page.evaluate(() => document.documentElement.lang),
      goalArchived: tree.goal?.status === CollaborationGoalStatus.ARCHIVED,
      allWorkersReleased: tree.workers.every(worker => worker.runtimeReleased),
      browserErrors: browserErrors.length,
      staleUsageReads: permittedUsageErrors.length / 2
    });
  });
});

type GenerationRelation = "unavailable" | "before" | "same" | "after";
type UsageRelations = { readonly sessionMatchesOriginal: boolean; readonly generationPositive: boolean;
  readonly vsOriginal: GenerationRelation; readonly vsCurrent: GenerationRelation };
type UsageFailure = { readonly capturePhase: string; readonly bodyState: string; readonly bodyBytes?: number;
  readonly codeMatches: boolean; readonly messageMatches: boolean };
type UsageReceipt = { readonly sequence: number; readonly capturePhase: string; readonly responsePhase: string;
  readonly bodyState: string; readonly bodyBytes?: number; readonly codeMatches: boolean; readonly messageMatches: boolean;
  requestProto: boolean; requestDecoded: boolean; relations?: UsageRelations; admitted: boolean; classification: string };
type UsageTransportFailure = { readonly capturePhase: string; readonly failurePhase: string;
  readonly stage: "fetch" | "fulfill"; readonly status?: number; readonly pageClosed: boolean;
  readonly requestAborted: boolean; readonly documentLoadRelation: "later-load-observed" | "same-observed-load";
  readonly interceptionUnavailable: boolean; readonly routeAlreadyHandled: boolean; readonly targetClosed: boolean;
  readonly connectionRefused: boolean; readonly connectionReset: boolean };

function generationRelation(value: bigint, expected: bigint | undefined): GenerationRelation {
  return expected === undefined ? "unavailable" : value < expected ? "before" : value === expected ? "same" : "after";
}

async function observeBrowserErrors(page: Page, usageUrl: string, onStaleUsage: (stale: {
  readonly sessionId: string; readonly generation: bigint; readonly responseError: string; readonly consoleError: string;
}) => boolean, describeUsage: (usage: { readonly sessionId: string; readonly generation: bigint }) => UsageRelations,
  phase: () => string
): Promise<{ readonly errors: string[]; readonly settle: () => Promise<void>;
  readonly pauseUsageCapture: () => Promise<void>; readonly resumeUsageCapture: () => Promise<void>;
  readonly usageDiagnostics: () => { captures: number; activeCaptures: number; responses400: number;
    receipts: readonly UsageReceipt[]; transportFailures: readonly UsageTransportFailure[] } }> {
  const errors: string[] = [];
  const pending = new Set<Promise<void>>();
  const capturePending = new Set<Promise<void>>();
  const usageFailures = new WeakMap<Request, UsageFailure>();
  const receipts: UsageReceipt[] = [];
  const transportFailures: UsageTransportFailure[] = [];
  let capturing = false, captures = 0, responses400 = 0, documentLoads = 0;
  page.on("domcontentloaded", () => { documentLoads++; });
  const captureUsage = async (route: Route): Promise<void> => {
    if (!capturing) { await route.continue(); return; }
    const capturePhase = phase(), captureDocumentLoad = documentLoads;
    let stage: "fetch" | "fulfill" = "fetch", status: number | undefined;
    const capture = (async () => {
      captures++;
      try {
        // Own this exact read-only response before document retirement can
        // evict Chromium's body. Unknown bodies remain classification failures.
        const response = await route.fetch({ maxRetries: 0, maxRedirects: 0, timeout: 30_000 });
        status = response.status();
        if (response.status() === 400) {
          let bodyState = "unavailable", bodyBytes: number | undefined, codeMatches = false, messageMatches = false;
          try {
            const bytes = await response.body();
            bodyBytes = bytes.length;
            bodyState = "oversized";
            if (bytes.length <= 64 * 1024) {
              bodyState = "invalid-json";
              const failure = JSON.parse(bytes.toString("utf8")) as { code?: unknown; message?: unknown } | null;
              bodyState = "retained";
              codeMatches = failure?.code === "failed_precondition";
              messageMatches = failure?.message === "The original task generation is no longer current.";
            }
          } catch { /* Preserve the real response; no unknown refusal is admitted. */ }
          usageFailures.set(route.request(), { capturePhase, bodyState, bodyBytes, codeMatches, messageMatches });
        }
        stage = "fulfill";
        await route.fulfill({ response });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const pageClosed = page.isClosed(), requestAborted = route.request().failure()?.errorText === "net::ERR_ABORTED";
        if (transportFailures.length === 16) transportFailures.shift();
        transportFailures.push({ capturePhase, failurePhase: phase(), stage, status, pageClosed, requestAborted,
          // Report only the observed load relationship, never infer ownership
          // from a URL, a shared Frame, or the absence of a completed load.
          documentLoadRelation: documentLoads > captureDocumentLoad ? "later-load-observed" : "same-observed-load",
          interceptionUnavailable: /invalid interception\s*id/iu.test(message),
          routeAlreadyHandled: message.includes("Route is already handled"),
          targetClosed: message.includes("Target page, context or browser has been closed"),
          connectionRefused: message.includes("ECONNREFUSED"), connectionReset: message.includes("ECONNRESET") });
        if (!pageClosed && !requestAborted) {
          errors.push("requestfailed:GetTaskProviderGroupUsage:capture_transport_unavailable");
        }
        await route.abort("failed").catch(() => undefined);
      }
    })();
    capturePending.add(capture);
    try { await capture; } finally { capturePending.delete(capture); }
  };
  const pauseUsageCapture = async (): Promise<void> => {
    const wasCapturing = capturing;
    capturing = false;
    // Removing the interceptor forwards its in-flight routes in Playwright
    // 1.60. Complete each owned fulfill before releasing that interceptor.
    await Promise.all([...capturePending]);
    if (wasCapturing) await page.unroute(usageUrl, captureUsage);
  };
  const resumeUsageCapture = async (): Promise<void> => {
    if (!capturing) {
      capturing = true;
      await page.route(usageUrl, captureUsage);
    }
  };
  page.on("pageerror", (error) => errors.push(`pageerror:${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") {
      const location = message.location();
      errors.push(`console:${message.text()}:${location.url}:${location.lineNumber}`);
    }
  });
  page.on("response", (response) => {
    if (response.status() < 400) return;
    const responseError = `response:${response.status()}:${response.url()}`;
    errors.push(responseError);
    const url = new URL(response.url());
    if (response.status() !== 400 || url.pathname !== "/joko.v1.ProviderGroupService/GetTaskProviderGroupUsage") return;
    const request = response.request(), failure = usageFailures.get(request);
    const receipt: UsageReceipt = { sequence: ++responses400, capturePhase: failure?.capturePhase ?? "uncaptured",
      responsePhase: phase(), bodyState: failure?.bodyState ?? "unretained", bodyBytes: failure?.bodyBytes,
      codeMatches: failure?.codeMatches === true, messageMatches: failure?.messageMatches === true,
      requestProto: false, requestDecoded: false, admitted: false, classification: "unclassified" };
    // Only the unchanged literal refusal and original submitted generation may
    // be admitted. Diagnostics expose relationships, never identities or bytes.
    const observation = (async () => {
      try {
        const bytes = request.postDataBuffer();
        receipt.requestProto = request.headers()["content-type"]?.startsWith("application/proto") === true;
        if (!receipt.requestProto || bytes === null || bytes.length > 64 * 1024) { receipt.classification = "invalid-request"; return; }
        const usage = fromBinary(GetTaskProviderGroupUsageRequestSchema, bytes);
        receipt.requestDecoded = true;
        receipt.relations = describeUsage(usage);
        if (!receipt.codeMatches || !receipt.messageMatches) { receipt.classification = "failure-unmatched"; return; }
        receipt.admitted = onStaleUsage({ sessionId: usage.sessionId, generation: usage.generation, responseError,
          consoleError: `console:Failed to load resource: the server responded with a status of 400 (Bad Request):${response.url()}:0` });
        receipt.classification = receipt.admitted ? "admitted" : "owner-unmatched";
      } catch { receipt.classification = receipt.requestDecoded ? "owner-unavailable" : "invalid-request"; }
      finally { if (receipts.length === 16) receipts.shift(); receipts.push(receipt); }
    })();
    pending.add(observation);
    void observation.finally(() => pending.delete(observation));
  });
  await resumeUsageCapture();
  return { errors, pauseUsageCapture, resumeUsageCapture,
    settle: async () => { await Promise.all([...pending]); },
    usageDiagnostics: () => ({ captures, activeCaptures: capturePending.size, responses400,
      receipts: receipts.map(receipt => ({ ...receipt })), transportFailures: transportFailures.map(failure => ({ ...failure })) }) };
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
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
  return required(nonBlankEnvironment(name), `${name} for the mounted Collaboration Goal E3`);
}

function bigintJson(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}
