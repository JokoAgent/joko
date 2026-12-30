import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DeviceKind, ProviderGroupMemberKind, ProviderGroupStrategy, RunState } from "@joko/contracts";
import { startServiceDevicePeerAgent } from "@joko/orchestrator";
import { makeWindowsDirectoryPrivate, writePrivateFixture } from "@joko/testkit";
import { chromium, type Browser } from "playwright-core";
import { expect, it, vi } from "vitest";

import { authorizePeer } from "./device-peer-system-fixture.js";
import { pairMountedNode, reconnectSavedMountedNode, waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { allowWorkerModel } from "./paired-worker-service-process.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";

const mountedIt = process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

mountedIt("applies the browser's saved group speed to the next paired Pi request and restores the original choice", { timeout: 180_000 }, async () => {
  const local = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, enableInternalServer: true, workspaceTrusted: true });
  let browser: Browser | undefined, remote: RealPiSystemFixture | undefined;
  let agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  try {
    const app = local.application, providers = app.providers!;
    const key = { backendId: "pi", providerId: "openai-codex" };
    // Isolate the native subscription from external inference and usage endpoints.
    const localSend = vi.spyOn(app.adapters.find(adapter => adapter.id === "pi")!, "send")
      .mockRejectedValue(new Error("Only the paired model may receive a turn."));
    vi.spyOn(providers, "useProviderAccountUsageCredential").mockRejectedValue(new Error("No external usage service."));
    const expires = Date.now() + 3_600_000;
    await providers.writeNativeCredential({ providerId: key.providerId, expiresAt: expires, expectedCatalogGeneration: providers.generation,
      serializedCredential: JSON.stringify({ type: "oauth", access: "speed-fixture", refresh: "speed-refresh", accountId: "test-owner", expires }) });
    await app.refreshPiGeneration!();
    const model = app.sessionHost.listSelectableTaskModels("pi").find(row => row.providerId === key.providerId
      && row.supportsFastMode && row.thinkingLevels.includes("low"));
    if (!model) throw new Error("Missing the active native Pi subscription model.");
    const owner = await local.pair("Group owner", DeviceKind.DESKTOP);
    const peer = await local.pair("Group executor", DeviceKind.SERVICE);
    await authorizePeer(owner, peer);
    const host = remote = await RealPiSystemFixture.start({ enableInternalServer: true, workspaceTrusted: true });
    expect(host.application.serverId).not.toBe(app.serverId);
    const selection = { providerId: "openai-ccdd1122", modelId: model.modelId };
    await host.application.providers!.upsert({
      backendId: "pi", credentialOrigin: "", displayName: "Local OpenAI test route", kind: "local_keyless",
      enabled: true, supportsLogin: false, supportsLogout: false, supportsRefresh: false, credentialBindings: {},
      provider: { id: selection.providerId, api: "openai-completions", keyless: true, baseUrl: `http://127.0.0.1:${host.providerPort}/v1`,
        models: [{ id: selection.modelId, name: "Group execution model", contextWindow: 16384, maxTokens: 4096,
          reasoning: true, supportsFastMode: true }] }
    });
    await host.application.refreshPiGeneration!();
    await allowWorkerModel(await host.pair("Execution owner", DeviceKind.DESKTOP), selection);
    const stateDirectory = join(await realpath(host.rootDirectory), "group-agent");
    await mkdir(stateDirectory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(stateDirectory);
    const credentialPath = join(stateDirectory, "credential");
    await writePrivateFixture(credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(host.application, { controllerOrigin: local.baseUrl, controllerServerId: app.serverId,
      connectionId: peer.connectionId, deviceId: peer.deviceId, stateDirectory, credentialPath });
    const groups = owner.clients.providerGroup;
    const member = await waitFor(async () => {
      await owner.clients.backend.listBackends({});
      const { candidates } = await groups.listProviderGroupCandidates({ key });
      return candidates.find(row => row.available && row.remotelyEnabled && row.member?.nodeId === host.application.serverId
        && row.member.kind === ProviderGroupMemberKind.DEVICE && row.member.providerId === selection.providerId)?.member;
    }, Boolean, "the paired execution account", 30_000);
    if (!member) throw new Error("Missing the authorized model account.");
    const source = app.providerGroups!.sources().find(row => row.key === member.key);
    expect(source?.models.find(row => row.modelId === model.modelId)).toMatchObject({
      supportsFastMode: true, thinkingLevels: expect.arrayContaining(["low"])
    });
    const saved = await groups.updateProviderGroup({ key, expectedRevision: 0n, update: { case: "config",
      value: { strategy: ProviderGroupStrategy.ORDERED, autoSwitch: false, members: [member] } } });
    expect(saved.group).toMatchObject({ fastPolicySupported: true, revision: 1n });
    expect(saved.group?.config?.allowFast).toBeUndefined();
    const task = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      ...key, modelId: model.modelId, effortId: "low", targetId: "workspace-real-pi", displayName: "Paired group speed", fastMode: true
    })));
    const store = app.store;
    const turn = async (label: string, priority: boolean) => {
      const before = host.providerRequests.length;
      const generation = BigInt(store.getSession(task).descriptor.binding.generation);
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId, sendInputMutation(task, generation, label)));
      const terminal = await waitFor(() => owner.clients.run.getRun({ runId }), result => !!result.run
        && [RunState.SUCCEEDED, RunState.ABORTED, RunState.FAILED, RunState.CANCELLED].includes(result.run.state), label, 45_000);
      expect(terminal.run?.state, terminal.run?.error?.message).toBe(RunState.SUCCEEDED);
      expect(host.providerRequests).toHaveLength(before + 1);
      const body = host.providerRequests[before]!.body;
      expect(body["model"]).toBe(selection.modelId);
      expect(JSON.stringify(body["messages"])).toContain(label);
      expect(body["service_tier"]).toBe(priority ? "priority" : undefined);
      expect(app.providerGroups!.store.binding(task)?.memberKey).toBe(member.key);
      expect(store.getSession(task).descriptor.fastMode).toBe(true);
      expect(host.application.store.findSession(task)).toBeUndefined();
      expect(localSend).not.toHaveBeenCalled();
      expect(local.providerRequests).toHaveLength(0);
    };
    await turn("Start the paired review", true);
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await page.goto(local.baseUrl + "/#/settings/connections");
    await pairMountedNode(page, local, "Speed settings");
    const panel = page.getByRole("region", { name: "Provider groups", exact: true });
    const control = panel.getByRole("switch", { name: "Allow Fast Mode for this group", exact: true });
    const select = async (enabled: boolean) => {
      await panel.getByRole("combobox").first().selectOption(JSON.stringify([key.backendId, key.providerId]));
      await expect.poll(() => control.getAttribute("aria-checked"), { timeout: 15_000 }).toBe(String(enabled));
    };
    const change = async (allowFast: boolean, revision: bigint) => {
      await control.click();
      await panel.getByRole("button", { name: "Save group", exact: true }).click();
      await panel.getByText("Group saved.", { exact: true }).waitFor();
      expect((await groups.getProviderGroup({ key })).group).toMatchObject({ revision, config: { allowFast, members: [{ key: member.key }] } });
    };
    await select(true);
    await change(false, 2n);
    await turn("Continue at ordinary speed", false);
    await page.reload();
    await reconnectSavedMountedNode(page, local.baseUrl);
    await page.evaluate(() => { location.hash = "/settings/connections"; });
    await select(false);
    await change(true, 3n);
    await turn("Restore the original preference", true);
    expect(host.providerRequests).toHaveLength(3);
  } finally {
    await browser?.close();
    await local.application.hostedAgentSources?.releaseTransportSessions();
    await agent?.close();
    vi.restoreAllMocks();
    await Promise.all([remote?.close(), local.close()]);
  }
});
