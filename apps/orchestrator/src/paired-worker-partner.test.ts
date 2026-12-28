import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { createInProcessDevicePeerHarness, NodeDevicePeerAgentExecutor } from "@joko/device-peer";
import { DEFAULT_COLLABORATION_SETTINGS } from "@joko/runtime-governance";
import { OperationalStore, PartnerStore, TaskShareStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, expect, it } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { CollaborationPartners, PRIVATE_WORKER_RESOURCES_KEY } from "./collaboration-partners.js";
import { listCollaborationExecutionTargets, withCollaborationWorkerCatalog } from "./collaboration-peer-catalog.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { HostedAgentSettings } from "./hosted-agent-settings.js";
import { PairedWorkerController } from "./paired-worker-controller.js";
import { PairedWorkerExecution } from "./paired-worker-execution.js";
import { PartnerManager } from "./partner-manager.js";
import { SessionHost } from "./session-host.js";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createNode(withPartners = false) {
  const root = mkdtempSync(join(tmpdir(), "joko-paired-partner-"));
  const store = new OperationalStore(join(root, "store.db"));
  const artifacts = new ArtifactStore({
    rootDirectory: join(root, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [root],
  });
  await artifacts.initialize();
  const profile = {
    ...PI_LIKE_PROFILE,
    capabilities: PI_LIKE_PROFILE.capabilities.map(value =>
      value.key === "permission.modes" ? { ...value, options: ["ask", "auto"] } : value,
    ),
  };
  const adapter = new FakeBackendAdapter(profile);
  const host = new SessionHost(store, artifacts, [adapter]);
  await host.initialize();
  await host.registerTarget({
    id: "target-one",
    backendId: PI_LIKE_PROFILE.id,
    displayName: "Workspace",
    workspaceRoot: root,
    managed: true,
    trusted: true,
  });
  const connection = store.createConnection({
    id: "bootstrap-connection",
    name: "Bootstrap",
    authKeyDigest: "bootstrap-digest",
  });
  const created = await host.createSession({
    operationId: "lead-session-create",
    connection,
    targetId: "target-one",
    title: "Lead Task",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
  });
  const leadSessionId = created.value.sessionId;
  const leadGeneration = store.getSession(leadSessionId).descriptor.binding.generation;
  const partnerStore = withPartners ? new PartnerStore(join(root, "partners.db")) : undefined;
  const partnerManager = partnerStore
    ? new PartnerManager({
        store: partnerStore,
        operationalStore: store,
        sessionHost: host,
        homesRoot: join(root, "partner-homes"),
        workspaceService: { register: async input => input, unregister: () => undefined },
      })
    : undefined;
  const collaborationPartners = partnerStore
    ? new CollaborationPartners(store, partnerStore, () => true, () => true)
    : undefined;
  const manager = new CollaborationGoalManager({
    store,
    sessionHost: host,
    partners: collaborationPartners,
    readSettings: () => DEFAULT_COLLABORATION_SETTINGS,
  });
  await manager.initialize();
  cleanups.push(async () => {
    await manager.close().catch(() => undefined);
    await host.dispose();
    partnerStore?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    host,
    manager,
    partnerStore,
    partnerManager,
    collaborationPartners,
    leadSessionId,
    leadGeneration,
  };
}

it("lists eligible execution-node Partners, binds private resources and refresh on paired Workers, and fences pause/shared-lead/stale-version", async () => {
  const a = await createNode(false);
  const b = await createNode(true);
  const { goal } = a.manager.createGoal({
    operationId: "paired-partner-goal",
    leadSessionId: a.leadSessionId,
    expectedSessionGeneration: a.leadGeneration,
    title: "Cross-node Partner team",
    objective: "Select and bind a Partner on the execution machine.",
  });

  const target = b.store.getTarget("target-one");
  const backend = b.store.getBackend(target.descriptor.backendId).descriptor;
  const model = backend.models[0]!;
  const architect = await b.partnerManager!.createPartner({
    requestId: "partner-architect-create",
    expectedDirectoryRevision: b.partnerStore!.directoryState().revision,
    displayName: "Architect",
    avatar: "mint-crane",
    identitySource: "You are the Architect partner.",
    templateId: "general",
    usesDirectoryDefaults: false,
    capabilities: {
      modelChain: [{ backendId: backend.id, providerId: model.providerId, modelId: model.modelId, effort: "medium", fastMode: false }],
      permissionMode: "ask",
      planMode: false,
    },
  });
  const paused = await b.partnerManager!.createPartner({
    requestId: "partner-paused-create",
    expectedDirectoryRevision: b.partnerStore!.directoryState().revision,
    displayName: "PausedBot",
    avatar: "mint-crane",
    identitySource: "Paused partner.",
    templateId: "general",
    usesDirectoryDefaults: false,
    capabilities: {
      modelChain: [{ backendId: backend.id, providerId: model.providerId, modelId: model.modelId, effort: "medium", fastMode: false }],
      permissionMode: "ask",
      planMode: false,
    },
  });
  b.partnerStore!.claimPartnerPause(paused.id, paused.revision);

  const pair = (deviceId: string) =>
    a.store.createConnection({
      id: deviceId,
      deviceId,
      name: deviceId,
      authKeyDigest: deviceId,
      device: { defaultName: deviceId, kind: "service", platform: process.platform },
    });
  const controller = pair("lead-controller");
  const agent = pair("partner-execution-node");
  a.store.setDeviceRemoteControlEnabled(agent.deviceId, true);

  const peers = new DevicePeerOwner({ store: a.store });
  const settings = new HostedAgentSettings(b.store);
  let updated = settings.update({ kind: "remote_control", enabled: true }, 0n);
  updated = settings.update({ kind: "provider", backendId: backend.id, providerId: model.providerId, enabled: true }, updated.revision);
  settings.update({ kind: "model_access", backendId: backend.id, providerId: model.providerId, modelIds: [model.modelId] }, updated.revision);

  const nodeId = "lead-node";
  const executionId = "partner-exec-node";
  const owner = new PairedWorkerController(a.store, peers, a.manager, () => DEFAULT_COLLABORATION_SETTINGS, nodeId, a.host);
  cleanups.push(async () => {
    await owner.close();
    peers.shutdown();
  });

  const execution = new PairedWorkerExecution(executionId, settings, b.host, undefined, b.collaborationPartners);
  execution.recoverAfterBackendStartup();
  const basePort = {
    async invoke(method: contract.HostedAgentPeerMethod) {
      if (method !== contract.HostedAgentPeerMethod.GET_CATALOG) throw new Error("Unexpected native method");
      return toBinary(
        contract.GetHostedAgentCatalogResponseSchema,
        create(contract.GetHostedAgentCatalogResponseSchema, {
          remoteControlEnabled: true,
          backends: [
            {
              nodeId: executionId,
              backendId: backend.id,
              instanceGeneration: BigInt(backend.instanceGeneration),
              providers: [
                {
                  providerId: model.providerId,
                  connected: true,
                  remoteInvocationEnabled: true,
                  models: [
                    {
                      key: { providerId: model.providerId, modelId: model.modelId },
                      displayName: model.displayName,
                      available: true,
                      outputModalities: [contract.ModelOutputModality.TEXT],
                      effortLevels: [],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      );
    },
    retire: async () => {},
  };
  const port = withCollaborationWorkerCatalog(basePort, executionId, settings, { owner: execution, controllerServerId: nodeId });
  const executor = new NodeDevicePeerAgentExecutor({
    recentDirectoriesPath: join(target.descriptor.workspaceRoot, "recent.json"),
    nativeAgents: port,
  });
  const harness = createInProcessDevicePeerHarness({
    targetDeviceId: agent.deviceId,
    capabilities: ["files", "process", "native_agents", "collaboration_workers"],
    agent: {
      async handle(frame, active) {
        let value: contract.DevicePeerAgentResult["payload"] | undefined;
        await executor.execute(frame.payload as contract.DevicePeerCommand, active, async result => {
          if (result.phase === contract.DevicePeerResponsePhase.COMPLETED) value = result.payload;
        });
        return { outcome: "completed", value };
      },
      retire: () => executor.retire(),
    },
  });
  peers.registerRoute(agent, harness.transport);

  const signal = () => AbortSignal.timeout(10_000);
  const listed = await listCollaborationExecutionTargets(
    peers,
    controller,
    create(contract.ListCollaborationExecutionTargetsRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId }),
    signal(),
    () => {},
  );
  const deviceRoute = listed.devices[0]!.route!;
  const catalogResponse = await listCollaborationExecutionTargets(
    peers,
    controller,
    create(contract.ListCollaborationExecutionTargetsRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId, device: deviceRoute }),
    signal(),
    () => {},
  );

  // Only the active ready local Partner appears in the execution catalog, and Partner home targets are excluded from projects.
  expect(catalogResponse.catalog!.targets.map(t => t.targetId)).toEqual(["target-one"]);
  expect(catalogResponse.catalog!.partners.map(p => ({ id: p.id, profileVersion: p.profileVersion, displayName: p.displayName }))).toEqual([
    { id: architect.id, profileVersion: BigInt(architect.profileVersion), displayName: "Architect" },
  ]);
  expect(catalogResponse.catalog!.partners[0]).toMatchObject({ description: architect.description,
    avatar: { value: { case: "presetId", value: architect.avatar } }, avatarRevision: { value: architect.revision } });

  const catalogTarget = catalogResponse.catalog!.targets[0]!;
  const catalogModel = catalogTarget.models[0]!;
  const baseProject = {
    serverId: executionId,
    targetId: catalogTarget.targetId,
    targetRevision: catalogTarget.revision!,
    backendId: catalogTarget.backendId,
    backendGeneration: catalogTarget.backendGeneration,
    providerId: catalogModel.providerId,
    modelId: catalogModel.modelId,
  };

  // Stale partner profileVersion fails cleanly without leaking a Worker session.
  const staleResult = await owner.manage(
    controller,
    create(contract.ManagePairedWorkerRequestSchema, {
      goalId: goal.id,
      callerLeadSessionId: a.leadSessionId,
      operationId: "open-stale-partner",
      command: {
        case: "open",
        value: {
          expectedGoalRevision: { value: a.store.getCollaborationGoal(goal.id).revision },
          device: deviceRoute,
          label: "StalePartner",
          role: "Review",
          initialTask: "",
          project: {
            ...baseProject,
            partner: { id: architect.id, profileVersion: 99n, displayName: "Architect" },
          },
        },
      },
    }),
    signal(),
  );
  expect(staleResult.worker?.openingRejected).toBe(true);
  expect(b.store.findSession(staleResult.worker!.sessionId)).toBeUndefined();

  // Valid execution-node Partner binds to the paired Worker and projects private resources + reload!
  const opened = await owner.manage(
    controller,
    create(contract.ManagePairedWorkerRequestSchema, {
      goalId: goal.id,
      callerLeadSessionId: a.leadSessionId,
      operationId: "open-architect-partner",
      command: {
        case: "open",
        value: {
          expectedGoalRevision: { value: a.store.getCollaborationGoal(goal.id).revision },
          device: deviceRoute,
          label: "ArchitectWorker",
          role: "Architecture",
          initialTask: "",
          project: {
            ...baseProject,
            partner: { id: architect.id, profileVersion: BigInt(architect.profileVersion), displayName: "Architect" },
          },
        },
      },
    }),
    signal(),
  );
  expect(opened.worker?.state).toBe("ready");
  expect(opened.worker?.project?.partner).toMatchObject({
    id: architect.id,
    profileVersion: BigInt(architect.profileVersion),
    displayName: "Architect",
  });
  expect(a.store.findSetting("session", a.leadSessionId, PRIVATE_WORKER_RESOURCES_KEY)?.value).toBe(true);

  const remoteSessionId = opened.worker!.sessionId;
  const remoteSession = b.store.getSession(remoteSessionId).descriptor;
  expect(b.collaborationPartners!.hasWorkerPartner(remoteSessionId)).toBe(true);
  expect(b.collaborationPartners!.workerHome(remoteSessionId, catalogTarget.targetId, catalogTarget.backendId)).toBe(architect.homeTargetId);
  expect(b.collaborationPartners!.identityFor(remoteSession)).toBe("You are the Architect partner.");
  expect(b.collaborationPartners!.held(remoteSessionId)).toBe(false);

  // Updating Partner runtime triggers refresh for the paired Worker session too!
  const refreshed: string[] = [];
  b.collaborationPartners!.refreshRuntimeSessions(architect.canonicalSessionId!, id => {
    refreshed.push(id);
    return true;
  });
  expect(refreshed).toEqual([architect.canonicalSessionId!, remoteSessionId]);

  // Pausing the Partner on the execution node immediately holds and fences the paired Worker!
  b.partnerStore!.claimPartnerPause(architect.id, architect.revision);
  expect(b.collaborationPartners!.held(remoteSessionId)).toBe(true);
  expect(() => b.collaborationPartners!.workerHome(remoteSessionId, catalogTarget.targetId, catalogTarget.backendId)).toThrow();
  await expect(
    owner.manage(
      controller,
      create(contract.ManagePairedWorkerRequestSchema, {
        goalId: goal.id,
        callerLeadSessionId: a.leadSessionId,
        operationId: "send-after-partner-pause",
        command: {
          case: "update",
          value: {
            workerId: opened.worker!.workerId,
            expectedRevision: opened.worker!.revision!,
            action: { case: "send", value: "Should fail after partner pause" },
          },
        },
      }),
      signal(),
    ),
  ).rejects.toThrow();

  // Shared Lead refuses admitting a paired Partner Worker with private resources!
  new TaskShareStore(a.store).create({
    shareId: "share-lead-1",
    sessionId: a.leadSessionId,
    invitationSha256Hex: "a".repeat(64),
  });
  await expect(
    owner.manage(
      controller,
      create(contract.ManagePairedWorkerRequestSchema, {
        goalId: goal.id,
        callerLeadSessionId: a.leadSessionId,
        operationId: "open-on-shared-lead",
        command: {
          case: "open",
          value: {
            expectedGoalRevision: { value: a.store.getCollaborationGoal(goal.id).revision },
            device: deviceRoute,
            label: "SharedDenied",
            role: "Architecture",
            initialTask: "",
            project: {
              ...baseProject,
              partner: { id: architect.id, profileVersion: BigInt(architect.profileVersion), displayName: "Architect" },
            },
          },
        },
      }),
      signal(),
    ),
  ).rejects.toThrow(/shared Lead/u);
});
