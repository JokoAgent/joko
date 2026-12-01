import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { create, fromBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { NodeDevicePeerAgentExecutor, runNodeDevicePeerAgentRoute, type DevicePeerDesktopSetupPort } from "@joko/device-peer";
import { chromium, type Browser, type Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { pairMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";

type Payload = NonNullable<MessageInitShape<typeof contract.OperationMutationSchema>["payload"]>;
type Choice = { isCustomized: boolean; enableBeta?: boolean; autoRelaunchOnIdle?: boolean };
type Native = { initialize(): Promise<Choice>; get(): Choice; reset(): Promise<Choice> };
interface NativeMenuStore { get(): contract.MenubarSettings; patch(value: contract.MenubarSettingsPatch): Promise<contract.MenubarSettings> }
interface NativeMenu {
  initialize(): Promise<void>; suspend(reason: string): Promise<void>; dispose(): Promise<void>; state(): contract.MenubarState;
  readSetup(owner: string): Promise<contract.SetupDesktopMenubarSetting | undefined>;
  applySetup(scope: readonly string[], group: contract.SetupDesktopMenubarSetting, check: () => void): Promise<{ appliedFields: number; retainedFields: number }>;
}
async function attach(node: RealPiSystemFixture, owner: PairedClient, hostKey: string, loseReceipt: boolean | "menubar", supportedMenuFixture = false) {
  const { createDesktopUpdateAutoSettingsStore } = await vi.importActual<{
    createDesktopUpdateAutoSettingsStore(path: string): Native & { setAutoRelaunchOnIdle(enabled: boolean): Promise<Choice> }
  }>("../../desktop/src/update-auto-settings.js");
  const { createDesktopUpdateChannelSettingsStore } = await vi.importActual<{
    createDesktopUpdateChannelSettingsStore(path: string): Native & { setEnableBeta(enabled: boolean): Promise<Choice> }
  }>("../../desktop/src/update-channel-settings.js");
  const { createDesktopSetupUpdatePort } = await vi.importActual<{ createDesktopSetupUpdatePort(options: {
    connection: { serverId: string; deviceId: string }; current(): boolean; auto(): Native; channel(): Native;
    notifyAuto(settings: Choice): void; notifyChannel(settings: Choice): void; menu(): NativeMenu | undefined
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
  const port = createDesktopSetupUpdatePort({ connection: { serverId: node.application.serverId, deviceId: owner.deviceId },
    current: () => !abort.signal.aborted, auto: () => auto, channel: () => channel, menu: () => menu, notifyAuto, notifyChannel });
  const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(node.rootDirectory, "recent.json"), desktopSetup: {
    read: port.read, async apply(action, controller, check) {
      const copied = await port.apply(action, controller, check);
      if (loseReceipt && action.group.case === (loseReceipt === true ? "autoUpdate" : loseReceipt)) { loseReceipt = false; abort.abort(); }
      return copied;
    }
  } });
  const route = runNodeDevicePeerAgentRoute({ connection: { credentialId: owner.connectionId, deviceId: owner.deviceId,
    serverId: node.application.serverId, origin: node.baseUrl, expectedDeviceKind: contract.DeviceKind.DESKTOP }, signal: abort.signal,
    executor, readAuthKey: async id => id === owner.connectionId ? owner.authKey : undefined,
    readRouteAuthorization: async id => id === owner.connectionId ? hostKey : undefined, readDefaultDeviceName: () => "Setup Desktop",
    isAuthorityCurrent: candidate => !abort.signal.aborted && candidate.credentialId === owner.connectionId });
  void route.catch(() => {});
  return { auto, channel, menuStore, notifyAuto, notifyChannel, close: async () => { abort.abort(); await route; await menu?.dispose(); } };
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

const mounted = process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR ? it : it.skip;
mounted("previews two managed Desktops in the production settings page and explicitly retries the saved original body", { timeout: 150_000 }, async () => {
  const destination = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR });
  let source: RealPiSystemFixture | undefined, sourceHost: Awaited<ReturnType<typeof attach>> | undefined;
  let targetHost: Awaited<ReturnType<typeof attach>> | undefined, browser: Browser | undefined;
  try {
    source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] });
    const from = managed(source), to = managed(destination);
    sourceHost = await attach(source, from.owner, from.hostKey, false, true);
    targetHost = await attach(destination, to.owner, to.hostKey, true, true);
    await sourceHost.auto.setAutoRelaunchOnIdle(true);
    await sourceHost.channel.setEnableBeta(false);
    const known = "menu-preference:" + "f".repeat(64);
    await sourceHost.menuStore!.patch({ order: [known, "unresolved-legacy-source"], hidden: ["other-local-only"],
      statusText: "task", privacy: true, currency: "CNY" });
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
    targetHost = await attach(destination, to.owner, to.hostKey, false, true);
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
  } finally {
    await browser?.close();
    await Promise.allSettled([sourceHost?.close(), targetHost?.close()]);
    await Promise.allSettled([source?.close({ removeRoot: true }), destination.close({ removeRoot: true })]);
  }
});
