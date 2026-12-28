import { randomUUID } from "node:crypto";
import { mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { operationBodyHash, readWorkerWorkspaceBinding } from "@joko/store";
import { NodeDevicePeerAgentExecutor, runNodeDevicePeerAgentRoute, type DevicePeerNativeAgentPort } from "@joko/device-peer";
import { startServiceDevicePeerAgent } from "@joko/orchestrator";
import { makeWindowsDirectoryPrivate, writePrivateFixture } from "@joko/testkit";
import { chromium, type Browser, type Locator } from "playwright-core";
import { expect, it, vi } from "vitest";
import { captureCollaboration } from "./collaboration-evidence.js";
import type { PairedClient } from "./connect-clients.js";
import { pairMountedNode, reconnectSavedMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { createSessionMutation, pauseQueueMutation, queueRunIdFrom, resolvePermissionMutation, resumeQueueMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, REAL_PI_RESPONSE_TEXT, RealPiSystemFixture } from "./real-pi-fixture.js";
import { startPairedWorkerService } from "./paired-worker-service-process.js";
import { createDispatchPhone, pairWorkerPhone } from "./paired-worker-mobile.js";
import { readerLaunch, withAnnouncement } from "./screen-reader.js";

async function mutate(actor: PairedClient, payload: MessageInitShape<typeof contract.OperationMutationSchema>["payload"]) {
  const operation = await submit(actor.clients.operation, actor.connectionId, create(contract.OperationMutationSchema, { payload }));
  expect(operation.state, operation.error?.message).toBe(contract.OperationState.SUCCEEDED);
}

function holdReceipt() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const targetId = "workspace-real-pi";
const model = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID };
const reportTool = "mcp__joko_collaboration__send_to_lead";

async function allowPeer(owner: PairedClient, peer: PairedClient) {
  await mutate(owner, { case: "setDeviceControlTargetEnabled", value: { targetDeviceId: peer.deviceId, enabled: true } });
  await mutate(peer, { case: "setDeviceRemoteControlEnabled", value: { enabled: true } });
  await mutate(peer, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: owner.deviceId, allowed: true } });
}

async function allowWorkerModel(operator: PairedClient) {
  const settings = operator.clients.hostedAgent;
  let revision = (await settings.getHostedAgentSettings({})).settings!.revision;
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "remoteControl", value: { enabled: true } } })).settings!.revision;
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "provider", value: { ...model, enabled: true } } })).settings!.revision;
  await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "modelAccess", value: { ...model, access: { modelIds: [REAL_PI_MODEL_ID] } } } });
}

async function startDispatchPeer(lead: RealPiSystemFixture, execution: RealPiSystemFixture, peer: PairedClient) {
  const directory = join(await realpath(execution.rootDirectory), "dispatch-peer");
  await mkdir(directory, { mode: 0o700 });
  if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
  const credentialPath = join(directory, "credential");
  await writePrivateFixture(credentialPath, peer.authKey);
  return startServiceDevicePeerAgent(execution.application, { controllerOrigin: lead.baseUrl, controllerServerId: lead.application.serverId,
    connectionId: peer.connectionId, deviceId: peer.deviceId, stateDirectory: directory, credentialPath });
}

it.runIf(process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR)(
  "announces the paired execution computer and dispatches its original Partner through production Web", { timeout: 150_000 }, async () => {
    const lead = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, webDirectory: process.env.JOKO_MOUNTED_WEB_DIR! });
    let execution: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined, browser: Browser | undefined;
    try {
      const host = execution = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, corsOrigins: [lead.baseUrl],
        providerResponder: () => ({ kind: "text", text: "REMOTE_REVIEW_COMPLETE" }) });
      const owner = await lead.pair("Review lead", contract.DeviceKind.DESKTOP);
      const computer = "Review computer", browserName = "Review Web";
      const peer = await lead.pair(computer, contract.DeviceKind.SERVICE);
      const operator = await host.pair("Execution owner", contract.DeviceKind.DESKTOP);
      await allowPeer(owner, peer);
      await allowWorkerModel(operator);
      const partners = operator.clients.partner;
      const directory = (await partners.getPartnerDirectory({})).directory!;
      const identitySource = "You are the original remote editor. Review the release with the execution team.";
      const description = "Reviews the release";
      const original = (await partners.createPartner({
        requestId: "paired-worker-partner", expectedDirectoryRevision: directory.revision,
        draft: create(contract.PartnerDraftSchema, { displayName: "Amber", description, identitySource,
          avatar: { value: { case: "presetId", value: "mint-crane" } }, templateId: "general", usesDirectoryDefaults: false,
          capabilities: { modelChain: [{ ...model, modelId: REAL_PI_MODEL_ID }], permissionMode: contract.PermissionMode.AUTO } })
      })).partner!;
      agent = await startDispatchPeer(lead, host, peer);
      const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
        ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Release lead", permissionMode: contract.PermissionMode.AUTO
      })));
      const generation = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
      const api = owner.clients.collaboration;
      const goal = (await api.createCollaborationGoal({ operationId: "remote-review", leadSessionId: sessionId, expectedSessionGeneration: generation,
        title: "Release review", objective: "Review the original release." })).tree!.goal!;
      const scope = { callerLeadSessionId: sessionId, goalId: goal.goalId };
      await waitFor(() => api.listCollaborationExecutionTargets(scope), value => value.devices.some(row => row.route?.targetDeviceId === peer.deviceId),
        "the original trusted execution device", 35_000);
      browser = await chromium.launch(readerLaunch(process.env.JOKO_BROWSER_EXECUTABLE!));
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
      await page.goto(`${lead.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, lead, browserName);
      const store = lead.application.store;
      const controller = store.listDevices().find(row => row.name === browserName)!;
      store.setDeviceControlRelation({ controllerDeviceId: controller.id, targetDeviceId: peer.deviceId, outboundEnabled: true, inboundAllowed: true });
      await page.getByRole("button", { name: "Open collaboration", exact: true }).click();
      const panel = page.locator(".collaboration-panel");
      await panel.locator(".collaboration-panel__create-worker > summary").click();
      const form = panel.locator(".collaboration-panel__create-worker form");
      const region = panel.getByRole("region", { name: "Paired execution computers" });
      await region.getByRole("button", { name: "Find execution computers" }).click();
      await region.getByRole("combobox", { name: "Paired execution computers" }).selectOption(peer.deviceId);
      const target = region.getByRole("combobox", { name: "Target", exact: true });
      await target.or(region.getByRole("alert")).waitFor();
      expect(await region.getByRole("alert").count()).toBe(0);
      await target.selectOption(targetId);
      await region.getByRole("combobox", { name: "Model", exact: true }).selectOption(JSON.stringify([REAL_PI_PROVIDER_ID, REAL_PI_MODEL_ID]));
      const picker = region.getByRole("group", { name: "Worker Partner", exact: true });
      const standard = picker.getByRole("radio", { name: "Standard Worker", exact: true });
      const amber = picker.getByRole("radio", { name: original.displayName, exact: true });
      expect(await standard.isChecked()).toBe(true);
      await withAnnouncement("remote standard", ["Standard Worker"], standard);
      await withAnnouncement("remote partner", [original.displayName, description, computer], amber, standard);
      expect(await amber.isChecked()).toBe(true);
      const hint = `${description} · Uses the Partner profile on ${computer}.`;
      await picker.getByText(hint, { exact: true }).waitFor();
      expect(await amber.evaluate(input => input === document.activeElement)).toBe(true);
      const label = "Release editor", assignment = "Review the original release summary.";
      await form.getByLabel("Label", { exact: true }).fill(label);
      await form.getByLabel("Role", { exact: true }).fill("Editor");
      await form.getByLabel("Initial assignment").fill(assignment);
      await form.getByRole("button", { name: "Create on the selected computer", exact: true }).click();
      const { tree } = await waitFor(() => api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId }),
        result => result.tree?.pairedWorkers[0]?.state === "ready", "the paired Partner dispatch", 50_000);
      expect(tree?.workers).toHaveLength(0);
      expect(tree?.pairedWorkers).toHaveLength(1);
      const worker = tree!.pairedWorkers[0]!;
      expect(worker).toMatchObject({ deviceId: peer.deviceId, deviceName: computer, label, project: {
        serverId: host.application.serverId, targetId, ...model, modelId: REAL_PI_MODEL_ID,
        partner: { id: original.partnerId, profileVersion: original.profileVersion } } });
      expect(store.findSession(worker.sessionId)).toBeUndefined();
      expect(host.application.store.getSession(worker.sessionId).descriptor.id).toBe(worker.sessionId);
      await waitFor(async () => host.providerRequests.map(request => JSON.stringify(request.body)),
        bodies => bodies.some(body => body.includes(identitySource) && body.includes(assignment)), "the execution Partner and assignment in Pi", 30_000);
      expect(lead.providerRequests).toHaveLength(0);
    } finally {
      await browser?.close();
      try { await agent?.close(); } finally { try { await execution?.close({ removeRoot: true }); } finally { await lead.close({ removeRoot: true }); } }
    }
  });

it.runIf(process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR)(
  "reviews a paired team directory and revises a rejected member before the original Lead assignment", { timeout: 210_000 }, async () => {
    const lead = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
      providerResponder: () => ({ kind: "text", text: "TEAM_LEAD_READY" }) });
    let execution: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined, browser: Browser | undefined;
    try {
      const host = execution = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, corsOrigins: [lead.baseUrl],
        providerResponder: () => ({ kind: "text", text: "TEAM_REVIEW_COMPLETE" }) });
      const owner = await lead.pair("Team owner", contract.DeviceKind.DESKTOP);
      const peer = await lead.pair("Team computer", contract.DeviceKind.SERVICE);
      const operator = await host.pair("Execution owner", contract.DeviceKind.DESKTOP);
      await allowPeer(owner, peer);
      await allowWorkerModel(operator);
      const workspace = await realpath(host.workspaceDirectory);
      const previous = join(workspace, "initial-review"), corrected = join(workspace, "replacement-review");
      await mkdir(previous);
      await mkdir(corrected);
      agent = await startDispatchPeer(lead, host, peer);
      const api = owner.clients.collaboration, store = lead.application.store;
      const draftLead = { targetId, expectedTargetRevision: { value: store.getTarget(targetId).revision }, backendId: "pi",
        expectedBackendGeneration: BigInt(store.getBackend("pi").descriptor.instanceGeneration) };
      await waitFor(() => api.listCollaborationExecutionTargets({ draftLead }), value => value.devices.some(row => row.route?.targetDeviceId === peer.deviceId),
        "the team computer before any Lead task", 35_000);
      const browserName = "Team reviewer Web", label = "Paired reviewer", assignment = "Review the selected project directory.";
      const objective = "Prepare the review on my other computer.";
      browser = await chromium.launch(readerLaunch(process.env.JOKO_BROWSER_EXECUTABLE!));
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
      const failures = new Set<string>();
      page.on("response", response => {
        const method = new URL(response.url()).pathname.split("/").at(-1);
        if (response.status() >= 500 && method) failures.add(method + " " + response.status());
      });
      await page.goto(lead.baseUrl + "/#/tasks/new?target=" + targetId, { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, lead, browserName);
      const controller = store.listDevices().find(row => row.name === browserName)!;
      store.setDeviceControlRelation({ controllerDeviceId: controller.id, targetDeviceId: peer.deviceId, outboundEnabled: true, inboundAllowed: true });
      const composer = page.locator(".new-task-composer");
      await composer.locator(".model-picker-trigger").click();
      await page.getByRole("button", { name: "All models", exact: true }).click();
      await page.getByPlaceholder("Search models and Providers").fill(REAL_PI_MODEL_ID);
      // The paired computer can publish the same Provider and model before the picker opens.
      const localRoute = page.locator(`[id$="-model-pi-${REAL_PI_PROVIDER_ID}-${REAL_PI_MODEL_ID}"]`);
      await page.getByRole("option").and(localRoute).filter({ hasText: "Joko real Pi E2E model" }).click();
      const selectProject = async (container: Locator) => {
        const region = container.getByRole("region", { name: "Paired execution computers" });
        await region.getByRole("button", { name: "Find execution computers" }).click();
        await region.getByRole("combobox", { name: "Paired execution computers" }).selectOption(peer.deviceId);
        const target = region.getByRole("combobox", { name: "Target", exact: true });
        await target.or(region.getByRole("alert")).waitFor();
        expect(await region.getByRole("alert").count()).toBe(0);
        await target.selectOption(targetId);
        await region.getByRole("combobox", { name: "Model", exact: true }).selectOption(JSON.stringify([REAL_PI_PROVIDER_ID, REAL_PI_MODEL_ID]));
        return region.getByLabel("Worker directory", { exact: true });
      };
      const editor = page.locator(".new-task-team");
      await editor.locator("summary").click();
      await editor.getByRole("button", { name: "Add worker" }).click();
      await editor.getByLabel("Label", { exact: true }).fill(label);
      await editor.getByLabel("Role", { exact: true }).fill("Review");
      await editor.getByLabel("Initial assignment (optional)", { exact: true }).fill(assignment);
      const folder = await selectProject(editor);
      for (const invalid of [join(workspace, "missing"), await realpath(host.rootDirectory)]) {
        await folder.fill(invalid);
        await editor.getByRole("button", { name: "Review member", exact: true }).click();
        await editor.getByRole("alert").filter({ hasText: "could not confirm this directory" }).waitFor();
        await editor.locator("summary").filter({ hasText: "0 / 1 reviewed" }).waitFor();
        expect(store.listCollaborationGoals()).toHaveLength(0);
        expect(host.application.store.listSessions({ targetId })).toHaveLength(0);
      }
      await folder.fill(previous);
      await editor.getByRole("button", { name: "Review member", exact: true }).click();
      await editor.getByRole("status").filter({ hasText: previous }).waitFor();
      expect([...failures]).toEqual([]);
      expect(store.listCollaborationGoals()).toHaveLength(0);
      expect(host.application.store.listSessions({ targetId })).toHaveLength(0);
      await editor.locator("summary").click();
      // Replace the real directory at the same path after the last review and before admission.
      // Let the original execution service make and persist its own decision.
      let commands = 0;
      await page.route("**/joko.v1.CollaborationService/ManagePairedWorker", async route => {
        if (++commands === 1) {
          await rename(previous, join(workspace, "withdrawn"));
          await mkdir(previous);
        }
        await route.continue();
      });
      await composer.locator(".composer-rich-editor__content").fill(objective);
      await composer.locator(".send-button").click();
      const [goal] = await waitFor(async () => store.listCollaborationGoals(), goals => goals.length === 1, "the team Goal", 30_000);
      const { id: goalId, leadSessionId: viewerSessionId } = goal!;
      expect(store.getSession(viewerSessionId).descriptor).toMatchObject({ ...model, modelId: REAL_PI_MODEL_ID });
      const read = () => api.getCollaborationGoal({ goalId, viewerSessionId });
      const rejection = await waitFor(read, value => value.tree?.pairedWorkers.some(worker => worker.state === "released" && worker.openingRejected) === true,
        "the actual execution computer rejecting the replacement directory", 50_000);
      const rejected = rejection.tree!.pairedWorkers[0]!;
      expect(rejected).toMatchObject({ deviceId: peer.deviceId, label, lastQueueItemId: "" });
      expect(commands).toBe(1);
      expect(store.listQueueItems({ sessionId: viewerSessionId })).toHaveLength(0);
      expect(host.application.store.listSessions({ targetId })).toHaveLength(0);
      expect(lead.providerRequests).toHaveLength(0);
      expect(host.providerRequests).toHaveLength(0);
      await page.getByRole("button", { name: "Open collaboration", exact: true }).click();
      const recovery = page.locator(".new-task-team-recovery");
      await recovery.getByText(label + " · Rejected by computer").waitFor();
      await captureCollaboration(page, "paired-team-rejected", { rejected: true, leadInputs: 0, deliveries: 0 });
      await recovery.getByRole("button", { name: "Edit pending member" }).click();
      const pending = recovery.locator(".new-task-team");
      await pending.waitFor();
      expect(await pending.getByRole("textbox", { name: "Initial assignment (optional)" }).inputValue()).toBe(assignment);
      const newFolder = await selectProject(pending);
      await newFolder.fill(corrected);
      await pending.getByRole("button", { name: "Review member", exact: true }).click();
      await pending.getByRole("status").filter({ hasText: corrected }).waitFor();
      await pending.getByRole("button", { name: "Save member changes" }).click();
      await recovery.getByText(label + " · Pending").waitFor();
      expect(commands).toBe(1);
      const resume = recovery.getByRole("button", { name: "Check receipts and continue" });
      await resume.click();
      const created = recovery.getByText(label + " · Created");
      try {
        await created.or(recovery.getByRole("alert")).waitFor();
        expect(await created.isVisible()).toBe(true);
      } catch (error) {
        await captureCollaboration(page, "paired-team-admission-failure", { commands, serverErrors: failures.size });
        throw error;
      }
      const worker = (await read()).tree!.pairedWorkers.find(row => row.state === "ready")!;
      expect(worker.workerId).not.toBe(rejected.workerId);
      expect(worker).toMatchObject({ label, deviceId: peer.deviceId,
        project: { serverId: host.application.serverId, targetId, ...model, modelId: REAL_PI_MODEL_ID } });
      const sessionId = worker.sessionId;
      // The separate owner device reading the Goal cannot see the Web controller's private path.
      expect(worker.openedProfile).toBeUndefined();
      expect(readWorkerWorkspaceBinding(host.application.store, sessionId)).toMatchObject({ path: corrected, selectedDirectory: corrected });
      expect(host.application.store.listQueueItems({ sessionId })).toHaveLength(0);
      expect(store.listQueueItems({ sessionId: viewerSessionId })).toHaveLength(0);
      expect(commands).toBe(2);
      expect(await resume.isDisabled()).toBe(true);
      const original = page.locator(".composer-rich-editor__content[contenteditable=true]").filter({ hasText: objective });
      await original.waitFor();
      await page.locator(".send-button:visible").click();
      await waitFor(async () => store.listQueueItems({ sessionId: viewerSessionId }), items => items.some(item => item.body.text === objective && item.state === "completed"),
        "the original Lead input", 30_000);
      await captureCollaboration(page, "paired-team-lead", { openings: 2, leadInputs: 1, deliveries: 0 });
      expect([...failures]).toEqual([]);
      expect(page.url()).toContain(encodeURIComponent(viewerSessionId));
      await page.reload({ waitUntil: "domcontentloaded" });
      await reconnectSavedMountedNode(page, lead.baseUrl);
      await page.getByRole("button", { name: "Open collaboration", exact: true }).click();
      await recovery.getByText(label + " · Created").waitFor();
      await resume.click();
      await recovery.waitFor({ state: "hidden" });
      await waitFor(async () => host.providerRequests, requests => requests.some(request => JSON.stringify(request.body).includes(assignment)),
        "the corrected assignment on the original execution computer", 30_000);
      expect(commands).toBe(3);
      expect(store.listCollaborationGoals()).toHaveLength(1);
      expect(store.listQueueItems({ sessionId: viewerSessionId }).filter(item => item.body.text === objective)).toHaveLength(1);
      expect(host.application.store.listSessions({ targetId })).toHaveLength(1);
      expect(host.application.store.listQueueItems({ sessionId }).map(item => item.body.text)).toEqual([assignment]);
      await page.locator(".collaboration-panel__goal-copy").getByText("1 worker · 1 active").waitFor();
      expect(await page.getByText("No workers yet", { exact: true }).count()).toBe(0);
      expect([...failures]).toEqual([]);
      await captureCollaboration(page, "paired-team-revised", { openings: 2, leadInputs: 1, deliveries: 1, accepted: true });
    } finally {
      await browser?.close();
      try { await agent?.close(); } finally { try { await execution?.close({ removeRoot: true }); } finally { await lead.close({ removeRoot: true }); } }
    }
  });

it("opens the original paired Worker directly from its dispatch receipt", { timeout: 180_000 }, async () => {
  const phoneLabel = "Phone reviewer", browserLabel = "Browser reviewer", answer = "The review Worker is ready.";
  let assignment: { prompt: string; args: Record<string, unknown>; callId: string } | undefined;
  const browserPath = process.env.JOKO_BROWSER_EXECUTABLE, webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
  const lead = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, webDirectory,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as Array<{ role: string }>).at(-1);
      return assignment && last?.role === "user" && JSON.stringify(last).includes(assignment.prompt)
        ? { kind: "tool", name: "mcp__joko_collaboration__create_paired_worker", arguments: assignment.args, callId: assignment.callId }
        : { kind: "text", text: answer };
    } });
  let execution: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  let phone: Awaited<ReturnType<typeof createDispatchPhone>>["phone"] | undefined, browser: Browser | undefined;
  try {
    execution = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true, corsOrigins: [lead.baseUrl] });
    const owner = await lead.pair("Dispatch Lead owner", contract.DeviceKind.DESKTOP);
    const peer = await lead.pair("Review computer", contract.DeviceKind.SERVICE);
    const operator = await execution.pair("Execution owner", contract.DeviceKind.DESKTOP);
    await allowPeer(owner, peer);
    await allowWorkerModel(operator);
    agent = await startDispatchPeer(lead, execution, peer);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Lead for original dispatch", permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS
    })));
    const generation = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const api = owner.clients.collaboration;
    const goal = (await api.createCollaborationGoal({ operationId: "footer-goal", leadSessionId: sessionId, expectedSessionGeneration: generation,
      title: "Standby review", objective: "Prepare one Worker for later review." })).tree!.goal!;
    const scope = { callerLeadSessionId: sessionId, goalId: goal.goalId };
    const devices = await waitFor(() => api.listCollaborationExecutionTargets(scope), value => value.devices.some(row => row.route?.targetDeviceId === peer.deviceId),
      "the original trusted execution device", 35_000);
    const device = devices.devices.find(row => row.route?.targetDeviceId === peer.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    const target = catalog.targets.find(row => row.backendId === model.backendId && row.targetId === targetId)!;
    const serverId = execution.application.serverId;
    expect(catalog.serverId).toBe(serverId);
    const store = lead.application.store;
    const dispatchFrom = async (viewer: string, label: string, send: (prompt: string) => Promise<void>) => {
      const controller = store.listDevices().find(row => row.name === viewer)!;
      // Grant the fixture's original sending Device access to the actual paired route.
      store.setDeviceControlRelation({ controllerDeviceId: controller.id, targetDeviceId: peer.deviceId, outboundEnabled: true, inboundAllowed: true });
      const route = lead.application.devicePeers!.captureBinding(controller.id, peer.deviceId).identity;
      const current = (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree!.goal!;
      const prompt = `Create a standby review Worker for ${viewer}.`;
      assignment = { prompt, callId: `create-footer-worker-${controller.kind}`, args: {
        device: { ...route, targetDeviceRevision: { value: route.targetDeviceRevision.toString() },
          relationRevision: { value: route.relationRevision.toString() }, routeGeneration: route.routeGeneration.toString() },
        label, role: "review", expected_goal_revision: current.revision!.value.toString(), project: {
          ...model, serverId, targetId, modelId: REAL_PI_MODEL_ID, targetRevision: { value: target.revision!.value.toString() },
          backendGeneration: target.backendGeneration.toString()
        }
      } };
      await send(prompt);
      const queued = await waitFor(async () => store.listQueueItems({ sessionId }).find(row => row.body.text === prompt && row.runId),
        Boolean, "the original client input on the Lead");
      const runId = queued!.runId!;
      await waitFor(async () => store.getRun(runId).descriptor, run => run.endedAt !== undefined, "the Lead's original reply", 35_000);
      const { dispatchReceipts } = await api.listCollaborationGoals({ sessionId, expectedLeadGeneration: generation, dispatchRunIds: [runId] });
      expect(dispatchReceipts).toMatchObject([{ runId, leadSessionId: sessionId, leadGeneration: generation, goalId: goal.goalId, deviceId: peer.deviceId, label, delivered: true }]);
      const receipt = dispatchReceipts[0]!;
      expect((await operator.clients.session.getSession({ sessionId: receipt.workerSessionId })).session)
        .toMatchObject({ sessionId: receipt.workerSessionId, displayName: label });
      expect(store.listSessions().some(row => row.descriptor.id === receipt.workerSessionId)).toBe(false);
      return receipt;
    };

    const mobile = await createDispatchPhone();
    phone = mobile.phone;
    await phone.start();
    const pair = async (fixture: RealPiSystemFixture, name: string) => {
      const challenge = await phone!.requestPairing(fixture.baseUrl, name);
      await phone!.pair(fixture.baseUrl, fixture.pairingCode(challenge), name);
      expect(phone!.state).toMatchObject({ status: "connected", node: { serverId: fixture.application.serverId } });
      return phone!.state.activeProfileId!;
    };
    const leadProfileId = await pair(lead, "Lead phone");
    await phone.select(sessionId);
    const receipt = await dispatchFrom("Lead phone", phoneLabel, async prompt => { expect(await mobile.send(prompt)).toBe(true); });
    const signal = new AbortController().signal;
    const dispatch = phone.taskCollaborationApi()!.workerDispatch!;
    expect(await dispatch.dispatches([receipt.runId], signal)).toEqual([receipt]);
    const readOnly = await dispatch.resolveDispatch(receipt, signal);
    expect(readOnly).toMatchObject({ deviceName: expect.any(String), role: "review", reachable: true });
    expect(readOnly).not.toHaveProperty("jump");
    expect(phone.state.selectedId).toBe(sessionId);
    const workerProfileId = await pair(execution, "Execution phone");
    await phone.connectSaved(leadProfileId);
    await phone.select(sessionId);
    const reopened = phone.taskCollaborationApi()!.workerDispatch!;
    const destination = await reopened.resolveDispatch(receipt, signal);
    const jump = { profileId: workerProfileId, serverId, sessionId: receipt.workerSessionId };
    expect(destination).toMatchObject({ reachable: true, jump });
    await reopened.openPaired!(jump, signal);
    expect(phone.state).toMatchObject({ status: "connected", activeProfileId: workerProfileId, selectedId: receipt.workerSessionId, node: { serverId } });
    expect(execution.application.store.listQueueItems({ sessionId: receipt.workerSessionId })).toEqual([]);

    if (browserPath && webDirectory) {
      browser = await chromium.launch({ executablePath: browserPath, headless: true });
      const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
      await routeFixtureDiscovery(context, lead.baseUrl);
      const page = await context.newPage();
      const leadUrl = `${lead.baseUrl}/#/tasks/${sessionId}`;
      const pane = (id: string) => page.locator(`.session-pane[data-input-session-id="${id}"]`);
      await page.goto(leadUrl);
      await pairMountedNode(page, lead, "Lead dispatch browser");
      const webReceipt = await dispatchFrom("Lead dispatch browser", browserLabel, async prompt => {
        await pane(sessionId).locator(".composer-rich-editor__content[contenteditable=true]").fill(prompt);
        await pane(sessionId).locator(".composer__send").getByRole("button", { name: "Send", exact: true }).click();
      });
      const shortcut = page.getByRole("button", { name: browserLabel, exact: true });
      const footer = pane(sessionId).locator(".worker-dispatches").filter({ has: shortcut });
      await pane(sessionId).getByText(answer, { exact: true }).last().waitFor();
      await footer.getByRole("button", { name: browserLabel, exact: true }).click();
      await footer.getByRole("status").filter({ hasText: browserLabel + " · review" }).waitFor();
      await pane(sessionId).waitFor();
      await page.getByRole("button", { name: "Disconnect", exact: true }).click();
      await pairMountedNode(page, execution, "Execution dispatch browser");
      await page.getByRole("button", { name: "Disconnect", exact: true }).click();
      await page.locator(".connection-card").waitFor();
      await reconnectSavedMountedNode(page, lead.baseUrl);
      await page.goto(leadUrl);
      const foreign = pane(sessionId).locator(".worker-dispatches")
        .filter({ has: page.getByRole("button", { name: phoneLabel, exact: true }) });
      await foreign.getByRole("button", { name: phoneLabel, exact: true }).click();
      await foreign.getByRole("status").filter({ hasText: contract.workerDispatchCopy(false).failed }).waitFor();
      await pane(sessionId).waitFor();
      await footer.getByRole("button", { name: browserLabel, exact: true }).click();
      await pane(webReceipt.workerSessionId).waitFor();
      await expect.poll(() => {
        const [path, query] = new URL(page.url()).hash.split("?");
        const route = new URLSearchParams(query);
        return { path, profileId: route.get("profile"), serverId: route.get("server") };
      }, { timeout: 30_000 }).toEqual({ path: `#/tasks/${encodeURIComponent(webReceipt.workerSessionId)}`,
        profileId: expect.stringMatching(/\S/u), serverId });
      const selectedMachine = page.locator(".machine-switcher .machine-switcher__profile-main")
        .filter({ has: page.getByText(execution.baseUrl, { exact: true }) });
      await page.locator(".machine-switcher > summary").click();
      await selectedMachine.getByText("Current", { exact: true }).waitFor();
      expect(await pane(webReceipt.workerSessionId).getAttribute("data-input-session-generation")).toBe(
        String(execution.application.store.getSession(webReceipt.workerSessionId).descriptor.binding.generation));
      expect(execution.application.store.listQueueItems({ sessionId: webReceipt.workerSessionId })).toEqual([]);
    }
  } finally {
    await browser?.close();
    phone?.dispose();
    try { await agent?.close(); } finally { try { await execution?.close({ removeRoot: true }); } finally { await lead.close({ removeRoot: true }); } }
  }
});

it("forks visible history through a paired model and back onto the project computer after disconnect", { timeout: 150_000 }, async () => {
  const project = await RealPiSystemFixture.start({ enableInternalServer: true });
  let remote: Awaited<ReturnType<typeof startPairedWorkerService>> | undefined;
  let peer: PairedClient | undefined, disconnected = false;
  const errors: unknown[] = [];
  try {
    remote = await startPairedWorkerService("model");
    const modelNode = remote, owner = await project.pair("Project owner", contract.DeviceKind.DESKTOP);
    peer = await project.pair("Remote model computer", contract.DeviceKind.SERVICE);
    await mutate(owner, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer); await allowWorkerModel(modelNode.owner);
    await modelNode.connect(project.baseUrl, project.application.serverId, peer);
    const selected = await waitFor(async () => {
      const { backends } = await owner.clients.backend.listBackends({});
      for (const backend of backends.filter(row => row.backendId.startsWith("hosted-"))) {
        const catalog = await owner.clients.backend.listModels({ backendId: backend.backendId, providerId: REAL_PI_PROVIDER_ID });
        if (catalog.models.some(entry => entry.key?.modelId === REAL_PI_MODEL_ID)) return backend;
      }
      return undefined;
    }, Boolean, "the paired model on the project computer", 35_000);
    const store = project.application.store, ops = owner.clients.operation;
    const source = sessionIdFrom(await submit(ops, owner.connectionId, createSessionMutation({ backendId: "pi", targetId,
      displayName: "History source", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID })));
    const send = async (sessionId: string, value: string) => {
      const result = await submit(ops, owner.connectionId, sendInputMutation(sessionId, BigInt(store.getSession(sessionId).descriptor.binding.generation), value));
      const runId = queueRunIdFrom(result);
      await waitFor(async () => store.getRun(runId).descriptor.state, state => state === "completed", "the native model to complete the selected turn", 35_000);
      return store.findVisibleSessionMessageOrigin({ sessionId, role: "assistant", completedAssistantOnly: true })!;
    };
    const fork = async (sessionId: string, anchor: { messageId: string; eventId: string }, backendId: string) => {
      const operationId = randomUUID(), session = store.getSession(sessionId).descriptor;
      const mutation = create(contract.OperationMutationSchema, {
        preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: sessionId }, expectedGeneration: BigInt(session.binding.generation) }],
        payload: { case: "forkSession", value: { sourceSessionId: sessionId, sourceMessageId: anchor.messageId, sourceEventId: anchor.eventId,
          newDisplayName: "History fork", historyTarget: { backendId, model: { model: { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID } } } } }
      });
      const result = await submit(ops, owner.connectionId, mutation, operationId);
      expect(result.state, result.error?.message).toBe(contract.OperationState.SUCCEEDED);
      const childId = sessionIdFrom(result);
      expect(store.getSession(childId).descriptor).toMatchObject({ backendId, targetId, modelId: REAL_PI_MODEL_ID,
        derivationOrigin: { kind: "fork", sourceSessionId: sessionId, sourceEventId: anchor.eventId, sourceMessageId: anchor.messageId } });
      expect((await ops.getOperation({ operationId })).operation?.result).toEqual(result.result);
      expect(sessionIdFrom(await submit(ops, owner.connectionId, mutation, operationId))).toBe(childId);
      return childId;
    };
    const question = "Which project holds the visible history?";
    const original = await send(source, question);
    const child = await fork(source, original, selected!.backendId);
    expect(await modelNode.count()).toBe(0);
    const remoteAnswer = await send(child, "Continue this history on the remote model");
    const requestCount = await modelNode.count();
    expect(requestCount).toBeGreaterThan(0);
    await project.application.sessionHost.closeIfActive(child);
    expect(await modelNode.hostedSlots()).toBe(0);
    await modelNode.disconnect(); disconnected = true;
    const restored = await fork(child, remoteAnswer, "pi");
    await send(restored, "Resume this history on the project computer");
    const input = JSON.stringify(project.providerRequests.at(-1)?.body);
    expect(input).toContain(question);
    expect(input).toContain("Continue this history on the remote model");
    expect(input).toContain("No paired Worker assignment.");
    expect(await modelNode.count()).toBe(requestCount);
  } catch (error) { errors.push(error); }
  if (remote && peer && disconnected) {
    try { await remote.connect(project.baseUrl, project.application.serverId, peer); } catch (error) { errors.push(error); }
  }
  for (const close of [() => project.close(), () => remote?.close()]) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "History fork across execution devices failed");
});

it("keeps the original Lead, Worker project and native model in three independent services across a lost command receipt", { timeout: 240_000 }, async () => {
  const lead = await RealPiSystemFixture.start({ enableInternalServer: true });
  let project: Awaited<ReturnType<typeof startPairedWorkerService>> | undefined, physical: Awaited<ReturnType<typeof startPairedWorkerService>> | undefined;
  const errors: unknown[] = [];
  try {
    project = await startPairedWorkerService("execution"); physical = await startPairedWorkerService("model");
    const execution = project, modelNode = physical;
    expect(new Set([process.pid, execution.pid, modelNode.pid]).size).toBe(3);
    const phone = await pairWorkerPhone(lead), owner = phone.owner, peer = await lead.pair("Execution computer", contract.DeviceKind.SERVICE);
    expect(lead.application.store.getDevice(owner.deviceId).kind).toBe("mobile");
    for (const actor of [owner, execution.owner]) await mutate(actor, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer); await allowPeer(execution.owner, execution.peer);
    await allowWorkerModel(execution.owner); await allowWorkerModel(modelNode.owner);
    await modelNode.connect(execution.origin, execution.serverId, execution.peer);
    const groups = execution.owner.clients.providerGroup;
    const source = (await waitFor(async () => {
      await execution.owner.clients.backend.listBackends({});
      const sources = await groups.listProviderGroupCandidates({ key: model });
      return sources.candidates.find(row => row.available && row.member?.nodeId === modelNode.serverId && row.member?.kind === contract.ProviderGroupMemberKind.DEVICE);
    }, Boolean, "E's directly authorized native model computer", 45_000))!.member!;
    const selection = await groups.updateProviderGroup({ key: model, expectedRevision: 0n,
      update: { case: "config", value: { strategy: contract.ProviderGroupStrategy.ORDERED, autoSwitch: false, members: [source] } } });
    expect(selection.group?.config?.members.map(member => member.nodeId)).toEqual([modelNode.serverId]);
    await execution.connect(lead.baseUrl, lead.application.serverId, peer);
    const previewApi = owner.clients.collaboration, store = lead.application.store;
    const signal = new AbortController().signal;
    const draftLead = create(contract.CollaborationDraftLeadSchema, { targetId, expectedTargetRevision: { value: store.getTarget(targetId).revision }, backendId: "pi",
      expectedBackendGeneration: BigInt(store.getBackend("pi").descriptor.instanceGeneration) });
    const sessionCount = store.listSessions().length, goalCount = store.listCollaborationGoals({}).length;
    const previewDevices = await waitFor(() => phone.network.previewWorkerExecution(phone.credential, draftLead, undefined, signal),
      result => result.devices.some(item => item.route?.targetDeviceId === peer.deviceId), "the execution computer before creating a Lead", 35_000);
    const previewDevice = previewDevices.devices.find(item => item.route?.targetDeviceId === peer.deviceId)!.route!;
    const preview = await phone.network.previewWorkerExecution(phone.credential, draftLead, previewDevice, signal);
    expect(preview.catalog?.serverId).toBe(execution.serverId);
    expect(preview.catalog?.targets.find(item => item.targetId === targetId)?.models).toContainEqual(expect.objectContaining({ providerId: model.providerId, modelId: REAL_PI_MODEL_ID }));
    await expect(previewApi.listCollaborationExecutionTargets({ draftLead: { ...draftLead,
      expectedTargetRevision: create(contract.RevisionSchema, { value: draftLead.expectedTargetRevision!.value + 1n }) } }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(previewApi.listCollaborationExecutionTargets({ draftLead, goalId: "unexpected" })).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(store.listSessions()).toHaveLength(sessionCount); expect(store.listCollaborationGoals({})).toHaveLength(goalCount);
    const leadId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Original Lead C" })));
    const native = (await owner.clients.session.getSession({ sessionId: leadId })).session!.nativeBinding!;
    const api = owner.clients.collaboration, goal = (await api.createCollaborationGoal({ operationId: "three-node-goal", leadSessionId: leadId,
      expectedSessionGeneration: native.runtimeGeneration, title: "Verify project E", objective: "Read the original project and original Lead." })).tree!.goal!;
    const paused = await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation((await owner.clients.queue.getQueueControl({ sessionId: leadId })).queueControl!));
    expect(paused.state, paused.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const scope = { goalId: goal.goalId, callerLeadSessionId: leadId };
    const mobileTeam = phone.network.collaborationRpc(phone.credential, leadId, native.runtimeGeneration, request => request.throwIfAborted());
    const offered = await mobileTeam.devices(goal, signal);
    expect(offered.map(item => item.route?.targetDeviceId)).toEqual([peer.deviceId]);
    expect((await mobileTeam.projects(goal, offered[0]!.route!, signal)).find(project => project.id === targetId)?.models)
      .toContainEqual(expect.objectContaining({ providerId: model.providerId, modelId: REAL_PI_MODEL_ID }));
    await expect(previewApi.listCollaborationExecutionTargets({ draftLead: { ...draftLead, sessionId: leadId, expectedSessionGeneration: native.runtimeGeneration } }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    const devices = await waitFor(() => api.listCollaborationExecutionTargets(scope), result => result.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "C's execution route", 35_000);
    expect(devices.devices.map(row => row.route?.targetDeviceId)).toEqual([peer.deviceId]);
    const device = devices.devices[0]!.route!, selectionCatalog = await api.listCollaborationExecutionTargets({ ...scope, device }), catalog = selectionCatalog.catalog!;
    expect(selectionCatalog.supportsWorkerDirectory).toBe(true);
    const target = catalog.targets.find(row => row.targetId === targetId && row.backendId === "pi")!;
    expect(target.models).toContainEqual(expect.objectContaining({ providerId: model.providerId, modelId: REAL_PI_MODEL_ID }));
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "three-node-open", command: contract.pairedWorkerOpenCommand({
      expectedGoalRevision: goal.revision, device, label: "Three-node reviewer", role: "verification", initialTask: "Read proof.txt and the original Lead, then report.",
      project: { ...model, modelId: REAL_PI_MODEL_ID, serverId: catalog.serverId, targetId, targetRevision: target.revision, backendGeneration: target.backendGeneration }
    }, execution.selectedDirectory) });
    const opening = mobileTeam.managePaired(open, signal); void opening.catch(() => {});
    const readWorker = async () => (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: leadId })).tree?.pairedWorkers[0];
    const pending = (await waitFor(readWorker, row => row?.state === "opening", "C's pending original Worker"))!;
    const { requestDigest, workerId } = phone.originalOperation(open);
    expect(workerId).toBe(pending.workerId);
    expect(requestDigest).toBe(operationBodyHash(Buffer.from(toBinary(contract.ManagePairedWorkerRequestSchema, open)).toString("base64")));
    const originalReceipt = { ...scope, operationId: open.operationId, requestDigest };
    await expect(phone.network.getPairedWorkerOperation(phone.credential, originalReceipt, signal)).resolves.toMatchObject({ operationId: open.operationId, workerId: pending.workerId, state: contract.PairedWorkerOperationState.PENDING });
    for (const foreign of [{ requestDigest: "sha256:" + "0".repeat(64) }, { callerLeadSessionId: "foreign-lead" }, { goalId: "foreign-goal" }]) {
      await expect(api.getPairedWorkerOperation({ ...originalReceipt, ...foreign })).rejects.toMatchObject({ code: Code.NotFound });
    }
    await expect(peer.clients.collaboration.getPairedWorkerOperation(originalReceipt)).rejects.toMatchObject({ code: Code.NotFound });
    const sessionId = pending.sessionId;
    const workerOnE = await waitFor(async () => {
      try { return (await execution.owner.clients.session.getSession({ sessionId })).session; }
      catch (error) { if (ConnectError.from(error).code !== Code.NotFound) throw error; }
    }, Boolean, "E's native Worker Session", 30_000);
    expect(workerOnE).toMatchObject({ sessionId, backendId: source.backendId, targetId, collaborationWorker: true });
    expect((await execution.owner.clients.session.listSessions({ targetId })).sessions.some(row => row.sessionId === sessionId)).toBe(false);
    expect(lead.application.store.findSession(sessionId)).toBeUndefined();
    await expect(modelNode.owner.clients.session.getSession({ sessionId })).rejects.toMatchObject({ code: Code.NotFound });
    const approvals = new Set<string>();
    const report = await waitFor(async () => {
      const interactions = await execution.owner.clients.interaction.listInteractions({ sessionId, state: contract.InteractionState.PENDING });
      for (const permission of interactions.interactions) {
        if (!approvals.size) {
          const working = await readWorker();
          expect(working).toMatchObject({ state: "opening", revision: pending.revision, executionTurnRunning: true });
        }
        expect(permission.request.case).toBe("permission"); approvals.add(permission.interactionId);
        const answer = await submit(execution.owner.clients.operation, execution.owner.connectionId, resolvePermissionMutation({
          connectionId: execution.owner.connectionId, interactionId: permission.interactionId, generation: permission.generation }));
        expect(answer.state, answer.error?.message).toBe(contract.OperationState.SUCCEEDED);
      }
      return lead.application.store.listQueueItems({ sessionId: leadId }).find(item => item.body.text.includes("MODEL_VERIFIED"))?.body.text;
    }, Boolean, "M's native report through E to C before the open receipt", 60_000);
    expect(approvals.size).toBeGreaterThan(0); expect(report).toContain(execution.marker); expect(report).toContain(leadId); expect(report).not.toContain(modelNode.marker);
    expect((await readWorker())?.state).toBe("opening"); expect(await execution.count()).toBe(0);
    expect(lead.providerRequests).toHaveLength(0); expect(await modelNode.count()).toBeGreaterThanOrEqual(3);
    const retiring = execution.disconnect(); void retiring.catch(() => {});
    await waitFor(() => api.listCollaborationExecutionTargets(scope), result => !result.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "retirement of the original connection");
    await execution.releaseReceipt(); await retiring; await opening.catch(() => {});
    expect((await readWorker())?.state).toBe("opening");
    await execution.connect(lead.baseUrl, lead.application.serverId, peer);
    const recovered = (await waitFor(readWorker, row => row?.state === "ready", "original E receipt across reconnection", 40_000))!;
    expect(recovered).toMatchObject({ workerId: pending.workerId, sessionId, openedProfile: { workingDirectory: execution.selectedDirectory } });
    const { executionTurnRunning: _live, ...storedReceipt } = recovered;
    expect((await api.managePairedWorker(open)).worker).toEqual(storedReceipt);
    const items = await waitFor(async () => (await execution.owner.clients.queue.listQueueItems({ sessionId })).queueItems,
      items => items.length === 1 && items[0]!.state === contract.QueueItemState.COMPLETED, "the native model to complete E's original assignment", 30_000);
    expect(items.map(item => item.queueItemId)).toEqual([recovered.lastQueueItemId]);
    const confirmed = await phone.network.getPairedWorkerOperation(phone.credential, originalReceipt, signal);
    expect(confirmed).toMatchObject({ operationId: open.operationId, workerId: pending.workerId, state: contract.PairedWorkerOperationState.APPLIED, queueItemId: items[0]!.queueItemId });
    expect(lead.application.store.listQueueItems({ sessionId: leadId })).toHaveLength(1);
    const queueControl = async () => (await execution.owner.clients.queue.getQueueControl({ sessionId })).queueControl!;
    const hold = await submit(execution.owner.clients.operation, execution.owner.connectionId, pauseQueueMutation(await queueControl()));
    expect(hold.state, hold.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const repeat = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "three-node-follow-up", command: { case: "update", value: {
      workerId: pending.workerId, expectedRevision: recovered.revision, action: { case: "send", value: "Verify the same project and Lead again after restart." }
    } } });
    const next = (await api.managePairedWorker(repeat)).worker!;
    const requestsBeforeRestart = await modelNode.count();
    expect(next.lastQueueItemId).not.toBe(recovered.lastQueueItemId);
    const originalProcess = execution.pid;
    await modelNode.disconnect(); await execution.restart();
    expect(execution.pid).not.toBe(originalProcess);
    await execution.connect(lead.baseUrl, lead.application.serverId, peer);
    await waitFor(() => api.listCollaborationExecutionTargets(scope), rows => rows.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "the restarted project computer", 35_000);
    const resume = await submit(execution.owner.clients.operation, execution.owner.connectionId, resumeQueueMutation(await queueControl()));
    expect(resume.state, resume.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const originalQueue = async () => (await execution.owner.clients.queue.listQueueItems({ sessionId })).queueItems.find(row => row.queueItemId === next.lastQueueItemId)!;
    expect((await originalQueue()).state).toBe(contract.QueueItemState.ACCEPTED);
    expect(await execution.count()).toBe(0); expect(await modelNode.count()).toBe(requestsBeforeRestart);
    await modelNode.connect(execution.origin, execution.serverId, execution.peer);
    await waitFor(async () => {
      const current = await originalQueue();
      if (current.state === contract.QueueItemState.FAILED) throw new Error(JSON.stringify((await execution.owner.clients.run.getRun({ runId: current.runId })).run?.error));
      for (const permission of (await execution.owner.clients.interaction.listInteractions({ sessionId, state: contract.InteractionState.PENDING })).interactions) {
        const answer = await submit(execution.owner.clients.operation, execution.owner.connectionId, resolvePermissionMutation({
          connectionId: execution.owner.connectionId, interactionId: permission.interactionId, generation: permission.generation }));
        expect(answer.state, answer.error?.message).toBe(contract.OperationState.SUCCEEDED);
      }
      if (current.state === contract.QueueItemState.COMPLETED) return lead.application.store.listQueueItems({ sessionId: leadId })[1]?.body.text;
    }, text => text?.includes(execution.marker) === true, "the original group-selected model computer to finish its accepted assignment", 55_000);
    expect((await api.managePairedWorker(repeat)).worker?.lastQueueItemId).toBe(next.lastQueueItemId);
    expect(await execution.count()).toBe(0); expect(await modelNode.count()).toBeGreaterThan(requestsBeforeRestart);
    expect((await execution.owner.clients.queue.listQueueItems({ sessionId })).queueItems.map(row => row.queueItemId)).toEqual([items[0]!.queueItemId, next.lastQueueItemId]);
    const confirmedCloses = await modelNode.confirmedCloses(), beforeOrderly = await modelNode.count(), previousProcess = execution.pid;
    expect(await modelNode.hostedSlots()).toBe(1);
    await execution.restart("orderly");
    expect(execution.pid).not.toBe(previousProcess);
    expect(await modelNode.hostedSlots()).toBe(0); expect(await modelNode.confirmedCloses()).toBe(confirmedCloses + 1);
    await modelNode.disconnect();
    await execution.connect(lead.baseUrl, lead.application.serverId, peer);
    await waitFor(() => api.listCollaborationExecutionTargets(scope), rows => rows.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "the project after orderly restart", 35_000);
    const orderly = (await api.managePairedWorker({ ...scope, operationId: "three-node-orderly", command: { case: "update", value: {
      workerId: pending.workerId, expectedRevision: next.revision, action: { case: "send", value: "Confirm the orderly restart." }
    } } })).worker!;
    expect(orderly.lastQueueItemId, orderly.state).not.toBe(next.lastQueueItemId);
    expect((await execution.owner.clients.queue.listQueueItems({ sessionId })).queueItems.at(-1)).toMatchObject({ queueItemId: orderly.lastQueueItemId, state: contract.QueueItemState.ACCEPTED });
    expect(await modelNode.count()).toBe(beforeOrderly);
    await modelNode.connect(execution.origin, execution.serverId, execution.peer);
    await waitFor(async () => {
      const current = (await execution.owner.clients.queue.listQueueItems({ sessionId })).queueItems.find(item => item.queueItemId === orderly.lastQueueItemId);
      if (current?.state === contract.QueueItemState.FAILED) throw new Error(JSON.stringify((await execution.owner.clients.run.getRun({ runId: current.runId })).run?.error));
      return { queue: current?.state, modelRequests: await modelNode.count(), slots: await modelNode.hostedSlots(),
        report: lead.application.store.listQueueItems({ sessionId: leadId })[2]?.body.text };
    }, state => state.report?.includes("Confirmed the original native Worker after orderly restart.") === true, "the native Worker's report after confirmed lease cleanup", 55_000);
    expect(await execution.count()).toBe(0); expect(await modelNode.count()).toBeGreaterThan(beforeOrderly);
    expect((await execution.owner.clients.queue.listQueueItems({ sessionId })).queueItems.map(row => row.queueItemId)).toEqual([items[0]!.queueItemId, next.lastQueueItemId, orderly.lastQueueItemId]);
    const archived = await api.managePairedWorker({ ...scope, operationId: "three-node-archive", command: { case: "update",
      value: { workerId: recovered.workerId, expectedRevision: orderly.revision, action: { case: "archive", value: true } } } });
    expect(archived.worker?.state).toBe("archived");
    expect(await api.getPairedWorkerOperation(originalReceipt)).toEqual(confirmed);
    await mutate(owner, { case: "setDeviceControlTargetEnabled", value: { targetDeviceId: peer.deviceId, enabled: false } });
    await expect(api.getPairedWorkerOperation(originalReceipt)).rejects.toMatchObject({ code: Code.Unauthenticated });
  } catch (error) { errors.push(error); }
  for (const dispose of [() => project?.releaseReceipt(), () => project?.close(), () => physical?.close(), () => lead.close()]) {
    try { await dispose(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : "Service fixture failed.").join(" / "));
});

async function waitForNativeReport(fixture: RealPiSystemFixture, operator: PairedClient, workerSessionId: string, callId: string, expectedError = false) {
  const store = fixture.application.store;
  return waitFor(async () => {
    if (!store.findSession(workerSessionId)) return undefined;
    const approval = store.listInteractions({ sessionId: workerSessionId, status: "open" })[0];
    if (approval) {
      expect(approval.payload).toMatchObject({ kind: "permission", toolName: reportTool });
      const result = await submit(operator.clients.operation, operator.connectionId, resolvePermissionMutation({
        connectionId: operator.connectionId, interactionId: approval.id, generation: BigInt(approval.generation)
      }));
      expect(result.state, result.error?.message).toBe(contract.OperationState.SUCCEEDED);
    }
    const outcome = store.listEvents({ sessionId: workerSessionId }).find(event => event.payload.type === "tool_result" && event.payload.callId === callId)?.payload;
    if (outcome?.type === "tool_result") expect(outcome.isError, outcome.output).toBe(expectedError);
    return outcome?.type === "tool_result" ? outcome.output : undefined;
  }, value => value !== undefined, "the native Worker's report " + callId, 40_000);
}

it("moves the same paired Worker to the execution owner's selected model computer after restart", { timeout: 240_000 }, async (context) => {
  const startedAt = performance.now();
  let phase = "start the Lead service", failedPhase: string | undefined;
  const errors: unknown[] = [];
  context.onTestFailed(() => console.error("[paired-worker-migration]", {
    phase, failedPhase, elapsedMs: Math.round(performance.now() - startedAt),
    errors: errors.map(error => error instanceof Error ? error.message : String(error))
  }));
  const lead = await RealPiSystemFixture.start({ enableInternalServer: true });
  let execution: RealPiSystemFixture | undefined, physical: Awaited<ReturnType<typeof startPairedWorkerService>> | undefined;
  let bridge: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  let ownedSessionId: string | undefined;
  try {
    phase = "start the execution service";
    execution = await RealPiSystemFixture.start({ enableInternalServer: true });
    phase = "start and authorize the model service";
    physical = await startPairedWorkerService("model");
    const modelNode = physical, owner = await lead.pair("Lead owner", contract.DeviceKind.DESKTOP);
    const peer = await lead.pair("Execution computer", contract.DeviceKind.SERVICE);
    const operator = await execution.pair("Worker owner", contract.DeviceKind.DESKTOP), modelPeer = await execution.pair("Model computer", contract.DeviceKind.SERVICE);
    for (const actor of [owner, operator]) await mutate(actor, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer); await allowPeer(operator, modelPeer);
    await allowWorkerModel(operator); await allowWorkerModel(modelNode.owner);
    await modelNode.connect(execution.baseUrl, execution.application.serverId, modelPeer);
    const modelSource = async () => {
      await operator.clients.backend.listBackends({});
      const candidates = await operator.clients.providerGroup.listProviderGroupCandidates({ key: model });
      return candidates.candidates.find(row => row.available && row.member?.nodeId === modelNode.serverId && row.member.kind === contract.ProviderGroupMemberKind.DEVICE)?.member;
    };
    const selected = (await waitFor(modelSource, Boolean, "E's directly authorized native Agent", 35_000))!;
    phase = "open the Worker over the execution route";
    const directory = join(await realpath(execution.rootDirectory), "agent");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const config = { controllerOrigin: lead.baseUrl, controllerServerId: lead.application.serverId, connectionId: peer.connectionId,
      deviceId: peer.deviceId, stateDirectory: directory, credentialPath: join(directory, "credential") };
    await writePrivateFixture(config.credentialPath, peer.authKey);
    bridge = await startServiceDevicePeerAgent(execution.application, config);
    const selectedDirectory = join(await realpath(execution.workspaceDirectory), "selected");
    await mkdir(selectedDirectory); await writeFile(join(selectedDirectory, "proof.txt"), "selected project of original Worker");
    await writeFile(join(execution.workspaceDirectory, "proof.txt"), "unselected workspace root");
    const leadId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Original Lead" })));
    const api = owner.clients.collaboration, leadBinding = lead.application.store.getSession(leadId).descriptor.binding;
    const goal = (await api.createCollaborationGoal({ operationId: "move-goal", leadSessionId: leadId, expectedSessionGeneration: BigInt(leadBinding.generation),
      title: "Keep original task", objective: "Verify selected execution project" })).tree!.goal!;
    const paused = await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation((await owner.clients.queue.getQueueControl({ sessionId: leadId })).queueControl!));
    expect(paused.state, paused.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const scope = { goalId: goal.goalId, callerLeadSessionId: leadId };
    const devices = await waitFor(() => api.listCollaborationExecutionTargets(scope), rows => rows.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "the original execution computer", 35_000);
    const device = devices.devices.find(row => row.route?.targetDeviceId === peer.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    const project = catalog.targets.find(row => row.targetId === targetId && row.backendId === "pi")!;
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "move-open", command: contract.pairedWorkerOpenCommand({
      expectedGoalRevision: goal.revision, device, label: "Reviewer", role: "verification",
      project: { ...model, modelId: REAL_PI_MODEL_ID, targetId, targetRevision: project.revision, backendGeneration: project.backendGeneration, serverId: catalog.serverId }
    }, selectedDirectory) });
    const worker = (await api.managePairedWorker(open)).worker!;
    const sessionId = worker.sessionId, first = execution.application.store.getSession(sessionId).descriptor;
    ownedSessionId = sessionId;
    expect(first.backendId).toBe("pi"); expect(worker.openedProfile?.workingDirectory).toBe(selectedDirectory);
    phase = "select the model computer";
    const state = (await operator.clients.session.getSessionRuntimeControl({ sessionId })).control!;
    const change = create(contract.OperationMutationSchema, { payload: { case: "setSessionRuntime", value: {
      sessionId, expectedRuntimeGeneration: state.generation, backendId: selected.backendId, providerId: selected.providerId, modelId: REAL_PI_MODEL_ID, fastMode: false
    } } });
    const move = await submit(operator.clients.operation, operator.connectionId, change, "select-model-computer");
    expect(move.state, move.error?.message).toBe(contract.OperationState.SUCCEEDED);
    expect(execution.application.store.getSession(sessionId).descriptor.binding).toEqual(first.binding);
    expect(await modelNode.count()).toBe(0);
    phase = "close the original execution routes and service";
    await bridge.close(); bridge = undefined; await modelNode.disconnect();
    const previous = execution;
    await previous.close({ removeRoot: false });
    phase = "restart execution and restore both routes";
    execution = await RealPiSystemFixture.start({ rootDirectory: previous.rootDirectory, persistedProviderPort: previous.providerPort,
      port: Number(new URL(previous.baseUrl).port), enableInternalServer: true });
    expect(execution.application.serverId).toBe(catalog.serverId);
    await modelNode.connect(execution.baseUrl, execution.application.serverId, modelPeer);
    await waitFor(modelSource, row => row?.backendId === selected.backendId, "the selected model computer after execution service restart", 35_000);
    bridge = await startServiceDevicePeerAgent(execution.application, config);
    await waitFor(() => api.listCollaborationExecutionTargets(scope), rows => rows.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "the original Lead route after restart", 35_000);
    const replay = await submit(operator.clients.operation, operator.connectionId, change, "select-model-computer");
    expect(replay.state).toBe(contract.OperationState.SUCCEEDED);
    const store = execution.application.store, recoveredOwner = execution.application.pairedWorkerExecution!;
    const restoredWorker = store.getSetting<Parameters<typeof recoveredOwner.assertExecution>[0]>("service", "paired-worker-executions-v1", worker.workerId).value;
    expect(store.getBackend("pi").descriptor.instanceGeneration).toBeGreaterThan(restoredWorker.open.project.backendGeneration);
    recoveredOwner.assertExecution(restoredWorker);
    phase = "dispatch the original Worker's assignment and read its result";
    const assignment = "Read this project's proof.txt and the original Lead, then report.";
    const send = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "move-input", command: { case: "update", value: {
      workerId: worker.workerId, expectedRevision: worker.revision, action: { case: "send", value: assignment }
    } } });
    expect((await api.managePairedWorker(send)).worker).toMatchObject({ workerId: worker.workerId, sessionId });
    const dispatched = (await waitFor(async () => (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: leadId })).tree?.pairedWorkers[0],
      row => row?.state === "ready" && Boolean(row.lastQueueItemId), "the original execution computer's assignment receipt", 30_000))!;
    const delivered = await waitFor(async () => {
      const row = store.getQueueItem(dispatched.lastQueueItemId);
      if (row.state === "failed") throw new Error(JSON.stringify(store.getRun(row.runId).descriptor.error));
      const failure = store.listDiagnostics({ component: "session_runtime_handoff", limit: 1 })[0];
      if (failure) throw new Error(failure.message);
      const failedTool = store.listEvents({ sessionId }).find(event => event.payload.type === "tool_result" && event.payload.isError)?.payload;
      if (failedTool?.type === "tool_result") throw new Error(failedTool.name + ": " + failedTool.output);
      for (const item of (await operator.clients.interaction.listInteractions({ sessionId, state: contract.InteractionState.PENDING })).interactions) {
        const answer = await submit(operator.clients.operation, operator.connectionId, resolvePermissionMutation({
          connectionId: operator.connectionId, interactionId: item.interactionId, generation: item.generation }));
        expect(answer.state, answer.error?.message).toBe(contract.OperationState.SUCCEEDED);
      }
      if (row.state === "completed") return lead.application.store.listQueueItems({ sessionId: leadId }).find(item => item.body.text.includes("MODEL_VERIFIED"));
    }, Boolean, "the original Worker's native result from the chosen model computer", 55_000);
    expect(delivered?.body.text).toContain("selected project of original Worker"); expect(delivered?.body.text).toContain(leadId);
    expect(delivered?.body.text).not.toContain("unselected workspace root"); expect(delivered?.body.text).not.toContain(modelNode.marker);
    const adopted = store.getSession(sessionId).descriptor;
    expect(adopted).toMatchObject({ id: first.id, targetId: first.targetId, backendId: selected.backendId, permissionMode: first.permissionMode });
    expect(adopted.binding.generation).toBeGreaterThan(first.binding.generation);
    const requests = await modelNode.count();
    expect(requests).toBeGreaterThanOrEqual(3); expect(execution.providerRequests).toHaveLength(0);
    expect((await api.managePairedWorker(send)).worker?.lastQueueItemId).toBe(dispatched.lastQueueItemId);
    expect((await api.managePairedWorker(open)).worker?.openedProfile).toEqual(worker.openedProfile);
    expect(store.listQueueItems({ sessionId })).toHaveLength(1); expect(await modelNode.count()).toBe(requests);
    expect((await modelNode.owner.clients.session.listSessions({})).sessions.some(row => row.sessionId === sessionId)).toBe(false);
    phase = "read the settled assignment while the relocated model computer is offline";
    const origin = { workerId: worker.workerId, sessionId, goalId: goal.goalId, leadSessionId: leadId,
      executionServerId: execution.application.serverId, operationId: send.operationId };
    const observation = { ...origin, queueItemId: dispatched.lastQueueItemId };
    const settlement = recoveredOwner.settlement(lead.application.serverId, owner.deviceId, observation);
    expect(settlement).toMatchObject({ state: "manual", requestId: expect.any(String) });
    const relocated = store.getSetting<typeof restoredWorker>("service", "paired-worker-executions-v1", worker.workerId).value;
    expect(relocated.relocatedRuntime).toMatchObject({ backendId: selected.backendId });
    await modelNode.disconnect();
    await waitFor(modelSource, candidate => candidate === undefined, "the selected model computer to go offline", 35_000);
    expect(() => recoveredOwner.assertExecution(relocated)).toThrow();
    expect(recoveredOwner.settlement(lead.application.serverId, owner.deviceId, observation)).toEqual(settlement);
    expect(recoveredOwner.commandReceipt(lead.application.serverId, owner.deviceId, { ...origin, kind: "send", message: assignment }))
      .toEqual({ workerId: worker.workerId, sessionId, operationId: send.operationId, queueItemId: dispatched.lastQueueItemId, state: "ready" });
    expect(await modelNode.count()).toBe(requests);
    await modelNode.connect(execution.baseUrl, execution.application.serverId, modelPeer);
    await waitFor(modelSource, candidate => candidate?.backendId === selected.backendId, "the original model computer to reconnect", 35_000);
    phase = "fence the revoked model selection";
    const temporary = await execution.pair("Temporary execution operator", contract.DeviceKind.DESKTOP);
    const selectLocal = async (actor: PairedClient) => {
      const { control } = await actor.clients.session.getSessionRuntimeControl({ sessionId });
      await mutate(actor, { case: "setSessionRuntime", value: { sessionId, ...model, modelId: REAL_PI_MODEL_ID, fastMode: false,
        expectedRuntimeGeneration: control!.generation } });
    };
    await selectLocal(temporary);
    await mutate(operator, { case: "revokeDevice", value: { deviceId: temporary.deviceId, reason: "Withdraw the pending selection" } });
    const second = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "move-back", command: { case: "update", value: {
      workerId: worker.workerId, expectedRevision: dispatched.revision, action: { case: "send", value: "Complete the second assignment on the selected computer." }
    } } });
    const queued = (await api.managePairedWorker(second)).worker!;
    expect(queued.lastQueueItemId).not.toBe(dispatched.lastQueueItemId);
    await waitFor(async () => store.listDiagnostics({ component: "session_runtime_handoff" }), rows => rows.some(row => row.message.includes("original Worker runtime selection")), "the revoked pending selection to be fenced", 20_000);
    expect(store.getQueueItem(queued.lastQueueItemId).state).toBe("accepted");
    expect(store.getSession(sessionId).descriptor.binding).toEqual(adopted.binding);
    expect(execution.providerRequests).toHaveLength(0); expect(await modelNode.count()).toBe(requests);
    const control = async () => (await operator.clients.queue.getQueueControl({ sessionId })).queueControl!;
    phase = "hold the accepted assignment during the replacement selection";
    const held = await submit(operator.clients.operation, operator.connectionId, pauseQueueMutation(await control()));
    expect(held.state, held.error?.message).toBe(contract.OperationState.SUCCEEDED);
    phase = "select the original local Backend as the current Worker owner";
    await selectLocal(operator);
    phase = "resume the same accepted assignment";
    const resumed = await submit(operator.clients.operation, operator.connectionId, resumeQueueMutation(await control()));
    expect(resumed.state, resumed.error?.message).toBe(contract.OperationState.SUCCEEDED);
    phase = "settle and report the same accepted assignment";
    await waitFor(async () => {
      const current = store.getQueueItem(queued.lastQueueItemId);
      const run = store.getRun(current.runId).descriptor;
      if (current.state === "failed") throw new Error(JSON.stringify(run.error));
      const reported = lead.application.store.listQueueItems({ sessionId: leadId }).some(row => row.body.text.includes(REAL_PI_RESPONSE_TEXT));
      return { queue: current.state, run: run.state, reported, localRequests: execution!.providerRequests.length };
    }, state => state.queue === "completed" && state.reported, "the same accepted assignment's native settlement after a fresh owner selection", 40_000);
    expect(store.getSession(sessionId).descriptor).toMatchObject({ id: first.id, targetId: first.targetId, backendId: "pi", permissionMode: first.permissionMode });
    expect((await api.managePairedWorker(second)).worker?.lastQueueItemId).toBe(queued.lastQueueItemId);
    expect(store.getQueueItem(queued.lastQueueItemId).state).toBe("completed");
    expect(store.listQueueItems({ sessionId })).toHaveLength(2); expect(execution.providerRequests).toHaveLength(1); expect(await modelNode.count()).toBe(requests);
    phase = "confirm the old native lease after the model computer reconnects";
    await execution.application.hostedAgentSources!.releaseTransportSessions();
    expect(await modelNode.count()).toBe(requests);
  } catch (error) { failedPhase = phase; errors.push(error); }
  const cleanup = [
    ["close the Worker session", () => ownedSessionId && execution?.application.sessionHost.closeIfActive(ownedSessionId)],
    ["close the execution route", () => bridge?.close()],
    ["close the execution service", () => execution?.close({ removeRoot: true })],
    ["close the model service", () => physical?.close()],
    ["close the Lead service", () => lead.close()]
  ] as const;
  for (const [label, close] of cleanup) {
    phase = label;
    try { await close(); } catch (error) { failedPhase ??= phase; errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : "Worker verification failed.").join(" / "));
});

it("returns native root Worker reports over a paired Service route before the original open and send receipts, and replaces only its original assignment", { timeout: 240_000 }, async () => {
  const foreground = "Process the second report in the original Lead turn.";
  const leadStarted = holdReceipt(), finishLead = holdReceipt();
  let held = false;
  async function* leadText() { yield "Reviewing. "; leadStarted.resolve(); await finishLead.promise; }
  const lead = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ request }) => {
    if (!held && JSON.stringify(request.body["messages"]).includes(foreground)) {
      held = true;
      return { kind: "text", text: "Foreground review completed.", textDeltas: leadText() };
    }
    return { kind: "text", text: "Report received." };
  } });
  let workerNode: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  const openReceipt = holdReceipt(), sendReceipt = holdReceipt();
  const tasks = ["Inspect the first assignment", "Inspect the second assignment"] as const;
  const assignedInput = "Hold this Lead assignment", humanInput = "Hold this execution operator input";
  const assignedStarted = holdReceipt(), finishAssigned = holdReceipt(), humanStarted = holdReceipt(), finishHuman = holdReceipt();
  const interruptApplied = holdReceipt(), interruptReceipt = holdReceipt();
  try {
    workerNode = await RealPiSystemFixture.start({ enableInternalServer: true, providerSupportsThinking: true, providerResponder: async ({ request }) => {
      const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
      if (messages.at(-1)?.role !== "user") return { kind: "text", text: "Report delivered." };
      const last = JSON.stringify(messages.at(-1));
      if (last.includes(assignedInput)) { assignedStarted.resolve(); await finishAssigned.promise; return { kind: "text", text: "Original finished." }; }
      if (last.includes(humanInput)) { humanStarted.resolve(); await finishHuman.promise; return { kind: "text", text: "Private operator result." }; }
      const prompt = JSON.stringify(messages);
      const workerId = /Worker \((worker-[a-f0-9]{64})\)/u.exec(prompt)?.[1];
      const task = tasks.findIndex(value => JSON.stringify(messages.at(-1)).includes(value));
      if (!workerId || task < 0) return { kind: "text", text: "No assignment." };
      return { kind: "tool", name: reportTool, callId: "native-report-" + task, arguments: { worker_id: workerId, message: "original report " + task, delivery: "steer" } };
    } });
    const execution = workerNode;
    const owner = await lead.pair("Lead owner", contract.DeviceKind.DESKTOP);
    const peer = await lead.pair("Worker computer", contract.DeviceKind.SERVICE);
    const operator = await execution.pair("Worker operator", contract.DeviceKind.DESKTOP);
    for (const actor of [owner, operator]) await mutate(actor, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer);
    await allowWorkerModel(operator);

    const directory = join(await realpath(execution.rootDirectory), "agent");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const config = { controllerOrigin: lead.baseUrl, controllerServerId: lead.application.serverId, connectionId: peer.connectionId,
      deviceId: peer.deviceId, stateDirectory: directory, credentialPath: join(directory, "credential") };
    await writePrivateFixture(config.credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(execution.application, config);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Original Lead"
    })));
    const generation = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const api = owner.clients.collaboration;
    const goal = (await api.createCollaborationGoal({ operationId: "create-goal", leadSessionId: sessionId, expectedSessionGeneration: generation,
      title: "Remote review", objective: "Inspect both assignments" })).tree!.goal!;
    const control = (await owner.clients.queue.getQueueControl({ sessionId })).queueControl!;
    const paused = await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation(control));
    expect(paused.state, paused.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const scope = { goalId: goal.goalId, callerLeadSessionId: sessionId };
    const devices = await waitFor(() => api.listCollaborationExecutionTargets(scope), list => list.devices.some(item => item.route?.targetDeviceId === peer.deviceId), "the Service device route", 35_000);
    const device = devices.devices.find(item => item.route?.targetDeviceId === peer.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    expect(catalog).toMatchObject({ serverId: execution.application.serverId, supportsWorkerCommands: true });
    const project = catalog.targets.find(item => item.targetId === targetId && item.backendId === "pi");
    expect(project?.models).toContainEqual(expect.objectContaining({ providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortIds: expect.arrayContaining(["low"]) }));
    expect(project!.permissionModes).toContain(contract.PermissionMode.ASK);
    const executor = execution.application.pairedWorkerExecution!;
    const execute = executor.execute.bind(executor);
    vi.spyOn(executor, "execute").mockImplementation(async (...args) => {
      const receipt = await execute(...args);
      if (args[2].kind === "open") await openReceipt.promise;
      if (args[2].kind === "send") await sendReceipt.promise;
      if (args[2].kind === "interrupt" && args[2].operationId === "interrupt-original") {
        interruptApplied.resolve(); await interruptReceipt.promise;
      }
      return receipt;
    });
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "open-assigned", command: { case: "open", value: {
      expectedGoalRevision: goal.revision, device, label: "Reviewer", role: "review", initialTask: tasks[0],
      project: { ...model, modelId: REAL_PI_MODEL_ID, targetId, targetRevision: project!.revision, backendGeneration: project!.backendGeneration, serverId: catalog.serverId, effort: "low" }
    } } });
    const readWorker = async () => (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree?.pairedWorkers[0];
    const opening = api.managePairedWorker(open);
    void opening.catch(() => {});
    const worker = await waitFor(readWorker, row => row?.state === "opening", "the original opening Worker");
    expect(worker?.executionDeviceReachable).toBe(true);
    const observer = await lead.pair("Other Lead reader", contract.DeviceKind.DESKTOP);
    const observed = (await observer.clients.collaboration.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree?.pairedWorkers[0];
    expect(observed?.workerId).toBe(worker!.workerId);
    expect(observed?.executionDeviceReachable).toBeUndefined();
    expect(observed?.executionTurnRunning).toBeUndefined();
    expect(lead.application.store.findSession(worker!.sessionId)).toBeUndefined();
    const observeReport = async (index: number) => {
      const output = await waitForNativeReport(execution, operator, worker!.sessionId, "native-report-" + index);
      const report = lead.application.store.listQueueItems({ sessionId }).find(item => item.body.text === "[From Reviewer]\noriginal report " + index);
      expect(report).toBeDefined();
      expect(output).toContain(report!.id);
      expect(output?.replaceAll('\\"', '"')).toMatch(index ? /"delivery"\s*:\s*"steered"/u : /"delivery"\s*:\s*"queue"/u);
      if (index === 0) expect(output?.replaceAll('\\"', '"')).toMatch(/"steer_fallback_reason"\s*:\s*"INPUT_BOUNDARY_BUSY"/u);
      else expect(output).not.toContain("steer_fallback_reason");
      return report!;
    };
    const queuedReport = await observeReport(0);
    expect(queuedReport).toMatchObject({ disposition: "prompt", state: "accepted" });
    expect(execution.application.store.getSession(worker!.sessionId).descriptor).toMatchObject({ effort: "low", fastMode: false, permissionMode: "ask" });
    expect((await readWorker())?.state).toBe("opening");
    openReceipt.resolve();
    const ready = (await opening).worker!;
    expect(ready.project).toMatchObject({ effort: "low", fastMode: false, ultrafastMode: false });
    const executionDirectory = execution.application.store.getTarget(targetId).descriptor.workspaceRoot;
    expect(ready.openedProfile).toMatchObject({ workingDirectory: executionDirectory, effort: "low",
      permissionMode: contract.PermissionMode.ASK, fastMode: false, ultrafastMode: false });
    expect(ready.openedProfile?.workingDirectory).not.toBe(lead.application.store.getTarget(targetId).descriptor.workspaceRoot);
    expect((await observer.clients.collaboration.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId }))
      .tree?.pairedWorkers[0]?.openedProfile).toBeUndefined();
    const heldControl = (await owner.clients.queue.getQueueControl({ sessionId })).queueControl!;
    expect((await submit(owner.clients.operation, owner.connectionId, resumeQueueMutation(heldControl))).state).toBe(contract.OperationState.SUCCEEDED);
    await waitFor(async () => lead.application.store.getQueueItem(queuedReport.id).state, state => state === "completed", "the paused Lead report to settle");
    const leadRun = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId, sendInputMutation(sessionId, generation, foreground)));
    await leadStarted.promise;
    const active = await waitFor(async () => lead.application.store.findQueueItemByRunId(sessionId, leadRun), row => row?.state === "backend_accepted", "the original active Lead input");
    const send = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "send-original", command: { case: "update", value: {
      workerId: ready.workerId, expectedRevision: ready.revision, action: { case: "send", value: tasks[1] }
    } } });
    const sending = api.managePairedWorker(send);
    void sending.catch(() => {});
    const steered = await observeReport(1);
    expect(steered).toMatchObject({ disposition: "steer", backendAcceptedAt: expect.any(Number), body: {
      nativeSteerTarget: { queueItemId: active!.id, attemptId: active!.attemptId, runId: leadRun } } });
    expect(lead.application.store.getQueueItem(active!.id).state).toBe("backend_accepted");
    finishLead.resolve();
    await waitFor(async () => lead.providerRequests.some(request => JSON.stringify(request.body["messages"]).includes("[From Reviewer]\\noriginal report 1")),
      Boolean, "the original Lead model to receive the remote same-turn report");
    const sent = await readWorker();
    expect(sent).toMatchObject({ state: "sending", executionDeviceReachable: true });
    const closed = agent.close();
    await waitFor(() => api.listCollaborationExecutionTargets(scope),
      list => !list.devices.some(item => item.route?.targetDeviceId === peer.deviceId), "the interrupted route to retire", 15_000);
    sendReceipt.resolve();
    await closed;
    await sending.catch(() => {});
    expect(await readWorker()).toMatchObject({ state: "sending", revision: sent!.revision, lastQueueItemId: ready.lastQueueItemId,
      executionDeviceReachable: false, openedProfile: ready.openedProfile });
    agent = await startServiceDevicePeerAgent(execution.application, config);
    const restored = await waitFor(readWorker, row => row?.state === "ready" && row.lastQueueItemId !== ready.lastQueueItemId, "the original assignment receipt after reconnect", 35_000);
    expect(restored?.executionDeviceReachable).toBe(true);
    const { executionTurnRunning: _live, ...storedReceipt } = restored!;
    expect((await api.managePairedWorker(send)).worker).toEqual(storedReceipt);
    expect(execution.application.store.listQueueItems({ sessionId: ready.sessionId }).map(item => item.body.text).sort()).toEqual([...tasks].sort());
    expect(lead.application.store.listQueueItems({ sessionId }).map(item => item.id).sort()).toEqual([queuedReport.id, active!.id, steered.id].sort());
    const update = (operationId: string, revision: bigint, kind: "send" | "interrupt", message: string) =>
      create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId, command: { case: "update", value: {
        workerId: ready.workerId, expectedRevision: { value: revision }, action: { case: kind, value: message }
      } } });
    const assigned = (await api.managePairedWorker(update("held-assignment", restored!.revision!.value, "send", assignedInput))).worker!;
    await assignedStarted.promise;
    const store = execution.application.store, originalItem = store.getQueueItem(assigned.lastQueueItemId);
    expect(await readWorker()).toMatchObject({ state: "ready", executionTurnRunning: true });
    const abort = vi.spyOn(execution.application.sessionHost, "abort");
    const replace = update("interrupt-original", assigned.revision!.value, "interrupt", "Replacement for the original assignment");
    const replacing = api.managePairedWorker(replace); void replacing.catch(() => {});
    await interruptApplied.promise;
    expect(abort).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledWith(ready.sessionId, originalItem.runId, expect.any(Function));
    const cut = agent.close();
    await waitFor(() => api.listCollaborationExecutionTargets(scope), list => !list.devices.some(item => item.route?.targetDeviceId === peer.deviceId), "the route with the missing interrupt receipt to retire");
    interruptReceipt.resolve(); finishAssigned.resolve(); await cut; await replacing.catch(() => {});
    expect(await readWorker()).toMatchObject({ state: "sending", executionDeviceReachable: false });
    agent = await startServiceDevicePeerAgent(execution.application, config);
    const recovered = (await waitFor(readWorker, row => row?.lastInterrupt?.operationId === replace.operationId, "the admitted replacement receipt after reconnect", 35_000))!;
    const receipt = (await api.managePairedWorker(replace)).interruptReceipt!;
    expect(receipt).toMatchObject({ operationId: replace.operationId, queueItemId: recovered.lastQueueItemId });
    expect([contract.CollaborationInterruptStopOutcome.STOPPED, contract.CollaborationInterruptStopOutcome.REQUESTED]).toContain(receipt.stopOutcome);
    expect(recovered.lastInterrupt).toEqual(receipt);
    await waitFor(async () => store.getRun(originalItem.runId).descriptor, run => run.state === "aborted", "termination of the original assigned Run");
    expect(store.getRun(originalItem.runId).descriptor.activeAttemptId).toBe(originalItem.attemptId);
    expect(store.listQueueItems({ sessionId: ready.sessionId }).filter(item => item.body.text === "Replacement for the original assignment").map(item => item.id)).toEqual([receipt.queueItemId]);
    const workerGeneration = (await operator.clients.session.getSession({ sessionId: ready.sessionId })).session!.nativeBinding!.runtimeGeneration;
    const human = queueRunIdFrom(await submit(operator.clients.operation, operator.connectionId, sendInputMutation(ready.sessionId, workerGeneration, humanInput)));
    await humanStarted.promise;
    const parallel = await api.managePairedWorker(update("interrupt-over-operator", recovered.revision!.value, "interrupt", "Wait for the operator"));
    expect(parallel.interruptReceipt).toMatchObject({ operationId: "interrupt-over-operator", queueItemId: parallel.worker!.lastQueueItemId, stopOutcome: contract.CollaborationInterruptStopOutcome.NOT_RUNNING });
    expect(store.getRun(human).descriptor.endedAt).toBeUndefined();
    expect((await api.managePairedWorker(replace)).interruptReceipt).toEqual(receipt);
    expect(abort).toHaveBeenCalledTimes(1);
    finishHuman.resolve();
    await waitFor(async () => store.getRun(human).descriptor, run => run.state === "completed", "the operator's original input to finish");
  } finally {
    openReceipt.resolve(); sendReceipt.resolve(); interruptReceipt.resolve(); finishAssigned.resolve(); finishHuman.resolve(); finishLead.resolve();
    try { await agent?.close(); } finally { try { await workerNode?.close(); } finally { await lead.close(); } }
  }
});

it("recovers the original paired Worker's final reply after definite report refusals and two offline restarts", { timeout: 180_000 }, async () => {
  const task = "Produce the assigned public result", assignedReply = "Result of the original Lead assignment.";
  const localInput = "A separate question from the execution operator", localReply = "Only the execution operator receives this answer.";
  const reports = [{ callId: "refused-native-report", message: "The unaccepted explicit report." },
    { callId: "rolled-back-native-report", message: "The explicit report rolled back during admission." }] as const;
  let nextReport = 0;
  const executing = holdReceipt(), release = holdReceipt(), loseOpenReceipt = holdReceipt();
  const taskActivityLifetime = new AbortController();
  let lead = await RealPiSystemFixture.start({ enableInternalServer: true });
  let execution: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  try {
    execution = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: async ({ request }) => {
      const messages = request.body["messages"] as Array<{ role: string }>;
      const last = messages.at(-1);
      const lastText = JSON.stringify(last ?? null);
      if (lastText.includes(localInput)) return { kind: "text", text: localReply };
      const workerId = /Worker \((worker-[a-f0-9]{64})\)/u.exec(JSON.stringify(messages))?.[1];
      const report = reports[nextReport];
      if (workerId && report && (last?.role !== "user" || lastText.includes(task))) {
        nextReport++;
        return { kind: "tool", name: reportTool, callId: report.callId, arguments: { worker_id: workerId, message: report.message } };
      }
      if (last?.role !== "user") { executing.resolve(); await release.promise; return { kind: "text", text: assignedReply }; }
      throw new Error("Unexpected native Worker input.");
    } });
    const owner = await lead.pair("Lead owner", contract.DeviceKind.DESKTOP), peer = await lead.pair("Worker node", contract.DeviceKind.SERVICE);
    const operator = await execution.pair("Worker operator", contract.DeviceKind.DESKTOP);
    for (const actor of [owner, operator]) await mutate(actor, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer); await allowWorkerModel(operator);
    const directory = join(await realpath(execution.rootDirectory), "agent");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const config = { controllerOrigin: lead.baseUrl, controllerServerId: lead.application.serverId, connectionId: peer.connectionId,
      deviceId: peer.deviceId, stateDirectory: directory, credentialPath: join(directory, "credential") };
    await writePrivateFixture(config.credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(execution.application, config);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Lead" })));
    const generation = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const api = owner.clients.collaboration;
    const goal = (await api.createCollaborationGoal({ operationId: "settlement-goal", leadSessionId: sessionId, expectedSessionGeneration: generation,
      title: "Offline result", objective: task })).tree!.goal!;
    const phone = await lead.pair("Lead task list", contract.DeviceKind.MOBILE);
    const activityStream = phone.clients.taskActivity.watchTaskActivity({}, {
      signal: taskActivityLifetime.signal, timeoutMs: 60_000
    })[Symbol.asyncIterator]();
    const waitForLeadActivity = async (active: boolean) => {
      for (;;) {
        const next = await activityStream.next();
        if (next.done) throw new Error("The Lead activity subscription ended.");
        const state = next.value.state;
        if (state && state.activeCollaborationLeadSessionIds.includes(sessionId) === active) return state;
      }
    };
    expect((await waitForLeadActivity(false)).activeCollaborationLeadSessionIds).toEqual([]);
    const paused = await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation((await owner.clients.queue.getQueueControl({ sessionId })).queueControl!));
    expect(paused.state).toBe(contract.OperationState.SUCCEEDED);
    const scope = { goalId: goal.goalId, callerLeadSessionId: sessionId };
    const devices = await waitFor(() => api.listCollaborationExecutionTargets(scope), list => list.devices.some(item => item.route?.targetDeviceId === peer.deviceId), "the Service device route", 35_000);
    const device = devices.devices.find(item => item.route?.targetDeviceId === peer.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    const project = catalog.targets.find(item => item.targetId === targetId && item.backendId === "pi")!;
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "settlement-assignment", command: { case: "open", value: {
      expectedGoalRevision: goal.revision, device, label: "Reviewer", role: "review", initialTask: task,
      project: { ...model, modelId: REAL_PI_MODEL_ID, targetId, targetRevision: project.revision, backendGeneration: project.backendGeneration, serverId: catalog.serverId }
    } } });
    const executor = execution.application.pairedWorkerExecution!, apply = executor.execute.bind(executor);
    vi.spyOn(executor, "execute").mockImplementation(async (...args) => {
      const observed = await apply(...args);
      if (args[2].operationId === open.operationId) await loseOpenReceipt.promise;
      return observed;
    });
    const enqueue = lead.application.sessionHost.enqueueServiceInput.bind(lead.application.sessionHost);
    let refusedOperationId: string | undefined, rolledBackOperationId: string | undefined;
    const rejectReport = vi.spyOn(lead.application.sessionHost, "enqueueServiceInput").mockImplementation(input => {
      if (input.pairedWorkerReport && input.collaborationReportOrigin?.body === reports[0].message) {
        refusedOperationId = input.operationId;
        throw new Error("The Lead refused the original admission before it wrote a queue item.");
      }
      if (input.pairedWorkerReport && input.collaborationReportOrigin?.body === reports[1].message) {
        rolledBackOperationId = input.operationId;
        return enqueue({ ...input, onAdmitted: (store, receipt) => {
          input.onAdmitted?.(store, receipt);
          throw new Error("The Lead rolled back the admitted queue item before committing.");
        } });
      }
      return enqueue(input);
    });
    const opening = api.managePairedWorker(open); void opening.catch(() => {});
    const worker = (await waitFor(async () => (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree?.pairedWorkers[0],
      value => value?.state === "opening", "the unconfirmed original Worker"))!;
    for (const report of reports) {
      const rejected = await waitForNativeReport(execution, operator, worker.sessionId, report.callId, true);
      expect(rejected).toContain("The Lead did not accept this report.");
    }
    expect(refusedOperationId).toBeTruthy();
    expect(lead.application.store.findOperation(refusedOperationId!)).toBeUndefined();
    expect(rolledBackOperationId).toBeTruthy();
    expect(lead.application.store.findOperation(rolledBackOperationId!)).toMatchObject({
      kind: "service_send_input", status: "failed", completionMode: "transactional"
    });
    await executing.promise;
    const readActivity = async () => (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree?.pairedWorkers[0];
    const working = await waitFor(readActivity, row => row?.executionTurnRunning === true, "the native Pi turn waiting for its provider");
    expect(working).toMatchObject({ state: "opening", revision: worker.revision, executionDeviceReachable: true, lastQueueItemId: "" });
    expect((await waitForLeadActivity(true)).activeCollaborationLeadSessionIds).toEqual([sessionId]);
    expect((await owner.clients.session.getSession({ sessionId })).session?.state).not.toBe(contract.SessionState.RUNNING);
    const closed = agent.close();
    await waitFor(() => api.listCollaborationExecutionTargets(scope), list => !list.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "the offline route", 15_000);
    const offline = await readActivity();
    expect(offline).toMatchObject({ state: "opening", revision: worker.revision, executionDeviceReachable: false });
    expect(offline?.executionTurnRunning).toBeUndefined();
    expect((await waitForLeadActivity(false)).activeCollaborationLeadSessionIds).toEqual([]);
    taskActivityLifetime.abort();
    loseOpenReceipt.resolve(); await closed; await opening.catch(() => {}); agent = undefined; release.resolve();
    const before = execution.application.store;
    const [assigned] = before.listQueueItems({ sessionId: worker.sessionId });
    if (!assigned) throw new Error("Missing original Worker assignment.");
    await waitFor(async () => before.getRun(assigned.runId).descriptor.state, state => state === "completed", "the offline original native turn", 25_000);
    const executionSession = (await operator.clients.session.getSession({ sessionId: worker.sessionId })).session!;
    const source = { deviceName: "Lead owner", leadTitle: "Lead" };
    expect(executionSession.pairedWorkerOrigin).toMatchObject({ released: false, source });
    expect(execution.application.collaborationTools!.toolsForSession(worker.sessionId).map(tool => tool.name)).toContain("send_to_lead");
    const generationB = executionSession.nativeBinding!.runtimeGeneration;
    const human = queueRunIdFrom(await submit(operator.clients.operation, operator.connectionId, sendInputMutation(worker.sessionId, generationB, localInput)));
    await waitFor(async () => before.getRun(human).descriptor.state, state => state === "completed", "the independent operator turn", 25_000);
    expect(before.listEvents({ sessionId: worker.sessionId }).some(event => event.runId === human && event.payload.type === "message_complete"
      && event.payload.blocks.some(block => block.kind === "text" && block.text === localReply))).toBe(true);
    expect(lead.application.store.listQueueItems({ sessionId })).toHaveLength(0);
    rejectReport.mockRestore();
    const reopen = async (fixture: RealPiSystemFixture) => {
      await fixture.close({ removeRoot: false });
      return RealPiSystemFixture.start({ rootDirectory: fixture.rootDirectory, persistedProviderPort: fixture.providerPort, enableInternalServer: true });
    };
    lead = await reopen(lead); execution = await reopen(execution);
    expect((await execution.clients(operator.authKey).session.getSession({ sessionId: worker.sessionId })).session?.pairedWorkerOrigin)
      .toEqual(executionSession.pairedWorkerOrigin);
    const query = { workerId: worker.workerId, goalId: goal.goalId, leadSessionId: sessionId, executionServerId: execution.application.serverId,
      sessionId: worker.sessionId, queueItemId: assigned.id, operationId: open.operationId };
    const restored = await lead.clients(owner.authKey).collaboration.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId });
    expect(restored.tree!.pairedWorkers[0]).toMatchObject({ state: "opening", lastQueueItemId: "" });
    expect(execution.application.pairedWorkerExecution!.settlement(config.controllerServerId, owner.deviceId, query))
      .toMatchObject({ state: "reply", body: assignedReply });
    const lostProfile = vi.spyOn(execution.application.pairedWorkerExecution!, "openProfile")
      .mockImplementationOnce(() => { throw new Error("Opening profile observation interrupted"); });
    agent = await startServiceDevicePeerAgent(execution.application, { ...config, controllerOrigin: lead.baseUrl });
    const received = await waitFor(async () => lead.application.store.listQueueItems({ sessionId }), rows => rows.length > 0, "the reconciled native Worker reply", 35_000);
    expect(received.map(row => row.body.text)).toEqual(["[From Reviewer]\n" + assignedReply]);
    expect(lead.application.store.getOperation(received[0]!.operationId).body).toMatchObject({ pairedWorkerReport: { assignmentOperationId: open.operationId },
      collaborationReportOrigin: { workerId: worker.workerId, workerSessionId: worker.sessionId, body: assignedReply } });
    const confirmed = (await lead.clients(owner.authKey).collaboration.managePairedWorker(open)).worker!;
    expect(confirmed).toMatchObject({ state: "ready", lastQueueItemId: assigned.id });
    expect(lostProfile).toHaveBeenCalledOnce(); lostProfile.mockRestore();
    expect(confirmed.openedProfile).toBeUndefined();
    expect(execution.application.store.listQueueItems({ sessionId: worker.sessionId })).toHaveLength(2);
    expect(execution.providerRequests).toHaveLength(0);
    await agent.close(); agent = undefined;
    lead = await reopen(lead);
    agent = await startServiceDevicePeerAgent(execution.application, { ...config, controllerOrigin: lead.baseUrl });
    await waitFor(() => lead.clients(owner.authKey).devicePeer.listDevicePeers({}), list => list.peers.some(row => row.route?.targetDeviceId === peer.deviceId), "the restored settled route", 35_000);
    const recovered = await waitFor(async () => (await lead.clients(owner.authKey).collaboration.getCollaborationGoal({
      goalId: goal.goalId, viewerSessionId: sessionId })).tree?.pairedWorkers[0], row => Boolean(row?.openedProfile), "the original admitted profile on reconnect", 25_000);
    expect(recovered).toMatchObject({ state: "ready", revision: confirmed.revision, workerId: confirmed.workerId, lastQueueItemId: assigned.id, executionTurnRunning: false,
      openedProfile: { workingDirectory: execution.application.store.getTarget(targetId).descriptor.workspaceRoot, permissionMode: contract.PermissionMode.ASK } });
    expect(execution.application.store.listQueueItems({ sessionId: worker.sessionId })).toHaveLength(2);
    expect(execution.providerRequests).toHaveLength(0);
    expect(lead.application.store.listQueueItems({ sessionId }).map(row => row.id)).toEqual([received[0]!.id]);
    expect(lead.application.store.listSettings("service", "paired-worker-awaiting-reports-v1")).toHaveLength(0);
    const releaseWorker = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "release-original-worker-after-restart",
      command: { case: "update", value: { workerId: worker.workerId, expectedRevision: confirmed.revision, action: { case: "release", value: true } } } });
    await expect(lead.clients(peer.authKey).collaboration.managePairedWorker(releaseWorker)).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect((await execution.clients(operator.authKey).session.getSession({ sessionId: worker.sessionId })).session?.pairedWorkerOrigin)
      .toMatchObject({ released: false, source });
    const restoredApi = lead.clients(owner.authKey).collaboration;
    const released = await restoredApi.managePairedWorker(releaseWorker);
    expect(released.worker).toMatchObject({ workerId: worker.workerId, state: "released" });
    expect((await restoredApi.managePairedWorker(releaseWorker)).worker).toEqual(released.worker);
    expect((await execution.clients(operator.authKey).session.getSession({ sessionId: worker.sessionId })).session?.pairedWorkerOrigin)
      .toMatchObject({ released: true, source });
  } finally {
    taskActivityLifetime.abort();
    release.resolve(); loseOpenReceipt.resolve();
    try { await agent?.close(); } finally { try { await execution?.close({ removeRoot: true }); } finally { await lead.close({ removeRoot: true }); } }
  }
});

it("resumes the original native Worker and its accepted assignment on a restarted execution computer", { timeout: 180_000 }, async () => {
  const lead = await RealPiSystemFixture.start({ enableInternalServer: true });
  let execution: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  try {
    execution = await RealPiSystemFixture.start({ enableInternalServer: true });
    const owner = await lead.pair("Lead owner", contract.DeviceKind.DESKTOP), peer = await lead.pair("Worker node", contract.DeviceKind.SERVICE);
    const operator = await execution.pair("Worker operator", contract.DeviceKind.DESKTOP);
    for (const actor of [owner, operator]) await mutate(actor, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer); await allowWorkerModel(operator);
    const directory = join(await realpath(execution.rootDirectory), "agent");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const config = { controllerOrigin: lead.baseUrl, controllerServerId: lead.application.serverId, connectionId: peer.connectionId,
      deviceId: peer.deviceId, stateDirectory: directory, credentialPath: join(directory, "credential") };
    await writePrivateFixture(config.credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(execution.application, config);
    const leadId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Original Lead" })));
    const leadGeneration = (await owner.clients.session.getSession({ sessionId: leadId })).session!.nativeBinding!.runtimeGeneration;
    const api = owner.clients.collaboration, goal = (await api.createCollaborationGoal({ operationId: "cold-goal", leadSessionId: leadId,
      expectedSessionGeneration: leadGeneration, title: "Recover the same native Worker", objective: "Keep both assignments" })).tree!.goal!;
    const paused = await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation((await owner.clients.queue.getQueueControl({ sessionId: leadId })).queueControl!));
    expect(paused.state, paused.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const scope = { goalId: goal.goalId, callerLeadSessionId: leadId };
    const route = () => api.listCollaborationExecutionTargets(scope);
    const devices = await waitFor(route, list => list.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "the execution device", 35_000);
    const device = devices.devices.find(row => row.route?.targetDeviceId === peer.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    const project = catalog.targets.find(row => row.targetId === targetId && row.backendId === "pi")!;
    const opening = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "cold-open", command: { case: "open", value: {
      expectedGoalRevision: goal.revision, device, label: "Reviewer", role: "verification", initialTask: "Remember the first cold recovery assignment.",
      project: { ...model, modelId: REAL_PI_MODEL_ID, targetId, targetRevision: project.revision, backendGeneration: project.backendGeneration, serverId: catalog.serverId }
    } } });
    const worker = (await api.managePairedWorker(opening)).worker!;
    const sessionId = worker.sessionId, first = execution.application.store.getSession(sessionId).descriptor;
    const reports = () => lead.application.store.listQueueItems({ sessionId: leadId });
    await waitFor(async () => reports(), rows => rows.some(row => row.body.text.includes(REAL_PI_RESPONSE_TEXT)), "the first native assignment's reply", 30_000);
    const incoming = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "cold-queued", command: { case: "update", value: {
      workerId: worker.workerId, expectedRevision: worker.revision, action: { case: "send", value: "Continue the original assignment after recovery." }
    } } });
    const hold = await submit(operator.clients.operation, operator.connectionId, pauseQueueMutation((await operator.clients.queue.getQueueControl({ sessionId })).queueControl!));
    expect(hold.state, hold.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const queued = (await api.managePairedWorker(incoming)).worker!;
    const pending = execution.application.store.getQueueItem(queued.lastQueueItemId);
    expect(pending.state).toBe("accepted"); expect(execution.providerRequests).toHaveLength(1);
    // Older executors kept only the product generation established at open.
    const executionStore = execution.application.store, executor = execution.application.pairedWorkerExecution!;
    const saved = executionStore.getSetting<Parameters<typeof executor.assertExecution>[0]>("service", "paired-worker-executions-v1", worker.workerId).value;
    const { nativeBinding, ...legacy } = saved;
    expect(legacy.sessionGeneration).toBe(first.binding.generation);
    expect(nativeBinding?.opaqueRef).toBe(first.binding.opaqueRef);
    executionStore.setSetting("service", "paired-worker-executions-v1", worker.workerId, legacy);
    await agent.close(); agent = undefined;
    const original = execution;
    await original.close({ removeRoot: false });
    execution = await RealPiSystemFixture.start({ rootDirectory: original.rootDirectory, persistedProviderPort: original.providerPort,
      port: Number(new URL(original.baseUrl).port), enableInternalServer: true });
    const store = execution.application.store, recoveredBackend = store.getBackend(first.backendId).descriptor;
    expect(BigInt(recoveredBackend.instanceGeneration)).toBeGreaterThan(project.backendGeneration);
    expect(store.getSession(sessionId).descriptor.binding).toEqual(first.binding);
    agent = await startServiceDevicePeerAgent(execution.application, config);
    await waitFor(route, list => list.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "the original execution route after restart", 35_000);
    expect((await api.managePairedWorker(incoming)).worker?.lastQueueItemId).toBe(pending.id);
    expect(execution.application.pairedWorkerExecution!.interruptPlan(config.controllerServerId, owner.deviceId, { kind: "interrupt_target", sessionId,
      workerId: worker.workerId, goalId: goal.goalId, leadSessionId: leadId, executionServerId: execution.application.serverId })).toEqual({ target: null });
    const resume = await submit(operator.clients.operation, operator.connectionId, resumeQueueMutation((await operator.clients.queue.getQueueControl({ sessionId })).queueControl!));
    expect(resume.state, resume.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const finished = await waitFor(async () => {
      const current = store.getQueueItem(pending.id);
      if (current.state === "failed") throw new Error(JSON.stringify(store.getRun(current.runId).descriptor.error));
      return current;
    }, row => row.state === "completed", "the original native Worker to resume its accepted assignment", 35_000);
    const resumed = store.getSession(sessionId).descriptor;
    expect(resumed.binding).toMatchObject({ opaqueRef: first.binding.opaqueRef, nativeSessionId: first.binding.nativeSessionId });
    expect(resumed.binding.generation).toBeGreaterThan(first.binding.generation);
    expect(finished).toMatchObject({ runId: pending.runId, operationId: pending.operationId, backendInstanceGeneration: recoveredBackend.instanceGeneration });
    await waitFor(async () => reports(), rows => rows.length === 2, "the native reply of the original accepted assignment");
    expect(reports()[1]!.body.text).toContain(REAL_PI_RESPONSE_TEXT);
    const fresh = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "cold-follow-up", command: { case: "update", value: {
      workerId: worker.workerId, expectedRevision: queued.revision, action: { case: "send", value: "Make the final receipt on the same Worker." }
    } } });
    const next = (await api.managePairedWorker(fresh)).worker!;
    await waitFor(async () => reports(), rows => rows.length === 3, "the new authorized assignment's reply");
    expect(reports()[2]!.body.text).toContain(REAL_PI_RESPONSE_TEXT);
    expect((await api.managePairedWorker(fresh)).worker?.lastQueueItemId).toBe(next.lastQueueItemId);
    expect(store.listQueueItems({ sessionId })).toHaveLength(3); expect(execution.providerRequests).toHaveLength(2);
    const restored = store.getSetting<typeof saved>("service", "paired-worker-executions-v1", worker.workerId).value;
    expect(restored.nativeBinding).toEqual(nativeBinding);
    execution.application.pairedWorkerExecution!.assertExecution(restored);
    await mutate(operator, { case: "restartBackend", value: { backendId: first.backendId } });
    expect(store.getBackend(first.backendId).descriptor.instanceGeneration).toBeGreaterThan(recoveredBackend.instanceGeneration);
    expect(() => execution!.application.pairedWorkerExecution!.assertExecution(restored)).toThrow("native authority changed");
    const replaced = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "cold-replaced", command: { case: "update", value: {
      workerId: worker.workerId, expectedRevision: next.revision, action: { case: "send", value: "This replaced Backend cannot receive the old grant." }
    } } });
    const held = (await api.managePairedWorker(replaced)).worker!;
    expect(held.lastQueueItemId).toBe(next.lastQueueItemId);
    expect(store.listQueueItems({ sessionId })).toHaveLength(3); expect(execution.providerRequests).toHaveLength(2);
  } finally { try { await agent?.close(); } finally { try { await execution?.close({ removeRoot: true }); } finally { await lead.close(); } } }
});

it("executes Workers through Desktop Main and the original Lead's native device tools", { timeout: 180_000 }, async () => {
  const task = "Inspect the Desktop assignment";
  let leadCall: { prompt: string; tool: string; callId: string; args: Record<string, unknown> } | undefined;
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerSupportsThinking: true, providerResponder: ({ request }) => {
    const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
    if (leadCall && messages.at(-1)?.role === "user" && JSON.stringify(messages.at(-1)).includes(leadCall.prompt)) {
      return { kind: "tool", name: leadCall.tool, callId: leadCall.callId, arguments: leadCall.args };
    }
    const workerId = /Worker \((worker-[a-f0-9]{64})\)/u.exec(JSON.stringify(messages))?.[1];
    if (workerId && messages.at(-1)?.role === "user" && JSON.stringify(messages.at(-1)).includes(task)) {
      return { kind: "tool", name: reportTool, callId: "desktop-native-report", arguments: { worker_id: workerId, message: "Desktop result" } };
    }
    return { kind: "text", text: "Done." };
  } });
  const abort = new AbortController();
  let route: Promise<unknown> | undefined;
  try {
    const owner = await fixture.pair("Lead owner");
    const connections = fixture.application.connections;
    const hostKey = "h".repeat(43);
    const issued = connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
      defaultDeviceName: "Managed Desktop", platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: hostKey });
    connections.confirmTrustedDesktopConnection(issued.connection.id, issued.authKey);
    const desktop = { deviceId: issued.connection.deviceId, connectionId: issued.connection.id, authKey: issued.authKey, clients: fixture.clients(issued.authKey) };
    await mutate(owner, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, desktop);
    await allowWorkerModel(desktop);
    const profile = { profileId: desktop.connectionId, deviceId: desktop.deviceId, serverId: fixture.application.serverId, origin: fixture.baseUrl, name: "Managed Desktop" };
    const { createDesktopHostedAgentDelegate } = await vi.importActual<{ createDesktopHostedAgentDelegate(options: {
      connection: typeof profile; readAuthKey(id: string): Promise<string | undefined>; readHostKey(id: string): Promise<string | undefined>;
      isAuthorityCurrent(connection: typeof profile): boolean;
    }): Promise<DevicePeerNativeAgentPort> }>("../../desktop/src/hosted-agent-delegate.js");
    const readAuthKey = async (id: string) => id === desktop.connectionId ? desktop.authKey : undefined;
    const readHostKey = async (id: string) => id === desktop.connectionId ? hostKey : undefined;
    const nativeAgents = await createDesktopHostedAgentDelegate({ connection: profile, readAuthKey, readHostKey,
      isAuthorityCurrent: candidate => !abort.signal.aborted && candidate.profileId === profile.profileId });
    expect(nativeAgents.supportsCollaborationWorkers).toBe(true);
    const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(fixture.rootDirectory, "desktop-recent.json"), nativeAgents });
    route = runNodeDevicePeerAgentRoute({ connection: { credentialId: desktop.connectionId, deviceId: desktop.deviceId,
      serverId: profile.serverId, origin: profile.origin, expectedDeviceKind: contract.DeviceKind.DESKTOP }, signal: abort.signal, executor,
      readAuthKey, readRouteAuthorization: readHostKey, readDefaultDeviceName: () => profile.name,
      isAuthorityCurrent: candidate => !abort.signal.aborted && candidate.credentialId === profile.profileId
    });
    void route.catch(() => {});
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Desktop Lead", permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS
    })));
    const generation = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const api = owner.clients.collaboration;
    const goal = (await api.createCollaborationGoal({ operationId: "desktop-goal", leadSessionId: sessionId, expectedSessionGeneration: generation,
      title: "Desktop review", objective: task })).tree!.goal!;
    const scope = { goalId: goal.goalId, callerLeadSessionId: sessionId };
    const list = await waitFor(() => api.listCollaborationExecutionTargets(scope), data => data.devices.some(row => row.route?.targetDeviceId === desktop.deviceId),
      "the committed Desktop device route", 30_000);
    const device = list.devices.find(row => row.route?.targetDeviceId === desktop.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    expect(catalog).toMatchObject({ serverId: profile.serverId, supportsWorkerCommands: true });
    const project = catalog.targets.find(row => row.targetId === targetId && row.backendId === "pi")!;
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "desktop-worker", command: { case: "open", value: {
      expectedGoalRevision: goal.revision, device, label: "Desktop reviewer", role: "review", initialTask: task,
      project: { ...model, serverId: profile.serverId, modelId: REAL_PI_MODEL_ID, targetId, targetRevision: project.revision, backendGeneration: project.backendGeneration,
        permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS }
    } } });
    const worker = (await api.managePairedWorker(open)).worker!;
    expect(worker).toMatchObject({ state: "ready", deviceId: desktop.deviceId, project: { permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS } });
    expect(fixture.application.store.getSession(worker.sessionId).descriptor.permissionMode).toBe("bypassPermissions");
    const workingDirectory = fixture.application.store.getTarget(targetId).descriptor.workspaceRoot;
    expect(worker.openedProfile, "controller receipt from Desktop").toMatchObject({ workingDirectory, permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS });
    expect(worker.openedProfile?.effort).toBe(fixture.application.store.getSession(worker.sessionId).descriptor.effort);
    const forwarded = { executionServerId: profile.serverId, workerSessionId: worker.sessionId, workerId: worker.workerId, goalId: goal.goalId,
      leadSessionId: sessionId, tool: "send_to_lead", assignmentOperationId: open.operationId, requestId: "a".repeat(64),
      argumentsJson: new TextEncoder().encode(JSON.stringify({ worker_id: worker.workerId, message: "unauthorized renderer" })) };
    await expect(desktop.clients.collaboration.forwardPairedWorkerTool(forwarded)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await waitForNativeReport(fixture, desktop, worker.sessionId, "desktop-native-report");
    expect(fixture.application.store.listQueueItems({ sessionId }).map(item => item.body.text)).toEqual(["[From Desktop reviewer]\nDesktop result"]);
    let serial = 0;
    const nativeLead = async (actor: PairedClient, name: string, args: Record<string, unknown>) => {
      const callId = "desktop-lead-" + ++serial;
      const prompt = "Use the requested Lead tool for step " + serial;
      leadCall = { callId, prompt, args, tool: "mcp__joko_collaboration__" + name };
      const sent = await submit(actor.clients.operation, actor.connectionId, sendInputMutation(sessionId, generation, prompt));
      expect(sent.state, sent.error?.message).toBe(contract.OperationState.SUCCEEDED);
      const runId = queueRunIdFrom(sent);
      await waitFor(async () => fixture.application.store.getRun(runId).descriptor, run => run.endedAt !== undefined, "Lead tool " + name, 25_000);
      const receipt = fixture.application.store.listEvents({ sessionId, order: "desc", limit: 150 }).flatMap(event =>
        event.runId === runId && event.payload.type === "tool_result" && event.payload.callId === callId ? [event.payload] : [])[0];
      expect(receipt, name).toBeDefined();
      expect(receipt!.isError, receipt!.output).toBe(false);
      return JSON.parse(receipt!.output) as Record<string, unknown>;
    };
    const other = await fixture.pair("Other Lead viewer");
    await mutate(desktop, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: other.deviceId, allowed: false } });
    expect(await nativeLead(other, "list_execution_targets", {})).toEqual({ devices: [] });
    const discovery = await nativeLead(owner, "list_execution_targets", {});
    expect(await nativeLead(owner, "get_paired_worker_queue_status", { worker_id: worker.sessionId })).toMatchObject({
      worker_id: worker.workerId, worker_session_id: worker.sessionId, reachable: true, is_working: false,
      queue_available: false, queued_count: null, queue_paused: null, queue: null, next_position: null
    });
    expect(discovery.workers).toEqual([{ worker_id: worker.workerId, device_id: desktop.deviceId, reachable: true, is_working: false, will_queue: false,
      working_directory: fixture.application.store.getTarget(targetId).descriptor.workspaceRoot }]);
    const devices = discovery.devices as { device: { targetDeviceId: string } }[];
    expect(devices.map(item => item.device.targetDeviceId)).toEqual([desktop.deviceId]);
    const nativeDevice = devices[0]!.device;
    const nativeCatalog = await nativeLead(owner, "list_execution_targets", { device: nativeDevice });
    expect(nativeCatalog.supports_working_directory).toBe(true);
    const targets = nativeCatalog.targets as { projects: {
      targetId: string; modelId: string }[] }[];
    const selected = targets.flatMap(row => row.projects).find(item => item.targetId === targetId && item.modelId === REAL_PI_MODEL_ID);
    expect(selected).toBeDefined();
    expect(nativeCatalog.targets).toContainEqual(expect.objectContaining({ model_options: expect.arrayContaining([
      expect.objectContaining({ modelId: REAL_PI_MODEL_ID, efforts: expect.arrayContaining(["low"]) })]) }));
    const reviewDirectory = join(await realpath(workingDirectory), "standby-review");
    await mkdir(reviewDirectory);
    const newWorker = (await nativeLead(owner, "create_paired_worker", { device: nativeDevice, project: selected, working_directory: reviewDirectory,
      expected_goal_revision: nativeCatalog.goal_revision, label: "Standby", role: "review", effort: "low" })).worker as {
      state: string; workerId: string; sessionId: string; revision: { value: string } };
    expect(newWorker.state).toBe("ready");
    expect(newWorker).toMatchObject({ openedProfile: { workingDirectory: reviewDirectory, effort: "low", permissionMode: "PERMISSION_MODE_ASK" } });
    expect(fixture.application.store.getSession(newWorker.sessionId).descriptor).toMatchObject({ effort: "low", permissionMode: "ask" });
    const stopped = await nativeLead(owner, "manage_paired_worker", { worker_id: newWorker.workerId, expected_revision: newWorker.revision.value, action: "stop" });
    expect(stopped.interrupt_receipt).toMatchObject({ stopOutcome: "COLLABORATION_INTERRUPT_STOP_OUTCOME_NOT_RUNNING" });
    expect(stopped.interrupt_receipt).not.toHaveProperty("queueItemId");
    expect(fixture.application.store.listQueueItems({ sessionId: newWorker.sessionId })).toHaveLength(0);
    const idle = stopped.worker as typeof newWorker;
    expect(idle).toMatchObject({ workerId: newWorker.workerId, sessionId: newWorker.sessionId, state: "ready" });
    const replaced = await nativeLead(owner, "manage_paired_worker", { worker_id: newWorker.workerId, expected_revision: idle.revision.value,
      action: "interrupt", message: "Review this replacement assignment." });
    const standby = replaced.worker as typeof newWorker & { lastQueueItemId: string };
    expect(replaced.interrupt_receipt).toMatchObject({ queueItemId: standby.lastQueueItemId, stopOutcome: "COLLABORATION_INTERRUPT_STOP_OUTCOME_NOT_RUNNING" });
    expect(fixture.application.store.getQueueItem(standby.lastQueueItemId).body.text).toBe("Review this replacement assignment.");
    const released = await nativeLead(owner, "manage_paired_worker", { worker_id: newWorker.workerId, expected_revision: standby.revision.value, action: "release" });
    expect(released.worker).toMatchObject({ workerId: newWorker.workerId, state: "released" });
    expect(released.worker).not.toHaveProperty("executionDeviceReachable");
    expect(released.worker).not.toHaveProperty("openedProfile");
    const desktopWorker = (await desktop.clients.session.getSession({ sessionId: newWorker.sessionId })).session!;
    expect(desktopWorker.pairedWorkerOrigin).toMatchObject({ released: true, source: { deviceName: "Lead owner",
      leadTitle: (await owner.clients.session.getSession({ sessionId })).session!.displayName } });
    expect(desktopWorker.archived).toBe(false);
    const bridge = fixture.application.collaborationTools!;
    expect(bridge.toolsForSession(newWorker.sessionId)).toEqual([]);
    const endedCall = await bridge.callTool("call_tool", { name: "read_lead", args: { worker_id: newWorker.workerId } }, undefined, {
      sessionId: newWorker.sessionId, targetId, generation: Number(desktopWorker.nativeBinding!.runtimeGeneration)
    });
    expect(endedCall).toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SCOPE" } });
    await expect(desktop.clients.collaboration.createCollaborationGoal({ operationId: "nested-on-released",
      leadSessionId: newWorker.sessionId, expectedSessionGeneration: desktopWorker.nativeBinding!.runtimeGeneration, title: "Nested", objective: "Create a nested Goal" }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(fixture.application.store.listEvents({ sessionId: newWorker.sessionId }).filter(event => event.traceId?.startsWith("collaboration-tool:manage_paired_worker:")
      && event.payload.type === "session_changed")).toHaveLength(1);
    const revision = (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree!.goal!.revision;
    if (open.command.case !== "open" || !open.command.value.project) throw new Error("Missing Desktop Worker request");
    const invalid = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "unavailable-worker-effort", command: { case: "open", value: {
      ...open.command.value, label: "Unavailable", expectedGoalRevision: revision, initialTask: "", project: { ...open.command.value.project, effort: "unavailable" }
    } } });
    const rejected = (await api.managePairedWorker(invalid)).worker!;
    expect(rejected).toMatchObject({ state: "released", openingRejected: true });
    expect(fixture.application.store.findSession(rejected.sessionId)).toBeUndefined();
    expect((await api.managePairedWorker(invalid)).worker).toEqual(rejected);
    const outside = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "outside-worker-project", command: contract.pairedWorkerOpenCommand({
      ...open.command.value, initialTask: "", label: "Outside directory",
      expectedGoalRevision: (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree!.goal!.revision
    }, fixture.rootDirectory) });
    const refusedDirectory = (await api.managePairedWorker(outside)).worker!;
    expect(refusedDirectory).toMatchObject({ state: "released", openingRejected: true });
    expect(fixture.application.store.findSession(refusedDirectory.sessionId)).toBeUndefined();
    expect((await api.managePairedWorker(outside)).worker).toEqual(refusedDirectory);
    const settings = desktop.clients.hostedAgent;
    const currentSettings = (await settings.getHostedAgentSettings({})).settings!;
    const limited = (await settings.updateHostedAgentSettings({ expectedRevision: currentSettings.revision,
      update: { case: "limits", value: { perDevice: 1, total: 16 } } })).settings!;
    const selectedOpen = open.command.value;
    const tryOpening = async (operationId: string) => create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId,
      command: { case: "open", value: { ...selectedOpen, initialTask: "", label: "Capacity reviewer",
        expectedGoalRevision: (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree!.goal!.revision } } });
    const full = await tryOpening("full-execution-computer");
    const refused = (await api.managePairedWorker(full)).worker!;
    expect(refused).toMatchObject({ state: "released", openingRejected: true });
    expect(fixture.application.store.findSession(refused.sessionId)).toBeUndefined();
    await settings.updateHostedAgentSettings({ expectedRevision: limited.revision, update: { case: "resetLimits", value: {} } });
    expect((await api.managePairedWorker(full)).worker).toEqual(refused);
    const fresh = (await api.managePairedWorker(await tryOpening("available-execution-computer"))).worker!;
    expect(fresh).toMatchObject({ state: "ready", openingRejected: false });
    expect(fresh.workerId).not.toBe(refused.workerId);
    expect(fixture.application.store.getSession(fresh.sessionId).descriptor.title).toBe("Capacity reviewer");
    await mutate(desktop, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: owner.deviceId, allowed: false } });
    await expect(api.listCollaborationExecutionTargets({ ...scope, device })).rejects.toBeDefined();
    const revokedRows = (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree!.pairedWorkers;
    expect(revokedRows).toHaveLength(6);
    expect(revokedRows.every(row => row.openedProfile === undefined && row.executionDeviceReachable === undefined && row.executionTurnRunning === undefined)).toBe(true);
  } finally {
    abort.abort();
    try { await route?.catch(() => {}); } finally { await fixture.close(); }
  }
});
