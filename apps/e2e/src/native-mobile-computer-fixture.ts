import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  DeviceKind, EntityKind, EXTENSION_LIVE_SCREEN_PERMISSION, NewTaskCheckoutMode, WorkspaceKind, OperationMutationSchema, OperationState, PermissionMode, RunState,
  TaskModelGroupSchema, TaskModelGroupStrategy, verifyMobileDiagnosticJournal, type WorktreeBranchSyncOperation
} from "@joko/contracts";
import { operationBodyHash } from "@joko/store";

import { installLibraryExtension, writeLibraryPackageCatalog } from "./extension-library-system-fixture.js";
import { waitFor, type OrchestratorE2eFixture, type PairedClient } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

export const diagnosticsTask = "Phone recording check";
export const diagnosticsPrompt = "Check my connection";
export const diagnosticsPurpose = "Check the connection on this phone.";

/** Interrupt only the first computer's catalog, leaving the other computer and both saved pairings live. */
export function interruptMobileCatalog(fixture: OrchestratorE2eFixture, platform: "android" | "ios") {
  const { store, connections } = fixture.application;
  const original = () => {
    const phones = store.listDevices().filter(device => device.kind === "mobile" && device.platform === platform);
    const active = store.listConnections().filter(row => row.deviceId === phones[0]?.id && row.state === "active");
    if (phones.length !== 1 || active.length !== 1) throw new Error("Missing the original phone pairing.");
    return active[0]!.id;
  };
  const connectionId = original();
  let blocked = 0, restored = false, delivered = 0;
  const close = fixture.observePublicRequests((request, response) => {
    if (request.method !== "POST" || request.url !== "/joko.v1.ExtensionService/ListExtensions") return;
    try { if (connections.authenticate(request.headers.authorization).id !== connectionId) return; }
    catch { return; }
    if (!restored) {
      blocked++;
      request.socket.destroy();
    } else {
      response.once("finish", () => { if (response.statusCode === 200) delivered++; });
    }
  });
  return {
    close,
    restore() {
      if (!blocked || restored) throw new Error("Expected an interrupted catalog read before leaving Saved nodes.");
      restored = true;
    },
    async verify() {
      await waitFor(async () => delivered, count => count > 0, "fresh catalog on the original phone connection", 15_000);
      if (original() !== connectionId) throw new Error("The original phone pairing changed during recovery.");
    }
  };
}

async function authorizePhoneScreen(owner: PairedClient, extensionId: string, sessionId: string) {
  const api = owner.clients.extension;
  const get = async () => (await api.getExtension({ extensionId })).extension!;
  const setup = async (payload: MessageInitShape<typeof OperationMutationSchema>["payload"]) => {
    const operation = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload }));
    if (operation.state !== OperationState.SUCCEEDED) throw new Error("Could not authorize the original screen plugin.");
  };
  const list = async () => (await api.listExtensionLiveScreens({ sessionId })).screens;
  if ((await list()).length) throw new Error("A plugin screen appeared before approval.");
  await setup({ case: "beginExtensionSetup", value: { extensionId, expectedRevision: (await get()).revision } });
  const attempt = await get(), attemptId = attempt.setup?.attemptId;
  if (!attemptId) throw new Error("No screen permission request for the original plugin.");
  for (const fieldId of ["runtime-card-preview", EXTENSION_LIVE_SCREEN_PERMISSION]) {
    await setup({ case: "submitExtensionSetupInteraction", value: { extensionId, expectedRevision: (await get()).revision, attemptId,
      fieldId, value: { case: "confirmed", value: true } } });
  }
  await setup({ case: "completeExtensionSetup", value: { extensionId, expectedRevision: (await get()).revision, attemptId } });
  const expectedRevision = (await get()).revision;
  const screens = await waitFor(list, items => !!items.length, "the running screen on the diagnostic task", 25_000);
  const [screen] = screens;
  if (screens.length !== 1 || !screen || screen.extensionId !== extensionId || screen.screenId !== "phone"
    || screen.extensionRevision?.value !== expectedRevision?.value || screen.name !== "Virtual phone") throw new Error("Unexpected screen source.");
  return async (expected: "occupied" | "released", expectedSessionGeneration: bigint) => {
    const request = { sessionId, extensionId, expectedRevision, expectedSessionGeneration, screenId: screen.screenId, control: false };
    let response;
    try { response = await api.openExtensionLiveScreen(request); }
    catch (error) {
      if (expected === "occupied" && error instanceof ConnectError && error.code === Code.ResourceExhausted) return;
      throw error;
    }
    const lease = response.lease;
    if (!lease || !(await api.closeExtensionLiveScreen({ leaseId: lease.leaseId })).closed
      || lease.sessionId !== sessionId || lease.screen?.extensionId !== extensionId || lease.control || expected !== "released") {
      throw new Error("The original screen was not exclusively held and released by the paired phone.");
    }
  };
}

// The first node's fake runtime context is not a usage receipt. Confirm the
// ranking independently on both real ledgers before checking the native page.
export async function assertMobileUsageComparison(manager: PairedClient) {
  const { history } = await manager.clients.backend.getUsageHistory({ days: 7 });
  const first = history?.days;
  if (first?.length !== 7 || new Set(first.map(row => row.day)).size !== 7 || first.some(row => !row.usage)
    || first.reduce((sum, row) => sum + row.usage!.totalTokens, 0n) * 5n >= 37n * 4n) {
    throw new Error("The original computer must have a distinct lower seven-day ledger.");
  }
}

// Keep the first paired node alive. Only this second node has the package,
// the usage sample, and the task that can request the phone's diagnostics.
export async function provisionMobileComputer(platform: "android" | "ios") {
  const helper = "mcp__joko_session_helper__call_tool";
  const browser = process.env.JOKO_BROWSER_EXECUTABLE?.trim();
  if (!browser) throw new Error("The original screen plugin requires a local Chrome executable.");
  let armed = false;
  let requested = false;
  let publishLantern = false;
  let missingCardTool = false;
  const declarations = new Set<boolean>();
  const callId = "phone-" + randomUUID();
  let requestId: string | undefined;
  let rejection: "no-result" | "rejected" | "invalid-result" = "no-result";
  const fixture = await RealPiSystemFixture.start({
    workspaceTrusted: true, enableInternalServer: true, taskSharing: true,
    externalBrowserExecutable: browser,
    providerUsage: { promptTokens: 31, completionTokens: 6 },
    providerResponder: ({ request }) => {
      const tools = request.body["tools"] as readonly { function?: { name?: string } }[] | undefined;
      const name = tools?.find(tool => tool.function?.name?.endsWith("publish_card"))?.function?.name;
      declarations.add(!!name);
      if (publishLantern) {
        if (!name) {
          missingCardTool = true;
          throw new Error("Missing the approved card tool on the diagnostic task.");
        }
        publishLantern = false;
        return { kind: "tool", name, arguments: {}, callId: "publish-lantern-card" };
      }
      if (armed && !requested && tools?.some(tool => tool.function?.name === helper)
        && JSON.stringify(request.body["messages"] ?? []).includes(diagnosticsPrompt)) {
        requested = true;
        return { kind: "tool", name: helper, callId,
          arguments: { name: "request_phone_diagnostic_logs", args: { purpose: diagnosticsPurpose } } };
      }
      if (requested && !requestId) {
        const messages = request.body["messages"] as { role: string; tool_call_id?: string; content?: string }[];
        const reply = messages.find(message => message.role === "tool" && message.tool_call_id === callId);
        if (reply?.content) {
          const result = JSON.parse(reply.content) as { ok?: boolean; data?: { requestId?: string } };
          if (result.ok && result.data?.requestId && /^[a-z0-9-]{1,128}$/iu.test(result.data.requestId)) requestId = result.data.requestId;
          else rejection = result.ok === false ? "rejected" : "invalid-result";
        }
      }
      return { kind: "text", text: "Connection observed." };
    }
  });
  try {
    const { store, connections, artifacts, linkspanIdentity } = fixture.application;
    if (!linkspanIdentity) throw new Error("Missing the second computer's public identity.");
    const owner = await fixture.pair("Mobile computer observer", DeviceKind.WEB);
    const catalogDirectory = join(fixture.rootDirectory, "catalog");
    const availablePackage = "Pocket labels";
    await writeLibraryPackageCatalog(catalogDirectory, { liveScreens: true, phoneShortcut: true, availablePackage });
    const installed = await installLibraryExtension({ catalogDirectory }, owner);
    const readAvailable = async () => {
      const catalog = await owner.clients.extension.listExtensions({ query: availablePackage, page: { pageSize: 10 } });
      const entries = catalog.extensions.filter(entry => entry.name === availablePackage);
      const entry = entries[0];
      if (!entry || entries.length !== 1 || entry.installed || entry.owner?.kind.case !== "source" || !entry.revision
        || entry.marketCategory !== "Productivity") {
        throw new Error("Missing the additional computer's uninstalled market package.");
      }
      return { id: entry.extensionId, revision: entry.revision.value };
    };
    const offered = await readAvailable();
    const task = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: diagnosticsTask,
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.BYPASS_PERMISSIONS
    })));
    const binding = () => BigInt(store.getSession(task).descriptor.binding.generation);
    const original = binding();
    const checkScreen = await authorizePhoneScreen(owner, installed.extensionId, task);
    const seed = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(task, original, "Start a usage sample")));
    const completed = (runId: string, phase: string) => waitFor(async () => {
      const { run } = await owner.clients.run.getRun({ runId });
      if (run && [RunState.FAILED, RunState.CANCELLED, RunState.ABORTED].includes(run.state)) {
        // Never include provider messages, prompts or journal data in a CI failure.
        throw new Error("The second computer's Pi turn ended unsuccessfully. " + JSON.stringify({
          phase, state: RunState[run.state], attempts: run.attempts.length,
          cardPending: publishLantern, missingCardTool, diagnosticsRequested: requested, requestConfirmed: !!requestId
        }));
      }
      return run?.state;
    }, state => state === RunState.SUCCEEDED, "the second computer's completed Pi turn: " + phase, 45_000);
    await completed(seed, "usage sample");
    // Pin the tool grant acquired on this same task's first post-approval turn.
    const generation = binding();
    if (generation <= original) throw new Error("Pi did not renew the original task's tool grant after approval.");
    const screen = (expected: "occupied" | "released") => checkScreen(expected, generation);
    const usage = await owner.clients.backend.getUsageHistory({ days: 1 });
    const day = usage.history?.days.find(row => row.day === new Date().toISOString().slice(0, 10));
    if (day?.usage?.totalTokens !== 37n) throw new Error("The original computer did not record the exact token sample.");
    const week = (await owner.clients.backend.getUsageHistory({ days: 7 })).history?.days;
    if (week?.length !== 7 || week.some(row => !row.usage) || week.reduce((sum, row) => sum + row.usage!.totalTokens, 0n) !== 37n) {
      throw new Error("The second computer must have exactly the original weekly sample.");
    }
    const inputs = { origin: fixture.baseUrl, publicKey: linkspanIdentity.publicKey, serverId: fixture.application.serverId,
      ledger: "37 · " + day.day + " UTC", extension: installed.name, availablePackage, title: diagnosticsTask };
    const codes: string[] = [];
    const stop = connections.onPairingIssued(({ code }) => { codes.push(code); });
    connections.openPairingWindow();
    const phone = () => {
      const phones = store.listDevices().filter(item => item.kind === "mobile" && item.platform === platform);
      const active = store.listConnections().filter(item => item.deviceId === phones[0]?.id && item.state === "active");
      if (codes.length !== 1 || phones.length !== 1 || active.length !== 1) throw new Error("Expected one native pairing on the second node.");
      return connections.fence(active[0]!);
    };
    const rows = () => store.listQueueItems({ sessionId: task });
    const groupId = "phone-review";
    const groupScope = () => JSON.stringify({
      sessions: store.listSessions({}).map(row => row.descriptor.id).sort(),
      goals: store.listCollaborationGoals({}).map(row => row.id).sort(),
      runs: store.listRuns({}).map(row => row.descriptor.id).sort(), inputs: rows().map(row => row.operationId),
      requests: fixture.providerRequests.length, generation: String(binding())
    });
    let groupRead: { connectionId: string; scope: string; groupRevision: bigint; revision: bigint; cursor: bigint;
      models: string; next: "cancelled" | "saved" | "removed" } | undefined;
    const readGroupFavorite = (phase: "cancelled" | "saved" | "removed", allowPending = false) => {
      const read = groupRead;
      const settings = fixture.application.modelFavorites.snapshot();
      if (!read || read.next !== phase) throw new Error("Unexpected paired group favorite phase.");
      if (allowPending && settings.revision === read.revision) return;
      // Settings carry the store transaction's revision. Other owners may
      // have committed in between, so count the actual favorite events.
      const changes = store.listEvents({ afterCursor: read.cursor }).filter(row => row.payload.type === "model_favorites_changed");
      const changedOnce = changes.length === 1 && changes[0]!.revision === settings.revision && settings.revision > read.revision;
      if (read.connectionId !== phone().id || read.scope !== groupScope()
        || fixture.application.providerGroups!.taskModels.savedSelection(groupId)?.expectedRevision !== read.groupRevision
        || JSON.stringify(settings.favorites) !== read.models
        || JSON.stringify(settings.modelGroupIds) !== JSON.stringify(phase === "saved" ? [groupId] : [])
        || (phase === "cancelled" ? changes.length !== 0 || settings.revision !== read.revision : !changedOnce)) {
        throw new Error("The paired group favorite, its owner revision or the original task changed unexpectedly.");
      }
      return { read, settings };
    };
    let workerRead: { connectionId: string; scope: string; groupRevision: bigint; favorites: bigint; next: "configured" | "remembered" } | undefined;
    let automation: { readonly labels: { original: string; paired: string }; close(): void;
      check(phase: "paired" | "original" | "returned" | "discarded"): void } | undefined;
    let invitations: { shareId: string; selected: string; retained: string } | undefined;
    let recipient: RealPiSystemFixture | undefined;
    const branchPhases = ["prepare", "switched", "restored", "child-default", "root-default", "child-override", "source", "synced", "reset"] as const;
    const publishedReadme = "Phone branch update";
    let branchCheck: { connectionId: string; scope: string; main: string; topic: string; step: number;
      binding: string; sequence: bigint; upstream: string; reviewedRevision?: string;
      childId: string; checkoutSequence: bigint } | undefined;
    let fileCheck: { sessionId: string; workspaceId: string; leaseId: string; scope: string; read: boolean } | undefined;
    const projectGit = async (...args: string[]) => (await promisify(execFile)("git", args, {
      cwd: fixture.workspaceDirectory, windowsHide: true
    })).stdout.trim();
    let screenConnection: string | undefined;
    let originalShortcut: { cardId: string; revision: string; connectionId: string } | undefined;
    return {
      inputs,
      pairTestPhone: () => fixture.pair("Diagnostic client", DeviceKind.MOBILE, platform),
      async pairingCode() {
        await waitFor(async () => codes.length, count => count === 1, "one pairing request on the second computer", 25_000);
        return codes[0]!;
      },
      async verifyMarket() {
        const current = await readAvailable();
        if (current.id !== offered.id || current.revision !== offered.revision) throw new Error("Browsing changed the market package.");
        if (store.listRuns({ sessionId: task }).length !== 1 || rows().length !== 1) throw new Error("Browsing changed the original task.");
      },
      async arm() {
        const original = phone();
        await waitFor(async () => connections.taskActivity.hasConnectionTaskView(task, original), Boolean,
          "the original phone viewing the second computer's task", 25_000);
        if (store.listRuns({ sessionId: task }).length !== 1 || rows().length !== 1) throw new Error("Browsing created an extra Run.");
        armed = true;
      },
      async verifyPrompt() {
        await waitFor(async () => rows().some(row => row.body.text === diagnosticsPrompt), Boolean,
          "the diagnostic prompt on the additional computer", 25_000);
        const input = rows().find(row => row.body.text === diagnosticsPrompt)!;
        const original = phone();
        if (store.getOperation(input.operationId).connectionId !== original.id || !connections.taskActivity.hasConnectionTaskView(task, original)
          || rows().length !== 2 || rows().some(row => row.body.files?.length) || store.listRuns({ sessionId: task }).length !== 2) {
          throw new Error("Expected one text-only prompt from the phone viewing the original task.");
        }
      },
      async verifyRequest() {
        await waitFor(async () => requested, Boolean, "the original Pi diagnostic tool call", 25_000);
        const input = rows().find(row => row.body.text === diagnosticsPrompt);
        if (!input || store.getOperation(input.operationId).connectionId !== phone().id) throw new Error("The requesting phone changed.");
        await completed(input.runId, "request");
        if (!requestId) throw new Error("The diagnostic tool did not confirm the phone request: " + rejection);
        if (!connections.taskActivity.hasConnectionTaskView(task, phone())) throw new Error("The phone left the task before consent.");
      },
      async verifyRecording() {
        const input = rows().find(row => row.body.text === diagnosticsPrompt);
        if (!requested || !input || store.getOperation(input.operationId).connectionId !== phone().id) {
          throw new Error("The diagnostic tool request did not originate from this phone.");
        }
        await completed(input.runId, "recording");
        if (rows().length !== 2 || rows().some(row => row.body.files?.length) || store.listRuns({ sessionId: task }).length !== 2) {
          throw new Error("Enabling recording must not attach or dispatch anything.");
        }
        // Publish from the next explicit share, preserving the original usage sample
        // and three-turn limit. Viewing the card must never run the model again.
        publishLantern = true;
      },
      async verifyShare() {
        await waitFor(async () => rows().length, count => count >= 3, "the phone's explicit share", 25_000);
        const shared = rows().filter(row => row.operationId.startsWith("phone-diagnostic:"));
        const row = shared[0];
        if (shared.length !== 1 || !row || !requestId || row.operationId !== "phone-diagnostic:" + requestId + ":1" || row.body.files?.length !== 1
          || store.getOperation(row.operationId).connectionId !== phone().id) throw new Error("Unexpected diagnostic attachment owner.");
        await completed(row.runId, "diagnostic attachment");
        const blob = row.body.files[0]!.blob;
        const { data } = await artifacts.readBlob(blob);
        const digest = createHash("sha256").update(verifyMobileDiagnosticJournal(data, platform)).digest("hex");
        if (blob.fileName !== "joko-mobile-diagnostics.json" || blob.mimeType !== "application/json" || digest !== blob.sha256
          || store.listRuns({ sessionId: task }).length !== 3 || rows().length !== 3) throw new Error("Expected one original redacted journal.");
        return digest;
      },
      async verifyInitialScreen() {
        if (store.listRuns({ sessionId: task }).length !== 1) throw new Error("Missing the approved screen on the seeded task.");
        let denied = false;
        try { await checkScreen("released", original); }
        catch (error) {
          if (!(error instanceof ConnectError) || error.code !== Code.FailedPrecondition) throw error;
          denied = true;
        }
        if (!denied) throw new Error("The pre-approval task generation retained access to the plugin screen.");
        await screen("released");
        if (rows().length !== 1 || store.listRuns({ sessionId: task }).length !== 1) throw new Error("Opening the screen dispatched a model turn.");
        // Exercise the same installed script and Pi tool as the later, explicit
        // phone share. The emulator additionally proves who owns that share.
        publishLantern = true;
        const published = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
          sendInputMutation(task, generation, "Publish the installed lantern")));
        await completed(published, "installed lantern");
        const shortcuts = fixture.application.extensionCards?.listTaskShortcuts(task, owner.connectionId) ?? [];
        if (publishLantern || shortcuts.length !== 1 || shortcuts[0]?.actionId !== "lantern"
          || shortcuts[0]?.label !== "Open lantern · Play" || shortcuts[0]?.pending || shortcuts[0]?.icon !== "gamepad"
          || rows().length !== 2 || store.listRuns({ sessionId: task }).length !== 2) {
          throw new Error("The installed screen plugin did not publish its task shortcut.");
        }
        const api = owner.clients.extension, extensionId = installed.extensionId;
        const projectId = (await api.resolveExtensionProject({ path: fixture.workspaceDirectory })).project?.projectId;
        if (!projectId) throw new Error("Missing the original project for the installed plugin.");
        let current = generation;
        for (const enabled of [false, true]) {
          const project = (await api.getExtensionProjectState({ projectId })).state!;
          const expectedRevision = (await api.getExtension({ extensionId })).extension!.revision;
          const changed = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
            payload: { case: "setExtensionEnabled", value: { enabled, extensionId, expectedRevision,
              project: { projectId, expectedRevision: project.revision } } }
          }));
          if (changed.state !== OperationState.SUCCEEDED || binding() !== current) throw new Error("The project decision changed an idle task.");
          declarations.clear();
          const turn = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
            sendInputMutation(task, current, "Check the project plugin")));
          await completed(turn, enabled ? "project enable" : "project disable");
          if (binding() <= current || declarations.size !== 1 || !declarations.has(enabled)) {
            throw new Error("The original task did not adopt its project plugin decision. " + JSON.stringify({
              enabled, renewed: binding() > current, declarations: [...declarations],
              scoped: fixture.application.extensionProjects!.enabledForTarget(extensionId, store.getSession(task).descriptor.targetId)
            }));
          }
          current = binding();
        }
      },
      async verifyScreen(expected: "occupied" | "released") {
        const current = phone();
        if (expected === "occupied") screenConnection = current.id;
        if (screenConnection !== current.id || !connections.taskActivity.hasConnectionTaskView(task, current)) {
          throw new Error("The phone left the original screen task.");
        }
        await screen(expected);
        if (phone().id !== current.id || store.listRuns({ sessionId: task }).length !== 3 || rows().length !== 3) {
          throw new Error("Viewing a plugin screen changed the original phone or dispatched a task.");
        }
      },
      verifyShortcut(expected: "ready" | "closed") {
        const current = phone();
        const shortcuts = fixture.application.extensionCards?.listTaskShortcuts(task, current.id) ?? [];
        const item = shortcuts[0];
        if (publishLantern || current.id !== screenConnection || !connections.taskActivity.hasConnectionTaskView(task, current)
          || shortcuts.length !== 1 || !item || item.actionId !== "lantern" || item.icon !== "gamepad" || item.pending
          || item.label !== "Open lantern · Play" || store.listRuns({ sessionId: task }).length !== 3 || rows().length !== 3)
          throw new Error("The paired task no longer owns the installed shortcut.");
        if (expected === "ready") originalShortcut = { cardId: item.cardId, revision: item.revision, connectionId: current.id };
        else if (!originalShortcut || originalShortcut.cardId !== item.cardId || originalShortcut.revision !== item.revision
          || originalShortcut.connectionId !== current.id)
          throw new Error("Viewing a phone preview changed its original card, revision or connection.");
      },
      prepareGroupFavorite() {
        const current = phone();
        const groups = fixture.application.providerGroups!.taskModels;
        const catalog = groups.list();
        const source = catalog.sources.find(row => row.available && row.source?.backendId === "pi"
          && row.source.providerId === REAL_PI_PROVIDER_ID && row.source.modelId === REAL_PI_MODEL_ID)?.source;
        const before = fixture.application.modelFavorites.snapshot();
        if (!source || groupRead || catalog.config?.groups.length || before.modelGroupIds?.length !== 0) {
          throw new Error("Missing the original Pi source or clean group catalog.");
        }
        const { revision: groupRevision } = groups.save(catalog.config?.revision ?? 0n, [create(TaskModelGroupSchema, {
          groupId, name: "Phone review", strategy: TaskModelGroupStrategy.ORDERED, candidates: [{ source }]
        })]);
        groupRead = { connectionId: current.id, scope: groupScope(), groupRevision, revision: before.revision, cursor: store.health().globalCursor,
          models: JSON.stringify(before.favorites), next: "cancelled" };
        return { groupId, groupRevision, revision: before.revision };
      },
      groupFavoriteCommitted(phase: "saved" | "removed") {
        return readGroupFavorite(phase, true) !== undefined;
      },
      verifyGroupFavorite(phase: "cancelled" | "saved" | "removed") {
        const { read, settings } = readGroupFavorite(phase)!;
        if (phase === "removed") {
          workerRead = { connectionId: read.connectionId, scope: read.scope, groupRevision: read.groupRevision,
            favorites: settings.revision, next: "configured" };
          groupRead = undefined;
        } else groupRead = { ...read, revision: settings.revision, cursor: store.health().globalCursor, next: phase === "cancelled" ? "saved" : "removed" };
        return settings.revision;
      },
      verifyWorkerPreferences(phase: "configured" | "remembered") {
        const read = workerRead;
        if (!read || read.next !== phase || read.connectionId !== phone().id || read.scope !== groupScope()
          || fixture.application.providerGroups!.taskModels.savedSelection(groupId)?.expectedRevision !== read.groupRevision
          || fixture.application.modelFavorites.snapshot().revision !== read.favorites) {
          throw new Error("The Worker setup changed the pairing, team, model group, favorites or original task.");
        }
        workerRead = phase === "configured" ? { ...read, next: "remembered" } : undefined;
      },
      async checkWorktree(phase: typeof branchPhases[number]) {
        const targetId = "workspace-real-pi", topic = "mobile-topic";
        const probe = () => owner.clients.worktree.probeTargetWorktree({ targetId });
        const connectionId = phone().id;
        if (phase === "prepare") {
          if (branchCheck) throw new Error("The paired Git project was already initialized.");
          await projectGit("init", "-b", "main");
          await projectGit("config", "user.email", "phone@example.test");
          await projectGit("config", "user.name", "Phone test");
          const child = join(fixture.workspaceDirectory, "phone-child");
          await mkdir(child);
          await writeFile(join(child, "child.txt"), "Nested phone project\n", { flag: "wx" });
          await projectGit("add", "README.md", "phone-child/child.txt");
          await projectGit("commit", "-m", "Original phone project");
          const main = await projectGit("rev-parse", "HEAD");
          const tip = await projectGit("commit-tree", "HEAD^{tree}", "-p", main, "-m", "Independent checkout source");
          await projectGit("branch", topic, tip);
          // Keep the selected local branch one commit behind an independent
          // upstream. Merely viewing or switching branches must never sync it.
          const remote = join(fixture.rootDirectory, "phone-upstream.git"), publisher = join(fixture.rootDirectory, "phone-publisher");
          await projectGit("init", "--bare", remote);
          await projectGit("remote", "add", "origin", remote);
          await projectGit("push", "-u", "origin", topic + ":refs/heads/phone-tip");
          await projectGit("clone", "--branch", "phone-tip", remote, publisher);
          await writeFile(join(publisher, "README.md"), publishedReadme + "\n");
          await projectGit("-C", publisher, "-c", "user.name=Publisher", "-c", "user.email=publisher@example.test", "commit", "-am", "Phone update");
          await projectGit("-C", publisher, "push", "origin", "phone-tip");
          const upstream = await projectGit("-C", publisher, "rev-parse", "HEAD");
          await projectGit("fetch", "origin", "refs/heads/phone-tip:refs/remotes/origin/phone-tip");
          // A completed Pi turn still owns its live main checkout. Confirm
          // protection on that exact task, then close only its idle runtime.
          const review = async () => (await owner.clients.worktree.reviewTargetBranchCheckout({
            targetId, sourceRef: "refs/heads/" + topic
          })).review;
          const before = groupScope(), busy = await review();
          if (busy?.blocked !== "BUSY" || !busy.status?.busy || !busy.status.sessions.some(row => row.sessionId === task && row.running)
            || store.listRuns({ sessionId: task, activeOnly: true }).length || phone().id !== connectionId) {
            throw new Error("Missing the idle phone task's main checkout protection.");
          }
          const closed = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
            preconditions: [{ entity: { kind: EntityKind.SESSION, id: task }, expectedGeneration: binding() }],
            payload: { case: "closeSession", value: { sessionId: task } }
          }));
          const ready = await review();
          if (closed.state !== OperationState.SUCCEEDED || ready?.blocked !== "" || ready.status?.busy !== false
            || !ready.status.sessions.some(row => row.sessionId === task && !row.running)
            || ready.destination !== topic || ready.files.length || groupScope() !== before || phone().id !== connectionId) {
            throw new Error("The paired checkout was not released by the original phone task.");
          }
          const project = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
            payload: { case: "createTarget", value: { backendId: "pi", displayName: "Phone child project",
              workspace: { kind: WorkspaceKind.USER_PROJECT, serverPath: child } } }
          }));
          if (project.state !== OperationState.SUCCEEDED || project.result?.payload.case !== "target") {
            throw new Error("Cannot register the nested phone project: " + project.error?.message);
          }
          const { targetId: childId, workspaceId } = project.result.payload.value;
          const trust = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
            payload: { case: "setWorkspaceTrust", value: { workspaceId, trusted: true } }
          }));
          if (trust.state !== OperationState.SUCCEEDED || groupScope() !== before || childId === targetId) {
            throw new Error("Cannot verify the original phone project after registering its subdirectory.");
          }
          const initial = await probe();
          if (initial.checkoutDefault?.mode !== NewTaskCheckoutMode.ON_DEMAND || !initial.checkoutDefault.atRepositoryRoot
            || initial.checkoutDefault.sequence !== 0n || !initial.onDemandAvailable || !initial.sourcePreference?.projectBinding
            || initial.sourcePreference.sourceRef !== undefined || initial.sourcePreference.sequence !== 0n) {
            throw new Error("The paired project does not have a clean, trusted Worktree source.");
          }
          const selected = await owner.clients.worktree.setNewTaskCheckoutDefault({
            targetId, expectedRevision: initial.checkoutDefault.revision, mode: NewTaskCheckoutMode.MAIN
          });
          if (selected.checkoutDefault?.mode !== NewTaskCheckoutMode.MAIN || selected.checkoutDefault.sequence <= 0n) {
            throw new Error("Missing the reviewed main-directory default for the phone checkout test.");
          }
          branchCheck = { connectionId, scope: groupScope(), main, topic: tip, upstream, step: 0,
            binding: initial.sourcePreference.projectBinding, sequence: 0n, childId, checkoutSequence: selected.checkoutDefault.sequence };
        }
        const check = branchCheck;
        if (!check || branchPhases[check.step] !== phase || check.connectionId !== connectionId) {
          throw new Error("The paired Worktree observation is out of order or belongs to a different phone.");
        }
        const expected = phase === "switched" ? topic : "main";
        const head = phase === "switched" ? check.topic : check.main;
        const sourceRef = "refs/heads/" + topic;
        const expectedSource = phase === "source" || phase === "synced" ? sourceRef : undefined;
        const synced = phase === "synced" || phase === "reset";
        const observed = (await owner.clients.worktree.getTargetWorktreeBranchStatus({ targetId, sourceRef })).status;
        const operations = store.listOperations<WorktreeBranchSyncOperation>({ kind: "worktree.branch.sync" });
        if (!observed || observed.branch !== topic || observed.remote !== "origin" || observed.remoteBranch !== "phone-tip"
          || observed.remoteOnly || observed.blocked || observed.dirtyFiles || observed.ahead || observed.behind !== (synced ? 0 : 1)
          || await projectGit("rev-parse", "origin/phone-tip") !== check.upstream || operations.length !== (synced ? 1 : 0)) {
          throw new Error("Unexpected tracking status or sync count for the selected phone branch at " + phase + ".");
        }
        if (phase === "source") check.reviewedRevision = observed.revision;
        if (synced) {
          const operation = operations[0]!, receipt = operation.response;
          if (!check.reviewedRevision || operation.connectionId !== connectionId || operation.status !== "completed"
            || operation.bodyHash !== operationBodyHash({ targetId, sourceRef, expectedRevision: check.reviewedRevision })
            || !receipt || operation.id !== "worktree-branch:" + receipt.operationId || receipt.updated !== 1
            || receipt.pending || receipt.unknown || receipt.errorCode || receipt.status?.revision !== observed.revision
            || await projectGit("show", topic + ":README.md") !== publishedReadme) {
            throw new Error("Missing the completed update reviewed by this phone.");
          }
        }
        const result = await probe(), preference = result.sourcePreference;
        if (result.currentBranch !== expected || result.headCommit !== head || !result.onDemandAvailable
          || result.checkoutDefault?.mode !== (phase === "child-default" ? NewTaskCheckoutMode.IMMEDIATE
            : phase === "root-default" ? NewTaskCheckoutMode.ON_DEMAND : NewTaskCheckoutMode.MAIN)
          || result.checkoutDefault.sequence !== check.checkoutSequence || !result.checkoutDefault.atRepositoryRoot
          || !preference || preference.projectBinding !== check.binding || preference.sourceRef !== expectedSource
          || (phase === "source" || phase === "reset" ? preference.sequence <= check.sequence : preference.sequence !== check.sequence)
          || await projectGit("branch", "--show-current") !== expected || await projectGit("rev-parse", "HEAD") !== head
          || await projectGit("status", "--porcelain") || await projectGit("rev-parse", topic) !== (synced ? check.upstream : check.topic)
          || await projectGit("rev-parse", "main") !== check.main || (await projectGit("worktree", "list", "--porcelain"))
            .split("\n").filter(line => line.startsWith("worktree ")).length !== 1
          || groupScope() !== check.scope || phone().id !== check.connectionId) {
          throw new Error("Unexpected original checkout, source preference or phone task activity at " + phase + ".");
        }
        const child = await owner.clients.worktree.probeTargetWorktree({ targetId: check.childId });
        const nested = child.checkoutDefault, root = result.checkoutDefault;
        if (!nested || nested.targetId !== check.childId || nested.atRepositoryRoot || !child.onDemandAvailable
          || !result.repositoryRootDisplay || child.repositoryRootDisplay !== result.repositoryRootDisplay || child.headCommit !== head
          || nested.mode !== root.mode || nested.sequence !== root.sequence || nested.revision === root.revision) {
          throw new Error("The phone subdirectory does not share the original computer checkout mode at " + phase + ".");
        }
        // Change only the computer setting. The next fresh phone selection
        // must read it, unless the user has already saved a repository choice.
        const next = phase === "restored" ? NewTaskCheckoutMode.IMMEDIATE
          : phase === "child-default" ? NewTaskCheckoutMode.ON_DEMAND
          : phase === "root-default" ? NewTaskCheckoutMode.MAIN : undefined;
        if (next !== undefined) {
          const saved = await owner.clients.worktree.setNewTaskCheckoutDefault({ targetId, expectedRevision: root.revision, mode: next });
          if (saved.checkoutDefault?.mode !== next || saved.checkoutDefault.sequence <= root.sequence) {
            throw new Error("The original computer did not confirm the requested checkout change at " + phase + ".");
          }
          check.checkoutSequence = saved.checkoutDefault.sequence;
        }
        check.sequence = preference.sequence;
        check.step++;
      },
      async checkTaskFiles(phase: "prepare" | "read") {
        const original = branchCheck;
        if (!original || original.step !== branchPhases.length || original.connectionId !== phone().id) {
          throw new Error("Missing the reviewed project on the original phone.");
        }
        const targetId = "workspace-real-pi", relativePath = "notes.txt";
        if (phase === "prepare") {
          if (fileCheck || groupScope() !== original.scope) throw new Error("The project changed before opening Files.");
          const receipt = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
            backendId: "pi", targetId, displayName: "Checkout files", providerId: REAL_PI_PROVIDER_ID,
            modelId: REAL_PI_MODEL_ID, useWorktree: true, worktreeSourceRef: "refs/heads/mobile-topic"
          }));
          if (receipt.state !== OperationState.SUCCEEDED) throw new Error("The isolated Files task was not created.");
          const sessionId = sessionIdFrom(receipt), binding = store.findSessionWorktree(sessionId);
          if (!binding?.path || binding.state !== "active" || binding.checkoutPending || binding.sourceCommit !== original.upstream
            || binding.workspaceId === targetId || await realpath(binding.path) === await realpath(fixture.workspaceDirectory)
            || store.getSession(sessionId).descriptor.worktree?.leaseId !== binding.leaseId) {
            throw new Error("Missing the reviewed checkout for the phone Files task.");
          }
          await writeFile(join(fixture.workspaceDirectory, relativePath), "Project copy", { flag: "wx" });
          await writeFile(join(fixture.workspaceDirectory, "main-only.txt"), "Original only", { flag: "wx" });
          await writeFile(join(binding.path, relativePath), "Orchid checkout", { flag: "wx" });
          await writeFile(join(binding.path, "checkout-only.txt"), "Isolated only", { flag: "wx" });
          fileCheck = { sessionId, workspaceId: binding.workspaceId, leaseId: binding.leaseId, scope: groupScope(), read: false };
        }
        const current = fileCheck;
        if (!current || current.read) throw new Error("Missing the pending checkout Files observation.");
        const binding = store.findSessionWorktree(current.sessionId);
        if (!binding || binding.state !== "active" || binding.leaseId !== current.leaseId
          || binding.workspaceId !== current.workspaceId || binding.sourceCommit !== original.upstream
          || store.listRuns({ sessionId: current.sessionId }).length || store.listQueueItems({ sessionId: current.sessionId }).length) {
          throw new Error("Opening Files must keep the original checkout and never dispatch a turn.");
        }
        const read = async (workspaceId: string) => {
          const { preview } = await owner.clients.workspace.readWorkspaceFile({ workspaceId, relativePath });
          return preview?.content.case === "text" ? preview.content.value.utf8Text : undefined;
        };
        if (!binding.path || await projectGit("-C", binding.path, "show", "HEAD:README.md") !== publishedReadme
          || await read(current.workspaceId) !== "Orchid checkout" || await read(targetId) !== "Project copy"
          || groupScope() !== current.scope || phone().id !== original.connectionId) {
          throw new Error("The two file copies or their original pairing changed.");
        }
        if (phase === "read") current.read = true;
      },
      prepareAutomationSwitch(first: OrchestratorE2eFixture) {
        if (automation || first.application.serverId === inputs.serverId) throw new Error("Missing two independent Automation computers.");
        const computers = [first, fixture] as const;
        const identity = (computer: typeof computers[number]) => {
          const { store } = computer.application;
          const mobile = store.listDevices().filter(item => item.kind === "mobile");
          const active = store.listConnections().filter(item => item.deviceId === mobile[0]?.id && item.state === "active");
          if (mobile.length !== 1 || active.length !== 1) throw new Error("Missing the original Automation pairing.");
          return active[0]!;
        };
        const pairings = computers.map(identity);
        if (pairings[1]!.id !== phone().id) throw new Error("The paired Automation computer changed.");
        const label = (index: number) => {
          const name = pairings[index]!.name.trim();
          return pairings.every(item => item.name.trim() === name) ? name + " · " + computers[index]!.baseUrl : name;
        };
        const labels = { original: label(0), paired: label(1) };
        if (!labels.original || !labels.paired || labels.original === labels.paired) throw new Error("Ambiguous Automation computers.");
        const snapshot = () => JSON.stringify([groupScope(), ...computers.map(computer => {
          const pairing = identity(computer), { store } = computer.application;
          return { connection: pairing.id, device: pairing.deviceId,
            schedules: store.listSchedules().map(row => [row.id, String(row.revision)]).sort(),
            sessions: store.listSessions({}).map(row => row.descriptor.id).sort(),
            runs: store.listRuns({}).map(row => row.descriptor.id).sort() };
        })]);
        const before = snapshot(), observed = [0, 0];
        const remove = computers.map((computer, index) => computer.observePublicRequests((request, response) => {
          if (request.method !== "POST" || request.url !== "/joko.v1.SchedulerService/ListSchedules") return;
          try { if (computer.application.connections.authenticate(request.headers.authorization).id !== pairings[index]!.id) return; }
          catch { return; }
          response.once("finish", () => { if (response.statusCode === 200) observed[index]!++; });
        }));
        let cursor = 0;
        automation = { labels, close() { for (const dispose of remove) dispose(); },
          check(phase) {
            if (["paired", "original", "returned", "discarded"][cursor] !== phase || before !== snapshot()
              || phase !== "discarded" && !observed[phase === "original" ? 0 : 1]) {
              throw new Error("Unexpected Automation list owner, draft phase or side effect.");
            }
            cursor++;
            observed.fill(0);
          }
        };
        return labels;
      },
      verifyAutomationSwitch(phase: "paired" | "original" | "returned" | "discarded") {
        if (!automation) throw new Error("Missing paired Automation draft.");
        automation.check(phase);
        if (phase === "discarded") { automation.close(); automation = undefined; }
      },
      async prepareInvitations() {
        phone();
        const { hostedAgent, providerSharing } = owner.clients;
        const settings = await hostedAgent.getHostedAgentSettings({});
        const computer = await hostedAgent.updateHostedAgentSettings({ expectedRevision: settings.settings!.revision,
          update: { case: "remoteControl", value: { enabled: true } } });
        const provider = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID };
        await hostedAgent.updateHostedAgentSettings({ expectedRevision: computer.settings!.revision,
          update: { case: "provider", value: { ...provider, enabled: true } } });
        const issue = () => providerSharing.createProviderShareLink({ operationId: randomUUID(), ...provider,
          providerName: "Original phone account", owner: { name: "Office" } });
        const first = await issue(), second = await issue();
        if (!first.share || first.share.shareId !== second.share?.shareId || first.linkId.slice(0, 8) === second.linkId.slice(0, 8)) {
          throw new Error("Missing two distinct invitations on the same account.");
        }
        invitations = { shareId: first.share.shareId, selected: first.linkId, retained: second.linkId };
        return { selected: first.linkId.slice(0, 8), retained: second.linkId.slice(0, 8) };
      },
      async verifyInvitations() {
        phone();
        const expected = invitations;
        if (!expected) throw new Error("Missing the original invitation receipts.");
        await waitFor(async () => (await owner.clients.providerSharing.listProviderShares({})).owned
          .find(share => share.shareId === expected.shareId)?.invitations,
        links => links?.length === 1 && links[0]!.linkId === expected.retained, "only the second unused invitation", 15_000);
        if (store.listRuns({ sessionId: task }).length !== 3 || rows().length !== 3) throw new Error("Managing invitations dispatched a task.");
      },
      async addNotedMember() {
        phone();
        if (!invitations || recipient) throw new Error("Missing the original account for the private note.");
        const { providerSharing } = owner.clients;
        const { shareId, retained } = invitations;
        recipient = await RealPiSystemFixture.start({ taskSharing: true });
        const home = (await recipient.pair("Member computer")).clients.providerSharing;
        const invitation = await providerSharing.createProviderShareLink({ operationId: randomUUID(), backendId: "pi",
          providerId: REAL_PI_PROVIDER_ID, providerName: "Original phone account", owner: { name: "Office" } });
        if (invitation.share?.shareId !== shareId) throw new Error("The new membership belongs to another account.");
        const { intent } = await home.applyProviderShare({ operationId: randomUUID(), link: invitation.link, person: { name: "Original name" } });
        const request = (await providerSharing.listProviderShares({})).owned.find(share => share.shareId === shareId)?.requests[0];
        if (!request || request.requestId !== intent?.request?.requestId || request.pairingCode !== intent.request.pairingCode) {
          throw new Error("The original recipient did not confirm the same application.");
        }
        const { share } = await providerSharing.decideProviderShareRequest({ operationId: randomUUID(), requestId: request.requestId, approve: true });
        const member = share?.members[0], guest = (await home.refreshProviderSharing({})).received[0];
        if (!member || !guest || guest.shareId !== shareId || guest.memberId !== member.memberId || guest.state !== "active"
          || member.person?.name !== "Original name") throw new Error("Missing original account member.");
        const { share: saved } = await providerSharing.setProviderShareMemberNote({ operationId: randomUUID(), shareId, memberId: member.memberId,
          memberGeneration: member.generation, expectedNoteRevision: 0n, note: "Team A" });
        const note = saved?.memberNotes[0];
        if (!saved || saved.members.length !== 1 || note?.memberId !== member.memberId || note.text !== "Team A" || note.revision !== 1n
          || saved.members[0]?.generation !== member.generation || saved.members[0].person?.name !== "Original name"
          || saved.invitations.length !== 1 || saved.invitations[0]?.linkId !== retained
          || store.listRuns({ sessionId: task }).length !== 3 || rows().length !== 3) throw new Error("The note changed the original account.");
        return { memberLabel: "Team A · Original name · " + member.homeServerId };
      },
      async close() {
        automation?.close();
        stop();
        try { await recipient?.close({ removeRoot: true }); } finally { await fixture.close(); }
      }
    };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}
