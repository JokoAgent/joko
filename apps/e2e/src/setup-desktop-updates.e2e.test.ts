import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { NodeDevicePeerAgentExecutor, runNodeDevicePeerAgentRoute, type DevicePeerDesktopSetupPort } from "@joko/device-peer";
import { chromium, type Browser, type Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { pairMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";
import { appearanceRow, mountAppearanceRenderer, type AppearancePort } from "./setup-appearance-renderer.js";

type Payload = NonNullable<MessageInitShape<typeof contract.OperationMutationSchema>["payload"]>;
type Choice = { isCustomized: boolean; enableBeta?: boolean; autoRelaunchOnIdle?: boolean };
type Native = { initialize(): Promise<Choice>; get(): Choice; reset(): Promise<Choice> };
interface NativeMenuStore { get(): contract.MenubarSettings; patch(value: contract.MenubarSettingsPatch): Promise<contract.MenubarSettings> }
interface NativeMenu {
  initialize(): Promise<void>; suspend(reason: string): Promise<void>; dispose(): Promise<void>; state(): contract.MenubarState;
  readSetup(owner: string): Promise<contract.SetupDesktopMenubarSetting | undefined>;
  applySetup(scope: readonly string[], group: contract.SetupDesktopMenubarSetting, check: () => void): Promise<{ appliedFields: number; retainedFields: number }>;
}
interface NativeClick {
  initialize(): Promise<unknown>; get(): { swallowActivationClick: boolean }; setSwallowActivationClick(value: boolean): Promise<unknown>;
}
type CloseChoice = "tray" | "minimize" | "quit" | null;
interface NativeClose {
  initialize(): Promise<unknown>; get(): { behavior: CloseChoice; revision: number }; set(change: { behavior: CloseChoice; expectedRevision: number }): Promise<unknown>;
}
interface NativeWindowPort {
  read(owner: string): Promise<{ windowBehavior?: contract.SetupDesktopWindowBehaviorSetting; partial?: boolean }>;
  apply(scope: readonly string[], group: contract.SetupDesktopWindowBehaviorSetting, check: () => void): Promise<{ appliedFields: number; retainedFields: number }>;
}
interface NativeKeepAwake {
  initialize(): Promise<{ enabled: boolean }>;
  get(): Promise<{ enabled: boolean }>;
  setEnabled(enabled: boolean): Promise<unknown>;
  readPortable(): Promise<{ enabled?: boolean } | undefined>;
  applySetup(scope: readonly string[], check: () => void): Promise<boolean>;
}
async function keepAwakeFixture(directory: string) {
  type Blocker = { start(kind: "prevent-app-suspension"): number; stop(id: number): void; isStarted(id: number): boolean };
  type Controller = { apply(enabled: boolean): void; isActive(): boolean };
  const { createDesktopKeepAwakeController } = await vi.importActual<{ createDesktopKeepAwakeController(blocker: Blocker): Controller }>(
    "../../desktop/src/keep-awake-controller.js");
  const { createDesktopKeepAwakeSettingsStore } = await vi.importActual<{ createDesktopKeepAwakeSettingsStore(path: string): unknown }>(
    "../../desktop/src/keep-awake-settings.js");
  const { createDesktopKeepAwakeSettingsCoordinator } = await vi.importActual<{
    createDesktopKeepAwakeSettingsCoordinator(store: unknown, controller: Controller): NativeKeepAwake;
  }>("../../desktop/src/keep-awake-settings-coordinator.js");
  let active = false;
  const start = vi.fn((_kind: "prevent-app-suspension") => { active = true; return 1; });
  const controller = createDesktopKeepAwakeController({ start, stop: () => { active = false; }, isStarted: () => active });
  const port = createDesktopKeepAwakeSettingsCoordinator(createDesktopKeepAwakeSettingsStore(join(directory, "desktop-prefs", "keep-awake.json")), controller);
  await port.initialize();
  return { port, controller, start };
}
async function windowFixture(directory: string, platform: string, onInteraction: () => void) {
  const { createDesktopWindowInteractionSettingsStore } = await vi.importActual<{ createDesktopWindowInteractionSettingsStore(path: string): NativeClick }>(
    "../../desktop/src/window-interaction-settings.js");
  const { createDesktopMainWindowCloseSettingsStore } = await vi.importActual<{ createDesktopMainWindowCloseSettingsStore(path: string, platform: string): NativeClose }>(
    "../../desktop/src/window-close-settings.js");
  const { createDesktopWindowSetupPort } = await vi.importActual<{ createDesktopWindowSetupPort(options: {
    platform: string; receiptDirectory: string; interaction(): NativeClick; close(): NativeClose; canChangeClose(): boolean; notifyInteraction(): void; notifyClose(): void;
  }): NativeWindowPort }>("../../desktop/src/setup-window-behavior-port.js");
  const click = createDesktopWindowInteractionSettingsStore(join(directory, "desktop-prefs", "interaction.json"));
  const close = createDesktopMainWindowCloseSettingsStore(join(directory, "desktop-prefs", "close.json"), platform);
  await Promise.all([click.initialize(), close.initialize()]);
  const notifyInteraction = vi.fn(onInteraction), notifyClose = vi.fn();
  const port = createDesktopWindowSetupPort({ platform, receiptDirectory: join(directory, "desktop-prefs", "setup-settings-receipts"),
    interaction: () => click, close: () => close, canChangeClose: () => true, notifyInteraction, notifyClose });
  return { port, click, close, notifyInteraction, notifyClose };
}
async function attach(node: RealPiSystemFixture, owner: PairedClient, hostKey: string, loseReceipt: boolean | "menubar" | "appearance" | "rendererPreferences" | "keepAwake", supportedMenuFixture = false,
  windowOptions?: { platform: string; interruptAfterClick?: boolean }, appearance?: AppearancePort, keepAwake?: NativeKeepAwake,
  remoteDesktopEnabled?: () => boolean) {
  const { createDesktopUpdateAutoSettingsStore } = await vi.importActual<{
    createDesktopUpdateAutoSettingsStore(path: string): Native & { setAutoRelaunchOnIdle(enabled: boolean): Promise<Choice> }
  }>("../../desktop/src/update-auto-settings.js");
  const { createDesktopUpdateChannelSettingsStore } = await vi.importActual<{
    createDesktopUpdateChannelSettingsStore(path: string): Native & { setEnableBeta(enabled: boolean): Promise<Choice> }
  }>("../../desktop/src/update-channel-settings.js");
  const { createDesktopSetupUpdatePort } = await vi.importActual<{ createDesktopSetupUpdatePort(options: {
    connection: { serverId: string; deviceId: string }; current(): boolean; auto(): Native; channel(): Native;
    notifyAuto(settings: Choice): void; notifyChannel(settings: Choice): void; menu(): NativeMenu | undefined; window?: NativeWindowPort;
    appearance?: AppearancePort; keepAwake?(): NativeKeepAwake; remoteDesktopEnabled?(): boolean
  }): DevicePeerDesktopSetupPort }>("../../desktop/src/setup-update-settings-port.js");
  const auto = createDesktopUpdateAutoSettingsStore(join(node.rootDirectory, "desktop-prefs", "updates.json"));
  const channel = createDesktopUpdateChannelSettingsStore(join(node.rootDirectory, "desktop-prefs", "channel.json"));
  await Promise.all([auto.initialize(), channel.initialize()]);
  let menu: NativeMenu | undefined, menuStore: NativeMenuStore | undefined;
  if (supportedMenuFixture) {
    const native = await vi.importActual<{ createMenuBarSettingsStore(path: string): NativeMenuStore;
      DesktopMenuBar: new(options: { available: boolean; store: NativeMenuStore; resolveHelper(): undefined;
        onSettings(): void; onAction(): void; onOpenApp(): void; onError(): void }) => NativeMenu;
    }>("../../desktop/src/menu-bar.js");
    menuStore = native.createMenuBarSettingsStore(join(node.rootDirectory, "desktop-prefs", "menubar.json"));
    menu = new native.DesktopMenuBar({ available: true, store: menuStore, resolveHelper: () => undefined,
      onSettings: () => {}, onAction: () => {}, onOpenApp: () => {}, onError: () => {} });
    // Exercise the supported Desktop owner and its real files on any CI host.
    // Its OS presentation is suspended throughout this protocol fixture.
    await menu.suspend("screen-lock");
    await menu.initialize();
  }
  const abort = new AbortController(), notifyAuto = vi.fn(), notifyChannel = vi.fn();
  const window = windowOptions && await windowFixture(node.rootDirectory, windowOptions.platform, () => { if (windowOptions.interruptAfterClick) abort.abort(); });
  const port = createDesktopSetupUpdatePort({ connection: { serverId: node.application.serverId, deviceId: owner.deviceId },
    current: () => !abort.signal.aborted, auto: () => auto, channel: () => channel, menu: () => menu, window: window?.port,
    appearance, keepAwake: keepAwake && (() => keepAwake), remoteDesktopEnabled, notifyAuto, notifyChannel });
  const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(node.rootDirectory, "recent.json"), desktopSetup: {
    read: port.read, async apply(action, controller, check) {
      const copied = await port.apply(action, controller, check);
      if (loseReceipt && action.group.case === (loseReceipt === true ? "autoUpdate" : loseReceipt)
        && !(typeof copied === "object" && "rendererReviewRejected" in copied)) { loseReceipt = false; abort.abort(); }
      return copied;
    }
  } });
  const route = runNodeDevicePeerAgentRoute({ connection: { credentialId: owner.connectionId, deviceId: owner.deviceId,
    serverId: node.application.serverId, origin: node.baseUrl, expectedDeviceKind: contract.DeviceKind.DESKTOP }, signal: abort.signal,
    executor, readAuthKey: async id => id === owner.connectionId ? owner.authKey : undefined,
    readRouteAuthorization: async id => id === owner.connectionId ? hostKey : undefined, readDefaultDeviceName: () => "Setup Desktop",
    isAuthorityCurrent: candidate => !abort.signal.aborted && candidate.credentialId === owner.connectionId });
  void route.catch(() => {});
  return { auto, channel, menuStore, window, notifyAuto, notifyChannel, close: async () => { abort.abort(); await route; await menu?.dispose(); } };
}
function managed(node: RealPiSystemFixture) {
  const hostKey = randomBytes(32).toString("base64url");
  const identity = node.application.connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
    defaultDeviceName: "Setup Desktop", platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: hostKey });
  node.application.connections.confirmTrustedDesktopConnection(identity.connection.id, identity.authKey);
  return { hostKey, owner: { deviceId: identity.connection.deviceId, connectionId: identity.connection.id,
    authKey: identity.authKey, clients: node.clients(identity.authKey) } };
}
const submit = (actor: PairedClient, payload: Payload, operationId: string = randomUUID()) => actor.clients.operation.submitOperation({
  connectionId: actor.connectionId, operationId, mutation: create(contract.OperationMutationSchema, { payload })
});
const read = async (actor: PairedClient) => (await actor.clients.settings.getSetupSettingsOverrides({})).overrides!;
const patch = (id: "autoUpdate" | "updateChannel", ownerDeviceId: string, enabled: boolean): Payload => ({
  case: "applySetupSettingsGroup", value: { group: { case: id, value: { ownerDeviceId, enabled } } }
});

async function seedTransferableMcp(node: RealPiSystemFixture, owner: PairedClient) {
  const credentials = node.application.credentials!;
  const secret = "setup-https-mcp-fixture-header-value";
  const ticket = credentials.createUploadTicket({ kind: "header_secret" });
  credentials.upload(ticket.credentialUploadTicketId, secret);
  const stored = await credentials.commitUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId, displayName: "Original managed header",
    kind: "header_secret", expiresAt: Date.now() + 60 * 60_000 });
  const id = "portable-https-mcp", endpoint = "https://mcp-setup.test/stream";
  const result = await submit(owner, { case: "upsertMcpServer", value: { mcpServerId: id, expectedRevision: { value: 0n },
    server: { displayName: "Original approved service", enabled: false, transport: contract.McpTransport.HTTP_SSE,
      transportConfig: { case: "sse", value: { endpoint } },
      credentialBindings: [{ target: contract.McpCredentialTarget.HEADER, targetName: "Authorization", credentialReferenceId: stored.credentialReferenceId }] } } });
  expect(result.operation?.state, result.operation?.error?.message).toBe(contract.OperationState.SUCCEEDED);
  return { secret, stored, id, endpoint };
}

it("copies only an approved sealed HTTPS MCP header and restores the original receipt across both service restarts", { timeout: 150_000 }, async () => {
  let source = await RealPiSystemFixture.start(), destination = await RealPiSystemFixture.start();
  try {
    const sourceDesktop = managed(source).owner, receiver = managed(destination).owner;
    const requester = await source.pair("Receiving computer for MCP");
    const unrelated = await source.pair("Other paired connection");
    const destinationVisitor = await destination.pair("Other receiving connection");
    const { secret, stored, id, endpoint } = await seedTransferableMcp(source, sourceDesktop);
    const server = (await read(requester)).mcpServers?.entries.find(row => row.mcpServerId === id);
    expect(server).toMatchObject({ endpoint, credentialsRequired: true });
    expect(server?.credentialTransferRevision?.value).toBeGreaterThan(0n);
    expect(Buffer.from(toBinary(contract.SetupMcpServerSchema, server!)).includes(secret)).toBe(false);
    const transferId = randomUUID();
    const begin = { transferId, sourceServerId: source.application.serverId, server };
    await expect(destinationVisitor.clients.settings.prepareSetupMcpCredentialTransfer(begin)).rejects.toMatchObject({ code: Code.PermissionDenied });
    const prepared = await receiver.clients.settings.prepareSetupMcpCredentialTransfer(begin);
    expect(prepared.applied).toBe(false);
    const offer = prepared.offer!;
    expect(offer.transferId).toBe(transferId);
    expect((await receiver.clients.settings.prepareSetupMcpCredentialTransfer({ ...begin, transferId: randomUUID() })).offer?.transferId).toBe(transferId);

    const requested = await requester.clients.settings.requestSetupMcpCredentialTransfer({ offer });
    expect(requested.review).toMatchObject({ requesterDeviceName: "Receiving computer for MCP", state: contract.SetupMcpCredentialTransferState.PENDING });
    expect(requested.sealed).toBeUndefined();
    expect(destination.application.mcpRouter!.list().find(row => row.id === id)).toBeUndefined();
    await expect(unrelated.clients.settings.requestSetupMcpCredentialTransfer({ offer })).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(requester.clients.settings.resolveSetupMcpCredentialTransfer({ transferId, approve: true })).rejects.toMatchObject({ code: Code.PermissionDenied });
    const reviews = (await sourceDesktop.clients.settings.listSetupMcpCredentialTransfers({})).reviews;
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ transferId, confirmationCode: requested.review!.confirmationCode, server: { endpoint } });
    expect((await sourceDesktop.clients.settings.resolveSetupMcpCredentialTransfer({ transferId, approve: true })).review?.state)
      .toBe(contract.SetupMcpCredentialTransferState.APPROVED);
    const sealed = (await requester.clients.settings.requestSetupMcpCredentialTransfer({ offer })).sealed!;
    expect(sealed?.ciphertext.byteLength).toBeGreaterThan(0);
    expect(Buffer.from(sealed.ciphertext).includes(secret)).toBe(false);
    const sourceRoot = source.rootDirectory, destinationRoot = destination.rootDirectory;
    await Promise.all([source.close({ removeRoot: false }), destination.close({ removeRoot: false })]);
    [source, destination] = await Promise.all([RealPiSystemFixture.start({ rootDirectory: sourceRoot }), RealPiSystemFixture.start({ rootDirectory: destinationRoot })]);
    const reopenedRequester = source.clients(requester.authKey), reopenedReceiver = destination.clients(receiver.authKey);
    expect((await reopenedRequester.settings.requestSetupMcpCredentialTransfer({ offer })).sealed).toEqual(sealed);
    const tampered = Uint8Array.from(sealed.ciphertext);
    tampered[0] = tampered[0]! ^ 1;
    await expect(reopenedReceiver.settings.applySetupMcpCredentialTransfer({ transferId, sealed: { ...sealed, ciphertext: tampered } }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(destination.application.mcpRouter!.list().find(row => row.id === id)).toBeUndefined();
    const receipt = await reopenedReceiver.settings.applySetupMcpCredentialTransfer({ transferId, sealed });
    expect(receipt).toMatchObject({ transferId, mcpServerId: id });
    const imported = destination.application.mcpRouter!.get(id);
    expect(imported).toMatchObject({ enabled: false, state: "disabled", version: 1n, credentialBindings: [{ name: "Authorization", configured: true }] });
    const importedReference = imported.credentialBindings[0]!.credentialReferenceId;
    expect(importedReference).not.toBe(stored.credentialReferenceId);
    expect(destination.application.credentials!.resolve(importedReference)).toBe(secret);
    expect(destination.application.credentials!.find(importedReference)?.expiresAt).toBe(stored.expiresAt);
    expect(destination.application.credentials!.list().some(row => row.credentialReferenceId === importedReference)).toBe(true);
    expect(await reopenedReceiver.settings.applySetupMcpCredentialTransfer({ transferId, sealed })).toEqual(receipt);

    const deletion = await submit({ ...receiver, clients: reopenedReceiver }, { case: "deleteMcpServer", value: { mcpServerId: id } });
    expect(deletion.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    await source.application.credentials!.replaceSecret(stored.credentialReferenceId, "rotated-setup-https-mcp-fixture");
    await expect(reopenedRequester.settings.requestSetupMcpCredentialTransfer({ offer })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const changed = (await reopenedRequester.settings.getSetupSettingsOverrides({})).overrides?.mcpServers?.entries.find(row => row.mcpServerId === id);
    expect(changed?.credentialTransferRevision?.value).not.toBe(server?.credentialTransferRevision?.value);
    const next = await reopenedReceiver.settings.prepareSetupMcpCredentialTransfer({ ...begin, server: changed, transferId: randomUUID() });
    expect(next.offer?.transferId).not.toBe(transferId);
    expect((await reopenedRequester.settings.requestSetupMcpCredentialTransfer({ offer: next.offer })).sealed).toBeUndefined();
    const decline = await source.clients(sourceDesktop.authKey).settings.resolveSetupMcpCredentialTransfer({ transferId: next.offer!.transferId, approve: false });
    expect(decline.review?.state).toBe(contract.SetupMcpCredentialTransferState.DECLINED);
    expect((await reopenedRequester.settings.requestSetupMcpCredentialTransfer({ offer: next.offer })).sealed).toBeUndefined();
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory: destinationRoot });
    const originalReceipt = destination.clients(receiver.authKey).settings;
    expect((await originalReceipt.prepareSetupMcpCredentialTransfer(begin)).applied).toBe(true);
    expect(await originalReceipt.applySetupMcpCredentialTransfer({ transferId, sealed })).toEqual(receipt);
    expect(destination.application.mcpRouter!.list().find(row => row.id === id)).toBeUndefined();
  } finally { await Promise.allSettled([source.close({ removeRoot: true }), destination.close({ removeRoot: true })]); }
});

async function pairBrowserWithDesktop(page: Page, node: RealPiSystemFixture, owner: PairedClient, name: string) {
  const completed = page.waitForResponse(response => response.url() === node.baseUrl + "/joko.v1.ConnectionService/CompletePairing"
    && response.request().method() === "POST");
  await pairMountedNode(page, node, name);
  const result = fromBinary(contract.CompletePairingResponseSchema, await (await completed).body()).result!;
  const viewer = { deviceId: result.device!.deviceId, connectionId: result.connection!.connectionId, authKey: result.authKey,
    clients: node.clients(result.authKey) };
  await submit(owner, { case: "setDeviceRemoteControlEnabled", value: { enabled: true } });
  await submit(viewer, { case: "setDeviceControlTargetEnabled", value: { targetDeviceId: owner.deviceId, enabled: true } });
  await submit(owner, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: viewer.deviceId, allowed: true } });
  return viewer;
}

it("uses the managed Desktop route, retains a late native setting and resumes the original conditional write after a lost reply and two restarts", { timeout: 150_000 }, async () => {
  const source = await RealPiSystemFixture.start();
  let destination: RealPiSystemFixture | undefined, sourceHost: Awaited<ReturnType<typeof attach>> | undefined;
  let targetHost: Awaited<ReturnType<typeof attach>> | undefined;
  try {
    destination = await RealPiSystemFixture.start();
    const from = managed(source), to = managed(destination);
    const observer = await source.pair("Source settings viewer");
    expect(await read(to.owner)).not.toHaveProperty("autoUpdate", expect.anything());
    await expect(source.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    sourceHost = await attach(source, from.owner, from.hostKey, false);
    targetHost = await attach(destination, to.owner, to.hostKey, true);
    await sourceHost.auto.setAutoRelaunchOnIdle(true);
    await sourceHost.channel.setEnableBeta(false);
    await waitFor(() => read(from.owner), value => value.updateChannel?.enabled === false, "source native update settings", 20_000);
    const nativeTarget = await waitFor(() => read(to.owner), value => value.autoUpdate?.ownerDeviceId === to.owner.deviceId, "destination native update settings", 20_000);
    expect(nativeTarget.autoUpdate?.enabled).toBeUndefined();
    expect(nativeTarget.updateChannel?.enabled).toBeUndefined();
    expect(nativeTarget.menubar).toBeUndefined();
    const noMenu = randomUUID();
    await expect(submit(to.owner, { case: "applySetupSettingsGroup", value: { group: {
      case: "menubar", value: { ownerDeviceId: to.owner.deviceId, privacy: true }
    } } }, noMenu)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(destination.application.store.findOperation(noMenu)).toBeUndefined();
    await submit(from.owner, { case: "setDeviceRemoteControlEnabled", value: { enabled: true } });
    await submit(observer, { case: "setDeviceControlTargetEnabled", value: { targetDeviceId: from.owner.deviceId, enabled: true } });
    await submit(from.owner, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: observer.deviceId, allowed: true } });
    const preview = await read(observer);
    expect(preview).toMatchObject({ autoUpdate: { enabled: true, ownerDeviceId: from.owner.deviceId }, updateChannel: { enabled: false, ownerDeviceId: from.owner.deviceId } });
    await submit(from.owner, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: observer.deviceId, allowed: false } });
    expect((await read(observer)).autoUpdate).toBeUndefined();
    await expect(submit(observer, patch("autoUpdate", from.owner.deviceId, false))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(submit(to.owner, patch("updateChannel", from.owner.deviceId, false))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await targetHost.channel.setEnableBeta(true);
    const retained = await submit(to.owner, patch("updateChannel", to.owner.deviceId, preview.updateChannel!.enabled!));
    expect(retained.operation).toMatchObject({ state: contract.OperationState.SUCCEEDED, result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } } } });
    expect(targetHost.channel.get()).toMatchObject({ enableBeta: true, isCustomized: true });

    const original = randomUUID(), body = patch("autoUpdate", to.owner.deviceId, preview.autoUpdate!.enabled!);
    await expect(submit(to.owner, body, original)).rejects.toBeDefined();
    expect(targetHost.auto.get()).toMatchObject({ autoRelaunchOnIdle: true, isCustomized: true });
    const pending = (await to.owner.clients.operation.getOperation({ operationId: original })).operation!;
    expect(pending).toMatchObject({ state: contract.OperationState.RUNNING, operationId: original, connectionId: to.owner.connectionId, mutation: { payload: body } });
    await expect(submit(to.owner, patch("autoUpdate", to.owner.deviceId, false), original)).rejects.toBeDefined();
    const other = await destination.pair("Other connection");
    await expect(submit(other, body, original)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await targetHost.close(); targetHost = undefined;
    const directory = destination.rootDirectory;
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory: directory });
    const resumed = { ...to.owner, clients: destination.clients(to.owner.authKey) };
    const restored = (await resumed.clients.operation.getOperation({ operationId: original })).operation!;
    expect(restored.state).toBe(pending.state);
    expect(restored.requestSha256Hex).toBe(pending.requestSha256Hex);
    expect((await read(resumed)).autoUpdate).toBeUndefined();
    targetHost = await attach(destination, resumed, to.hostKey, false);
    const after = await waitFor(() => read(resumed), value => value.autoUpdate?.enabled === true, "reopened native update choices", 20_000);
    expect(after.updateChannel?.enabled).toBe(true);
    await targetHost.auto.reset();
    const completed = (await resumed.clients.operation.submitOperation({ operationId: original, connectionId: resumed.connectionId, mutation: restored.mutation })).operation!;
    expect(completed).toMatchObject({ state: contract.OperationState.SUCCEEDED, requestSha256Hex: pending.requestSha256Hex,
      result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } } } });
    expect(targetHost.auto.get()).toMatchObject({ autoRelaunchOnIdle: false, isCustomized: false });
    expect(targetHost.notifyAuto).not.toHaveBeenCalled();
    expect((await submit(resumed, body, original)).operation?.result).toEqual(completed.result);
  } finally {
    await Promise.allSettled([sourceHost?.close(), targetHost?.close()]);
    await Promise.allSettled([source.close({ removeRoot: true }), destination?.close({ removeRoot: true })]);
  }
});

it("routes keep-awake through the receiving Desktop and recovers its native receipt after a newer local power choice", { timeout: 120_000 }, async () => {
  const source = await RealPiSystemFixture.start();
  let destination: RealPiSystemFixture | undefined, sourceHost: Awaited<ReturnType<typeof attach>> | undefined;
  let targetHost: Awaited<ReturnType<typeof attach>> | undefined;
  try {
    destination = await RealPiSystemFixture.start();
    const from = managed(source), to = managed(destination);
    const [original, receiving] = await Promise.all([keepAwakeFixture(source.rootDirectory), keepAwakeFixture(destination.rootDirectory)]);
    await original.port.setEnabled(true);
    sourceHost = await attach(source, from.owner, from.hostKey, false, false, undefined, undefined, original.port);
    targetHost = await attach(destination, to.owner, to.hostKey, "keepAwake", false, undefined, undefined, receiving.port);
    const ready = await waitFor(() => read(from.owner), value => value.keepAwake?.enabled === true, "source keep-awake owner", 20_000);
    expect(ready.keepAwake?.ownerDeviceId).toBe(from.owner.deviceId);
    const target = await waitFor(() => read(to.owner), value => value.keepAwake?.ownerDeviceId === to.owner.deviceId, "receiving keep-awake owner", 20_000);
    expect(target.keepAwake?.enabled).toBeUndefined();
    const body: Payload = { case: "applySetupSettingsGroup", value: { group: {
      case: "keepAwake", value: { ownerDeviceId: to.owner.deviceId, enabled: ready.keepAwake!.enabled }
    } } };
    const other = await destination.pair("Other authenticated device");
    const skipped = randomUUID();
    await expect(submit(other, body, skipped)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(destination.application.store.findOperation(skipped)).toBeUndefined();
    const originalId = randomUUID();
    await expect(submit(to.owner, body, originalId)).rejects.toBeDefined();
    expect(receiving.controller.isActive()).toBe(true);
    expect(receiving.start).toHaveBeenCalledOnce();
    const pending = (await to.owner.clients.operation.getOperation({ operationId: originalId })).operation!;
    expect(pending).toMatchObject({ state: contract.OperationState.RUNNING, mutation: { payload: body } });
    await targetHost.close(); targetHost = undefined;
    const directory = destination.rootDirectory;
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory: directory });
    const reopened = { ...to.owner, clients: destination.clients(to.owner.authKey) };
    const restarted = await keepAwakeFixture(directory);
    expect(restarted.controller.isActive()).toBe(true);
    expect(restarted.start).toHaveBeenCalledOnce();
    await restarted.port.setEnabled(false);
    targetHost = await attach(destination, reopened, to.hostKey, false, false, undefined, undefined, restarted.port);
    await waitFor(() => read(reopened), value => value.keepAwake?.ownerDeviceId === to.owner.deviceId, "reopened receiving keep-awake owner", 20_000);
    const recovered = (await submit(reopened, body, originalId)).operation!;
    expect(recovered).toMatchObject({ state: contract.OperationState.SUCCEEDED, requestSha256Hex: pending.requestSha256Hex,
      result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } } } });
    expect((await submit(reopened, body, originalId)).operation?.result).toEqual(recovered.result);
    expect(await restarted.port.get()).toEqual({ enabled: false });
    expect(restarted.controller.isActive()).toBe(false);
    expect(restarted.start).toHaveBeenCalledOnce();
    expect(original.controller.isActive()).toBe(true);
  } finally {
    await Promise.allSettled([sourceHost?.close(), targetHost?.close()]);
    await Promise.allSettled([source.close({ removeRoot: true }), destination?.close({ removeRoot: true })]);
  }
});

it("copies the managed Desktop remote-control switch through the original Device owner without assigning a controller", { timeout: 90_000 }, async () => {
  const source = await RealPiSystemFixture.start();
  let destination: RealPiSystemFixture | undefined, sourceHost: Awaited<ReturnType<typeof attach>> | undefined;
  let targetHost: Awaited<ReturnType<typeof attach>> | undefined;
  try {
    destination = await RealPiSystemFixture.start();
    const from = managed(source), to = managed(destination);
    type RemoteDesktopStore = {
      initialize(): Promise<{ enabled: boolean }>; get(): { enabled: boolean }; setEnabled(enabled: boolean): Promise<unknown>;
    };
    const { createDesktopRemoteDesktopSettingsStore } = await vi.importActual<{
      createDesktopRemoteDesktopSettingsStore(path: string): RemoteDesktopStore;
    }>("../../desktop/src/remote-desktop-settings.js");
    const originalRemoteDesktop = createDesktopRemoteDesktopSettingsStore(join(source.rootDirectory, "desktop-prefs", "remote-desktop.json"));
    const receivingRemoteDesktop = createDesktopRemoteDesktopSettingsStore(join(destination.rootDirectory, "desktop-prefs", "remote-desktop.json"));
    await originalRemoteDesktop.setEnabled(true);
    await receivingRemoteDesktop.initialize();
    source.application.store.setSetting("service", "orchestrator", "settings.automation.computer", { format: 1, enabled: true });
    sourceHost = await attach(source, from.owner, from.hostKey, false, false, undefined, undefined, undefined, () => originalRemoteDesktop.get().enabled);
    targetHost = await attach(destination, to.owner, to.hostKey, false, false, undefined, undefined, undefined, () => receivingRemoteDesktop.get().enabled);
    const sourcePermissionHints = await waitFor(() => read(from.owner), value => value.remoteDesktopEnabled === true, "source Desktop permission hint", 20_000);
    expect(sourcePermissionHints.computerAutomationEnabled).toBe(true);
    expect((await from.owner.clients.settings.getSetupSettingsOverrides({ inspectComputer: true })).hasSetupItems).toBe(true);
    const originalToggle: Payload = { case: "setDeviceRemoteControlEnabled", value: { enabled: true } };
    expect((await submit(from.owner, originalToggle)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    const ready = await waitFor(() => read(from.owner), value => value.remoteControl?.enabled === true, "source Desktop remote control", 20_000);
    expect(ready.remoteControl?.ownerDeviceId).toBe(from.owner.deviceId);
    const existing = await waitFor(() => read(to.owner), value => value.remoteControl?.ownerDeviceId === to.owner.deviceId, "receiving Desktop remote control", 20_000);
    expect(existing.remoteControl?.enabled).toBeUndefined();
    expect(existing.remoteDesktopEnabled).toBe(false);
    expect(existing.computerAutomationEnabled).toBe(false);
    const body: Payload = { case: "applySetupSettingsGroup", value: { group: {
      case: "remoteControl", value: { ownerDeviceId: to.owner.deviceId, enabled: ready.remoteControl!.enabled }
    } } };
    const outside = await destination.pair("Other authenticated device");
    const block = await submit(to.owner, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: outside.deviceId, allowed: false } });
    expect(block.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    const relation = destination.application.store.getDeviceControlRelation(outside.deviceId, to.owner.deviceId);
    const id = randomUUID();
    await expect(submit(outside, body, id)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(destination.application.store.findOperation(id)).toBeUndefined();
    const result = (await submit(to.owner, body, id)).operation!;
    expect(result).toMatchObject({ state: contract.OperationState.SUCCEEDED, connectionId: to.owner.connectionId,
      result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } } } });
    expect(destination.application.store.getDevice(to.owner.deviceId).remoteControlEnabled).toBe(true);
    expect(destination.application.store.getDeviceControlRelation(outside.deviceId, to.owner.deviceId)).toEqual(relation);
    expect((await read(outside)).remoteControl).toBeUndefined();
    expect((await read(outside)).remoteDesktopEnabled).toBeUndefined();
    expect((await to.owner.clients.settings.getSettings({})).settings?.setupOverrides?.remoteDesktopEnabled).toBeUndefined();
    expect(receivingRemoteDesktop.get().enabled).toBe(false);
    expect(destination.application.computerAutomation!.enabled()).toBe(false);
    expect((await submit(to.owner, body)).operation?.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } });
    expect((await submit(to.owner, { case: "setDeviceRemoteControlEnabled", value: { enabled: false } })).operation?.state)
      .toBe(contract.OperationState.SUCCEEDED);
    await targetHost.close(); targetHost = undefined;
    const directory = destination.rootDirectory;
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory: directory });
    const reopened = { ...to.owner, clients: destination.clients(to.owner.authKey) };
    expect((await submit(reopened, body, id)).operation?.result).toEqual(result.result);
    expect((await reopened.clients.operation.getOperation({ operationId: id })).operation?.requestSha256Hex).toBe(result.requestSha256Hex);
    expect(destination.application.store.getDevice(to.owner.deviceId).remoteControlEnabled).toBe(false);
    expect(source.application.store.getDevice(from.owner.deviceId).remoteControlEnabled).toBe(true);
  } finally {
    await Promise.allSettled([sourceHost?.close(), targetHost?.close()]);
    await Promise.allSettled([source.close({ removeRoot: true }), destination?.close({ removeRoot: true })]);
  }
});

it("replays the native menu field receipt across two mounted services and a restarted Desktop with its presentation suspended", { timeout: 150_000 }, async () => {
  const source = await RealPiSystemFixture.start();
  let destination: RealPiSystemFixture | undefined, sourceHost: Awaited<ReturnType<typeof attach>> | undefined;
  let host: Awaited<ReturnType<typeof attach>> | undefined;
  try {
    destination = await RealPiSystemFixture.start();
    const from = managed(source), to = managed(destination);
    sourceHost = await attach(source, from.owner, from.hostKey, false, true);
    host = await attach(destination, to.owner, to.hostKey, "menubar", true);
    const known = "menu-preference:" + "3".repeat(64), privateLegacy = "old-local-source";
    await sourceHost.menuStore!.patch({ statusText: "task", privacy: true, scope: "local", currency: "CNY", order: [known, privateLegacy] });
    const incoming = (await waitFor(() => read(from.owner), value => Boolean(value.menubar?.order), "source native menu settings", 20_000)).menubar!;
    expect(incoming).toMatchObject({ ownerDeviceId: from.owner.deviceId, order: { ids: [known], unavailableCount: 1 } });
    expect(JSON.stringify(incoming)).not.toContain(privateLegacy);
    const target = await waitFor(() => read(to.owner), value => value.menubar?.ownerDeviceId === to.owner.deviceId, "target native menu settings", 20_000);
    expect(target.menubar?.statusText).toBeUndefined();
    const original = randomUUID();
    const make = (value: MessageInitShape<typeof contract.SetupDesktopMenubarSettingSchema>): Payload => ({
      case: "applySetupSettingsGroup", value: { group: { case: "menubar", value } }
    });
    await expect(submit(to.owner, make({ ...incoming, ownerDeviceId: to.owner.deviceId }))).rejects.toMatchObject({ code: Code.InvalidArgument });
    const body = make({ ...incoming, ownerDeviceId: to.owner.deviceId,
      order: create(contract.SetupDesktopMenubarSourceListSchema, { ids: incoming.order!.ids }) });
    const other = await destination.pair("Unrelated connection");
    expect((await read(other)).menubar).toBeUndefined();
    await expect(submit(other, body)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await host.menuStore!.patch({ statusText: "lowest" });
    await expect(submit(to.owner, body, original)).rejects.toBeDefined();
    expect(host.menuStore!.get()).toMatchObject({ order: [known], currency: "CNY", statusText: "lowest", privacy: true, scope: "local" });
    const pending = (await to.owner.clients.operation.getOperation({ operationId: original })).operation!;
    expect(pending).toMatchObject({ state: contract.OperationState.RUNNING, operationId: original, connectionId: to.owner.connectionId });
    const directory = destination.rootDirectory;
    await host.close(); host = undefined;
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory: directory });
    const resumed = { ...to.owner, clients: destination.clients(to.owner.authKey) };
    const saved = (await resumed.clients.operation.getOperation({ operationId: original })).operation!;
    expect(saved.state).toBe(contract.OperationState.RUNNING); expect(saved.requestSha256Hex).toBe(pending.requestSha256Hex);
    host = await attach(destination, resumed, to.hostKey, false, true);
    await waitFor(() => read(resumed), value => value.menubar?.currency === contract.SetupDesktopMenubarSetting_Currency.CNY, "reopened native menu receipt", 20_000);
    await host.menuStore!.patch({ currency: "auto", privacy: false });
    const done = (await resumed.clients.operation.submitOperation({ operationId: original, connectionId: resumed.connectionId, mutation: saved.mutation })).operation!;
    expect(done).toMatchObject({ state: contract.OperationState.SUCCEEDED, requestSha256Hex: pending.requestSha256Hex,
      result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 4, retainedFields: 1 } } } });
    expect(host.menuStore!.get()).toMatchObject({ currency: "auto", privacy: false, order: [known], statusText: "lowest" });
    await expect(submit(resumed, make({ ownerDeviceId: resumed.deviceId, privacy: true }), original)).rejects.toBeDefined();
    expect((await submit(resumed, body, original)).operation?.result).toEqual(done.result);
  } finally {
    await Promise.allSettled([sourceHost?.close(), host?.close()]);
    await Promise.allSettled([source.close({ removeRoot: true }), destination?.close({ removeRoot: true })]);
  }
});

it("resumes the original Windows settings group across two services after the activation click commits and the close file is still untouched", { timeout: 150_000 }, async () => {
  const source = await RealPiSystemFixture.start();
  let destination: RealPiSystemFixture | undefined, sourceHost: Awaited<ReturnType<typeof attach>> | undefined;
  let host: Awaited<ReturnType<typeof attach>> | undefined;
  try {
    destination = await RealPiSystemFixture.start();
    const from = managed(source), to = managed(destination);
    sourceHost = await attach(source, from.owner, from.hostKey, false, false, { platform: "win32" });
    host = await attach(destination, to.owner, to.hostKey, false, false, { platform: "win32", interruptAfterClick: true });
    await sourceHost.window!.click.setSwallowActivationClick(true);
    await sourceHost.window!.close.set({ behavior: "tray", expectedRevision: 0 });
    const incoming = (await waitFor(() => read(from.owner), value => value.windowBehavior?.windowsCloseBehavior?.choice === contract.SetupDesktopWindowCloseSetting_Choice.TRAY,
      "source window behavior", 20_000)).windowBehavior!;
    expect(incoming).toMatchObject({ ownerDeviceId: from.owner.deviceId, swallowActivationClick: { enabled: true } });
    const target = await waitFor(() => read(to.owner), value => Boolean(value.windowBehavior?.windowsCloseBehavior), "destination window controls", 20_000);
    expect(target.windowBehavior?.linuxCloseBehavior).toBeUndefined();
    const make = (value: MessageInitShape<typeof contract.SetupDesktopWindowBehaviorSettingSchema>): Payload =>
      ({ case: "applySetupSettingsGroup", value: { group: { case: "windowBehavior", value } } });
    const unavailable = randomUUID();
    await expect(submit(to.owner, make({ ownerDeviceId: to.owner.deviceId, linuxCloseBehavior: { choice: contract.SetupDesktopWindowCloseSetting_Choice.QUIT } }), unavailable))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(destination.application.store.findOperation(unavailable)).toBeUndefined();
    const original = randomUUID(), body = make({ ...incoming, ownerDeviceId: to.owner.deviceId });
    const unrelated = await destination.pair("Other window controller");
    await expect(submit(unrelated, body)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(submit(to.owner, body, original)).rejects.toBeDefined();
    expect(host.window!.click.get()).toEqual({ swallowActivationClick: true });
    expect(host.window!.close.get()).toEqual({ behavior: null, revision: 0 });
    const pending = (await to.owner.clients.operation.getOperation({ operationId: original })).operation!;
    expect(pending.state).toBe(contract.OperationState.RUNNING);
    await host.close(); host = undefined;
    const directory = destination.rootDirectory;
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory: directory });
    const resumed = { ...to.owner, clients: destination.clients(to.owner.authKey) };
    const saved = (await resumed.clients.operation.getOperation({ operationId: original })).operation!;
    expect(saved.state).toBe(contract.OperationState.RUNNING); expect(saved.requestSha256Hex).toBe(pending.requestSha256Hex);
    host = await attach(destination, resumed, to.hostKey, false, false, { platform: "win32" });
    await waitFor(() => read(resumed), value => value.windowBehavior?.swallowActivationClick?.enabled === true, "reopened committed activation click", 20_000);
    await host.window!.click.setSwallowActivationClick(false);
    await host.window!.close.set({ behavior: "quit", expectedRevision: 0 });
    const done = (await resumed.clients.operation.submitOperation({ operationId: original, connectionId: resumed.connectionId, mutation: saved.mutation })).operation!;
    expect(done).toMatchObject({ requestSha256Hex: pending.requestSha256Hex, state: contract.OperationState.SUCCEEDED,
      result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 1 } } } });
    expect(host.window!.click.get()).toEqual({ swallowActivationClick: false });
    expect(host.window!.close.get()).toEqual({ behavior: "quit", revision: 1 });
    expect(host.window!.notifyInteraction).not.toHaveBeenCalled(); expect(host.window!.notifyClose).not.toHaveBeenCalled();
    await expect(submit(resumed, make({ ownerDeviceId: resumed.deviceId, swallowActivationClick: { enabled: false } }), original)).rejects.toBeDefined();
  } finally {
    await Promise.allSettled([sourceHost?.close(), host?.close()]);
    await Promise.allSettled([source.close({ removeRoot: true }), destination?.close({ removeRoot: true })]);
  }
});

const mounted = process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR ? it : it.skip;
mounted("reviews the same code in two managed Desktop settings and saves the MCP server through the real browser route", { timeout: 180_000 }, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  const destination = await RealPiSystemFixture.start({ webDirectory });
  const source = await RealPiSystemFixture.start({ webDirectory, corsOrigins: [destination.baseUrl] });
  const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  try {
    const from = managed(source), to = managed(destination);
    const { id, secret } = await seedTransferableMcp(source, from.owner);
    const open = async (fixture: RealPiSystemFixture, actor: PairedClient, name: string) => {
      const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 960 } });
      await routeFixtureDiscovery(context, fixture.baseUrl);
      return (await mountAppearanceRenderer(context, fixture.baseUrl, { connection: {
        profileId: actor.connectionId, deviceId: actor.deviceId, serverId: fixture.application.serverId, name, origin: fixture.baseUrl
      }, credentials: new Map([[actor.connectionId, actor.authKey]]) })).page;
    };
    const [sourcePage, receiverPage] = await Promise.all([open(source, from.owner, "MCP source Desktop"), open(destination, to.owner, "MCP receiver Desktop")]);
    await sourcePage.getByRole("button", { name: "Connect locally", exact: true }).click();
    await pairMountedNode(receiverPage, source, "MCP receiver requesting setup");
    await receiverPage.getByRole("button", { name: "Disconnect", exact: true }).click();
    await receiverPage.getByRole("button", { name: "Connect locally", exact: true }).click();
    await receiverPage.locator(".connection-card").waitFor({ state: "hidden" });
    await receiverPage.evaluate(() => { location.hash = "#/settings/general"; });
    const migration = receiverPage.locator("section.settings-card").filter({ has: receiverPage.getByRole("heading", { name: "Migrate settings", exact: true }) });
    await migration.getByRole("combobox").selectOption({ index: 1 });
    await migration.getByRole("button", { name: "Preview source settings" }).click();
    await migration.getByRole("button", { name: "Review MCP server" }).click();
    await migration.getByRole("button", { name: "Request credential transfer" }).click();
    const pending = migration.getByText(/Confirm that its approval request shows/u);
    await pending.waitFor();
    const code = (await pending.innerText()).match(/\b[A-F\d]{8}\b/u)?.[0];
    expect(code).toBeTruthy();
    expect(destination.application.mcpRouter!.list().find(row => row.id === id)).toBeUndefined();
    await sourcePage.evaluate(() => { location.hash = "#/settings/tools/mcp"; });
    const approvals = sourcePage.getByRole("region", { name: "MCP credential transfer requests" });
    await approvals.getByText(code!, { exact: false }).waitFor();
    await approvals.getByRole("button", { name: "Approve transfer", exact: true }).click();
    await approvals.getByRole("button", { name: "Approve transfer", exact: true }).waitFor({ state: "hidden" });
    const send = receiverPage.waitForRequest(request => request.url().endsWith("/joko.v1.SettingsService/ApplySetupMcpCredentialTransfer"));
    await migration.getByRole("button", { name: "Check source approval", exact: true }).click();
    await migration.getByText(/The MCP server and its credentials are saved/u).waitFor();
    expect((await send).postDataBuffer()?.includes(secret)).toBe(false);
    const transferred = destination.application.mcpRouter!.get(id);
    expect(transferred).toMatchObject({ enabled: false, credentialBindings: [{ name: "Authorization", configured: true }] });
    expect(destination.application.credentials!.resolve(transferred.credentialBindings[0]!.credentialReferenceId)).toBe(secret);
  } finally {
    await browser.close();
    await Promise.allSettled([source.close({ removeRoot: true }), destination.close({ removeRoot: true })]);
  }
});

mounted("imports application preferences only from the reviewing managed document and recovers its original database receipt", { timeout: 180_000 }, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  let destination = await RealPiSystemFixture.start({ webDirectory });
  const source = await RealPiSystemFixture.start({ webDirectory, corsOrigins: [destination.baseUrl] });
  const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  let sourceHost: Awaited<ReturnType<typeof attach>> | undefined, targetHost: Awaited<ReturnType<typeof attach>> | undefined;
  try {
    const from = managed(source), to = managed(destination);
    const sourceContext = await browser.newContext(), targetContext = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await routeFixtureDiscovery(targetContext, destination.baseUrl);
    const native = { connection: { profileId: to.owner.connectionId, deviceId: to.owner.deviceId, serverId: destination.application.serverId,
      name: "Receiving Desktop", origin: destination.baseUrl }, credentials: new Map([[to.owner.connectionId, to.owner.authKey]]) };
    const sourceRenderer = await mountAppearanceRenderer(sourceContext, source.baseUrl);
    let targetRenderer = await mountAppearanceRenderer(targetContext, destination.baseUrl, native);
    await expect.poll(() => [sourceRenderer.storeId, targetRenderer.storeId].every(Boolean), { timeout: 20_000 }).toBe(true);
    const incoming = { theme: "light", locale: "en", sessionNotificationsEnabled: false, streamFadeEnabled: false, messageNavRailEnabled: false,
      composerSendShortcut: "modifier-enter", composerFollowUpBehavior: "steer", webLinkOpenPreference: "sidebar" } as const;
    await appearanceRow(sourceRenderer.page, { ...incoming, localLinkOpenPreference: "external", personalizationPrompts: { private: "source only" } });
    await appearanceRow(targetRenderer.page, { sessionNotificationsEnabled: false, chatWidthPercent: 70 });
    sourceHost = await attach(source, from.owner, from.hostKey, false, false, undefined, sourceRenderer.host);
    targetHost = await attach(destination, to.owner, to.hostKey, "rendererPreferences", false, undefined, targetRenderer.host);
    const sourceState = await waitFor(() => read(from.owner), value => Boolean(value.rendererPreferences), "original source application database", 20_000);
    expect(contract.decodeRendererPreferences(sourceState.rendererPreferences!)).toEqual(incoming);
    const targetState = await waitFor(() => read(to.owner), value => Boolean(value.rendererPreferences), "original local reviewer database", 20_000);
    const owner = targetState.rendererPreferences!, setting = { ownerDeviceId: owner.ownerDeviceId, clientStoreId: owner.clientStoreId, streamFadeEnabled: false };
    expect(setting.clientStoreId).not.toBe(sourceState.rendererPreferences!.clientStoreId);
    const payload: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "rendererPreferences", value: setting } } };
    const outside = await destination.pair("Other authenticated reviewer");
    await submit(to.owner, { case: "setDeviceRemoteControlEnabled", value: { enabled: true } });
    await submit(outside, { case: "setDeviceControlTargetEnabled", value: { targetDeviceId: to.owner.deviceId, enabled: true } });
    await submit(to.owner, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: outside.deviceId, allowed: true } });
    expect((await read(outside)).rendererPreferences?.ownerDeviceId).toBe(to.owner.deviceId);
    await expect(submit(outside, payload)).rejects.toMatchObject({ code: Code.PermissionDenied });
    const unreviewedId = randomUUID();
    expect((await submit(to.owner, payload, unreviewedId)).operation?.state).toBe(contract.OperationState.FAILED);
    expect((await to.owner.clients.operation.getOperation({ operationId: unreviewedId })).operation?.state).toBe(contract.OperationState.FAILED);
    expect((await appearanceRow(targetRenderer.page)).streamFadeEnabled).toBeUndefined();

    const page = targetRenderer.page;
    const renderErrors: string[] = [];
    page.on("pageerror", error => renderErrors.push(error.message.slice(0, 200)));
    page.on("console", message => { if (message.type() === "error" && message.text().includes("TypeError")) renderErrors.push(message.text().slice(0, 300)); });
    await pairBrowserWithDesktop(page, source, from.owner, "Paired source for application preferences");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    const connect = async (document: Page) => {
      await expect.poll(() => document.locator("body").innerText().then(body => [body.slice(0, 3_000), ...renderErrors].join("\n")), { timeout: 7_000 }).toContain("Connect locally");
      await document.getByRole("button", { name: "Connect locally", exact: true }).click();
    };
    const settings = async (document: Page) => {
      await document.locator(".connection-card").waitFor({ state: "hidden" });
      await document.evaluate(() => { location.hash = "#/settings/general"; });
      return document.locator("section.settings-card").filter({ has: document.getByRole("heading", { name: "Migrate settings", exact: true }) });
    };
    await connect(page);
    const section = await settings(page);
    await section.getByRole("combobox").selectOption({ index: 1 });
    await section.getByRole("button", { name: "Preview source settings" }).click();
    const group = section.locator("fieldset").filter({ has: page.getByRole("checkbox", { name: "Application preferences", exact: true }) });
    await group.waitFor();
    expect(await group.locator("li").count()).toBe(8);
    expect(await group.getByRole("checkbox").isChecked()).toBe(false);
    await group.getByRole("checkbox").check();
    await appearanceRow(page, { composerSendShortcut: "modifier-enter" });
    const requests: Uint8Array[] = [];
    function observe(document: Page) { document.on("request", r => {
      if (r.url() !== destination.baseUrl + "/joko.v1.OperationService/SubmitOperation") return;
      const body = r.postDataBuffer();
      if (body && fromBinary(contract.SubmitOperationRequestSchema, body).mutation?.payload.case === "applySetupSettingsGroup") requests.push(body);
    }); }
    observe(page);
    await section.getByRole("button", { name: "Apply selected groups" }).click();
    await section.getByRole("button", { name: "Retry original Desktop setting" }).waitFor();
    expect(requests).toHaveLength(1);
    const original = fromBinary(contract.SubmitOperationRequestSchema, requests[0]!);
    expect(original.connectionId).toBe(to.owner.connectionId);
    expect(original.mutation!.payload).toMatchObject({ case: "applySetupSettingsGroup", value: { group: { case: "rendererPreferences",
      value: { ownerDeviceId: to.owner.deviceId, clientStoreId: owner.clientStoreId, composerFollowUpBehavior: contract.SetupRendererPreferences_FollowUp.STEER } } } });
    const pending = (await to.owner.clients.operation.getOperation({ operationId: original.operationId })).operation!;
    expect(pending.state).toBe(contract.OperationState.RUNNING);
    expect(await appearanceRow(page)).toMatchObject({ ...incoming, chatWidthPercent: 70 });
    expect(await appearanceRow(page)).not.toHaveProperty("personalizationPrompts");
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
    const preference = page.getByRole("combobox", { name: "Messages sent during a run", exact: true });
    await expect.poll(() => preference.innerText()).toContain("Steer current run");
    await preference.click();
    await page.getByRole("option", { name: "Follow up after completion", exact: true }).click();
    await expect.poll(async () => (await appearanceRow(page)).composerFollowUpBehavior).toBeUndefined();
    await targetRenderer.close(); await targetHost.close(); targetHost = undefined;
    const rootDirectory = destination.rootDirectory, port = Number(new URL(destination.baseUrl).port);
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory, port, webDirectory });
    const resumed = { ...to.owner, clients: destination.clients(to.owner.authKey) };
    targetRenderer = await mountAppearanceRenderer(targetContext, destination.baseUrl, native);
    expect((await resumed.clients.operation.getOperation({ operationId: original.operationId })).operation).toMatchObject({
      state: contract.OperationState.RUNNING, requestSha256Hex: pending.requestSha256Hex });
    targetHost = await attach(destination, resumed, to.hostKey, false, false, undefined, targetRenderer.host);
    await waitFor(() => read(resumed), snap => snap.rendererPreferences?.clientStoreId === owner.clientStoreId, "reopened receiving database", 20_000);
    observe(targetRenderer.page);
    const restoredConnection = await Promise.race([
      targetRenderer.page.getByRole("button", { name: "Connect locally", exact: true }).waitFor().then(() => "manual"),
      targetRenderer.page.getByRole("button", { name: "Disconnect", exact: true }).waitFor().then(() => "connected")
    ]);
    if (restoredConnection === "manual") await connect(targetRenderer.page);
    const restored = await settings(targetRenderer.page);
    await restored.getByRole("button", { name: "Check original receipt" }).click();
    expect(requests).toHaveLength(1);
    await restored.getByRole("button", { name: "Retry original Desktop setting" }).click();
    await restored.getByText("Application preferences · 6 copied · 1 kept locally during apply", { exact: true }).waitFor();
    expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
    expect((await resumed.clients.operation.getOperation({ operationId: original.operationId })).operation).toMatchObject({
      state: contract.OperationState.SUCCEEDED, requestSha256Hex: pending.requestSha256Hex,
      result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 6, retainedFields: 1 } } } });
    expect((await appearanceRow(targetRenderer.page)).composerFollowUpBehavior).toBeUndefined();
  } finally {
    await Promise.allSettled([sourceHost?.close(), targetHost?.close(), browser.close()]);
    await Promise.allSettled([source.close({ removeRoot: true }), destination.close({ removeRoot: true })]);
  }
});

mounted("copies approved appearance fields between real renderer databases and resumes only the original target store after losing its durable receipt", { timeout: 180_000 }, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  let destination = await RealPiSystemFixture.start({ webDirectory });
  const source = await RealPiSystemFixture.start({ webDirectory, corsOrigins: [destination.baseUrl] });
  let sourceHost: Awaited<ReturnType<typeof attach>> | undefined, targetHost: Awaited<ReturnType<typeof attach>> | undefined;
  const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  try {
    const from = managed(source), to = managed(destination);
    const [sourceContext, targetContext, controlling] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext({ locale: "en-US" })]);
    const sourceRenderer = await mountAppearanceRenderer(sourceContext, source.baseUrl);
    let targetRenderer = await mountAppearanceRenderer(targetContext, destination.baseUrl);
    await expect.poll(() => [sourceRenderer.storeId, targetRenderer.storeId].filter(Boolean).length, { timeout: 15_000 }).toBe(2);
    const databaseId = targetRenderer.storeId!;
    expect(databaseId).not.toEqual(sourceRenderer.storeId);
    const values = { uiFamily: "Inter", codeFamily: "Source mono", terminalFamily: "Courier Prime", uiSize: 17, codeSize: 16, terminalSize: 12, windowZoom: 1.2 };
    await appearanceRow(sourceRenderer.page, { ...values, chatWidthPercent: 81, theme: "dark", locale: "zh-CN" });
    await appearanceRow(targetRenderer.page, { codeFamily: "Existing mono", chatWidthPercent: 65, theme: "light" });
    sourceHost = await attach(source, from.owner, from.hostKey, false, false, undefined, sourceRenderer.host);
    targetHost = await attach(destination, to.owner, to.hostKey, "appearance", false, undefined, targetRenderer.host);
    const unreadable = await waitFor(() => read(from.owner), value => Boolean(value.autoUpdate) && value.partial, "unreadable original appearance record", 20_000);
    expect(unreadable.appearance).toBeUndefined();
    expect(await appearanceRow(sourceRenderer.page)).toMatchObject({ chatWidthPercent: 81, ...values });
    await appearanceRow(sourceRenderer.page, { chatWidthPercent: 80 });
    const extracted = await waitFor(() => read(from.owner), value => value.appearance?.windowZoom === 1.2, "source renderer preferences", 20_000);
    expect(extracted.appearance).toMatchObject({ ...values, ownerDeviceId: from.owner.deviceId, clientStoreId: sourceRenderer.storeId });
    expect(Object.keys(extracted.appearance!).sort()).toEqual([...Object.keys(values), "$typeName", "clientStoreId", "ownerDeviceId"].sort());
    await waitFor(() => read(to.owner), value => value.appearance?.codeFamily === "Existing mono", "target renderer preferences", 20_000);
    const wrongOwner = await destination.pair("Unapproved appearance viewer");
    expect((await read(wrongOwner)).appearance).toBeUndefined();
    const mismatched = randomUUID();
    await expect(submit(to.owner, { case: "applySetupSettingsGroup", value: { group: { case: "appearance", value: {
      ownerDeviceId: to.owner.deviceId, clientStoreId: sourceRenderer.storeId, uiSize: 23 } } } }, mismatched)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(destination.application.store.findOperation(mismatched)).toBeUndefined();

    await routeFixtureDiscovery(controlling, destination.baseUrl);
    const page = await controlling.newPage();
    await page.goto(destination.baseUrl + "/#/tasks");
    await pairBrowserWithDesktop(page, source, from.owner, "Source appearance");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    const reviewer = await pairBrowserWithDesktop(page, destination, to.owner, "Target appearance");
    await page.goto(destination.baseUrl + "/#/settings/general");
    const section = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
    await section.getByRole("combobox").selectOption({ index: 1 });
    await section.getByRole("button", { name: "Preview source settings" }).click();
    const appearance = section.locator("fieldset").filter({ has: page.getByRole("checkbox", { name: "Appearance", exact: true }) });
    await appearance.waitFor();
    expect(await appearance.innerText()).toContain("120%");
    expect(await appearance.innerText()).toContain("Existing mono");
    expect(await appearance.getByRole("checkbox").isChecked()).toBe(false);
    await appearance.getByRole("checkbox").check();
    await appearanceRow(targetRenderer.page, { uiSize: 19 });
    const requests: Uint8Array[] = [];
    page.on("request", r => {
      if (r.url() !== destination.baseUrl + "/joko.v1.OperationService/SubmitOperation") return;
      const body = r.postDataBuffer();
      if (body && fromBinary(contract.SubmitOperationRequestSchema, body).mutation?.payload.case === "applySetupSettingsGroup") requests.push(body);
    });
    await section.getByRole("button", { name: "Apply selected groups" }).click();
    const pendingRow = section.locator(".setting-row").filter({ hasText: "Appearance" });
    await pendingRow.getByRole("button", { name: "Retry original Desktop setting" }).waitFor();
    expect(requests).toHaveLength(1);
    const original = fromBinary(contract.SubmitOperationRequestSchema, requests[0]!);
    expect(original.mutation!.payload).toMatchObject({ case: "applySetupSettingsGroup", value: { group: { case: "appearance", value: {
      ownerDeviceId: to.owner.deviceId, clientStoreId: databaseId, uiFamily: "Inter", uiSize: 17 } } } });
    const pending = (await reviewer.clients.operation.getOperation({ operationId: original.operationId })).operation!;
    expect(pending.state).toBe(contract.OperationState.RUNNING);
    expect(await appearanceRow(targetRenderer.page)).toMatchObject({ ...values, uiSize: 19, codeFamily: "Existing mono", theme: "light", chatWidthPercent: 65 });
    await expect.poll(() => targetRenderer.page.evaluate(() => document.documentElement.style.getPropertyValue("--app-font-ui"))).toContain("Inter");
    expect((await appearanceRow(page)).uiFamily).not.toBe("Inter");
    await appearanceRow(targetRenderer.page, { uiFamily: "Changed after copying" });
    await targetRenderer.close();
    await targetHost.close();
    targetHost = undefined;
    const rootDirectory = destination.rootDirectory, port = Number(new URL(destination.baseUrl).port);
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory, port, webDirectory });
    const resumed = { ...reviewer, clients: destination.clients(reviewer.authKey) }, owner = { ...to.owner, clients: destination.clients(to.owner.authKey) };
    expect((await resumed.clients.operation.getOperation({ operationId: original.operationId })).operation).toMatchObject({
      state: contract.OperationState.RUNNING, requestSha256Hex: pending.requestSha256Hex });
    const replacement = await mountAppearanceRenderer(await browser.newContext(), destination.baseUrl);
    targetHost = await attach(destination, owner, to.hostKey, false, false, undefined, replacement.host);
    await waitFor(() => read(owner), value => Boolean(value.appearance), "replacement appearance database", 20_000);
    expect(replacement.storeId).not.toBe(databaseId);
    await expect(resumed.clients.operation.submitOperation(original)).rejects.toMatchObject({ code: Code.Unavailable });
    expect((await appearanceRow(replacement.page)).uiFamily).toBeUndefined();
    await targetHost.close();
    await replacement.close();
    targetRenderer = await mountAppearanceRenderer(targetContext, destination.baseUrl);
    targetHost = await attach(destination, owner, to.hostKey, false, false, undefined, targetRenderer.host);
    await waitFor(() => read(owner), value => value.appearance?.clientStoreId === databaseId, "original reopened renderer database", 20_000);
    await page.reload();
    await page.locator(".connection-card .profile-card").filter({ hasText: destination.baseUrl }).getByRole("button", { name: "Connect", exact: true }).click();
    await page.locator(".connection-card").waitFor({ state: "hidden" });
    await page.evaluate(() => { location.hash = "#/settings/general"; });
    await pendingRow.getByRole("button", { name: "Check original receipt" }).click();
    expect(requests).toHaveLength(1);
    await pendingRow.getByRole("button", { name: "Retry original Desktop setting" }).click();
    await section.getByText("Appearance · 5 copied · 1 kept locally during apply", { exact: true }).waitFor();
    expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
    expect(await appearanceRow(targetRenderer.page)).toMatchObject({ uiFamily: "Changed after copying", uiSize: 19 });
    expect((await resumed.clients.operation.getOperation({ operationId: original.operationId })).operation).toMatchObject({
      state: contract.OperationState.SUCCEEDED, requestSha256Hex: pending.requestSha256Hex,
      result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 5, retainedFields: 1 } } } });
  } finally {
    await Promise.allSettled([sourceHost?.close(), targetHost?.close(), browser.close()]);
    await Promise.allSettled([source.close({ removeRoot: true }), destination.close({ removeRoot: true })]);
  }
});

mounted("previews two managed Desktops in the production settings page and explicitly retries the saved original body", { timeout: 150_000 }, async () => {
  const destination = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR });
  let source: RealPiSystemFixture | undefined, sourceHost: Awaited<ReturnType<typeof attach>> | undefined;
  let targetHost: Awaited<ReturnType<typeof attach>> | undefined, browser: Browser | undefined;
  try {
    source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] });
    const from = managed(source), to = managed(destination);
    sourceHost = await attach(source, from.owner, from.hostKey, false, true, { platform: "win32" });
    targetHost = await attach(destination, to.owner, to.hostKey, true, true, { platform: "win32" });
    await sourceHost.auto.setAutoRelaunchOnIdle(true);
    await sourceHost.channel.setEnableBeta(false);
    const known = "menu-preference:" + "f".repeat(64);
    await sourceHost.menuStore!.patch({ order: [known, "unresolved-legacy-source"], hidden: ["other-local-only"],
      statusText: "task", privacy: true, currency: "CNY" });
    await sourceHost.window!.click.setSwallowActivationClick(true);
    await sourceHost.window!.close.set({ behavior: "tray", expectedRevision: 0 });
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
    await routeFixtureDiscovery(context, destination.baseUrl);
    const page = await context.newPage();
    await page.goto(destination.baseUrl + "/#/tasks");
    await pairBrowserWithDesktop(page, source, from.owner, "Source settings");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await pairBrowserWithDesktop(page, destination, to.owner, "Destination settings");
    await page.goto(destination.baseUrl + "/#/settings/general");
    const section = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
    await section.getByRole("combobox").selectOption({ index: 1 });
    await section.getByRole("button", { name: "Preview source settings" }).click();
    const idle = section.getByRole("checkbox", { name: "Install updates while idle" });
    await idle.waitFor();
    expect(await idle.isChecked()).toBe(false);
    await idle.check();
    expect(await section.getByRole("checkbox", { name: "Beta channel" }).isChecked()).toBe(false);
    expect(await section.getByRole("checkbox", { name: "Menu bar monitor" }).isChecked()).toBe(false);
    expect(await section.getByRole("checkbox", { name: "Window behavior" }).isChecked()).toBe(false);
    const bodies: Uint8Array[] = [];
    page.on("request", request => {
      if (request.url() !== destination!.baseUrl + "/joko.v1.OperationService/SubmitOperation") return;
      const body = request.postDataBuffer();
      if (body && fromBinary(contract.SubmitOperationRequestSchema, body).mutation?.payload.case === "applySetupSettingsGroup") bodies.push(body);
    });
    await section.getByRole("button", { name: "Apply selected groups" }).click();
    const pending = section.locator(".setting-row").filter({ hasText: "Install updates while idle" });
    const retry = pending.getByRole("button", { name: "Retry original Desktop setting" });
    await retry.waitFor();
    await targetHost.close();
    targetHost = await attach(destination, to.owner, to.hostKey, false, true, { platform: "win32" });
    await waitFor(() => read(to.owner), value => value.autoUpdate?.enabled === true, "reconnected Desktop", 20_000);
    await targetHost.auto.reset();
    await pending.getByRole("button", { name: "Check original receipt" }).click();
    expect(bodies).toHaveLength(1);
    await retry.click();
    await section.getByText("Install updates while idle · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(targetHost.auto.get().isCustomized).toBe(false);
    expect(targetHost.channel.get().isCustomized).toBe(false);
    await section.getByRole("button", { name: "Preview source settings" }).click();
    const menu = section.locator("fieldset").filter({ has: page.getByRole("checkbox", { name: "Menu bar monitor" }) });
    await menu.waitFor();
    const preview = await menu.innerText();
    expect(preview).toContain("1 identified · 1 unavailable");
    expect(preview).toContain("0 identified · 1 unavailable");
    expect(preview).not.toContain("menu-preference:"); expect(preview).not.toContain("unresolved-legacy-source");
    await menu.getByRole("checkbox").check();
    await targetHost.menuStore!.patch({ statusText: "lowest" });
    await section.getByRole("button", { name: "Apply selected groups" }).click();
    await section.getByText("Menu bar monitor · 3 copied · 1 kept locally during apply", { exact: true }).waitFor();
    const mutation = fromBinary(contract.SubmitOperationRequestSchema, bodies[2]!).mutation?.payload;
    expect(bodies).toHaveLength(3);
    expect(mutation).toMatchObject({ case: "applySetupSettingsGroup", value: { group: { case: "menubar",
      value: { ownerDeviceId: to.owner.deviceId, order: { ids: [known], unavailableCount: 0 } } } } });
    expect(targetHost.menuStore!.get()).toMatchObject({ order: [known], hidden: [], privacy: true, currency: "CNY", statusText: "lowest" });
    await section.getByRole("button", { name: "Preview source settings" }).click();
    const windows = section.locator("fieldset").filter({ has: page.getByRole("checkbox", { name: "Window behavior" }) });
    await windows.waitFor();
    expect(await windows.innerText()).toContain("Keep running in tray"); expect(await windows.innerText()).not.toContain("Linux");
    await windows.getByRole("checkbox").check();
    await targetHost.window!.close.set({ behavior: "quit", expectedRevision: 0 });
    await section.getByRole("button", { name: "Apply selected groups" }).click();
    await section.getByText("Window behavior · 1 copied · 1 kept locally during apply", { exact: true }).waitFor();
    expect(bodies).toHaveLength(4);
    expect(fromBinary(contract.SubmitOperationRequestSchema, bodies[3]!).mutation?.payload).toMatchObject({ case: "applySetupSettingsGroup", value: {
      group: { case: "windowBehavior", value: { ownerDeviceId: to.owner.deviceId, swallowActivationClick: { enabled: true },
        windowsCloseBehavior: { choice: contract.SetupDesktopWindowCloseSetting_Choice.TRAY } } } } });
    expect(targetHost.window!.click.get()).toEqual({ swallowActivationClick: true }); expect(targetHost.window!.close.get().behavior).toBe("quit");
  } finally {
    await browser?.close();
    await Promise.allSettled([sourceHost?.close(), targetHost?.close()]);
    await Promise.allSettled([source?.close({ removeRoot: true }), destination.close({ removeRoot: true })]);
  }
});
