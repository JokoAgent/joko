// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { machineCacheFromSnapshot } from "./machine-federation.js";
import { ListConnectionEntriesResponseSchema } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { useAppController, type AppController } from "./controller.js";
import { createOrchestratorGateway, discoverOrchestratorNodesAt, GatewayError, probeOrchestratorOrigin,
  type GatewayCallbacks, type OrchestratorGateway } from "./gateway.js";
import { DEFAULT_UI_PREFERENCES, LocalState } from "./local-state.js";
import { emptyTaskTeams } from "./task-teams.test-support.js";
import { EndpointTrustError } from "@joko/connection-transport/trust";
import { connectionEntryOwnerKey, readConnectionEntryDirectory, resolvePreparedConnection, verifyConnectionEntry,
  type SavedConnectionEntries } from "@joko/connection-transport/entries";
import { emptySnapshot, type ConnectionProfile } from "./model.js";

vi.mock("./gateway.js", async original => ({ ...await original<typeof import("./gateway.js")>(),
  createOrchestratorGateway: vi.fn(), probeOrchestratorOrigin: vi.fn(), discoverOrchestratorNodesAt: vi.fn(async () => []) }));
vi.mock("@joko/connection-transport/entries", async original => {
  const entries = await original<typeof import("@joko/connection-transport/entries")>();
  return { ...entries, readConnectionEntryDirectory: vi.fn(entries.readConnectionEntryDirectory),
    resolvePreparedConnection: vi.fn(entries.resolvePreparedConnection), verifyConnectionEntry: vi.fn(entries.verifyConnectionEntry) };
});
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

it("retains a cold offline inbox only for a saved unreachable owner and clears it after an identity mismatch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const profile: ConnectionProfile = { id: "owner", serverId: "server", deviceId: "device", name: "Node", origin: "http://127.0.0.1:4319" };
  const task = { id: "one", name: "Saved task", targetId: "target", backendId: "backend", archived: false, pinned: false, generation: 1n,
    state: "idle" as const, inboxSnoozeAllowed: true, updatedAt: 100, fastMode: false, permissionMode: "ask" as const, planMode: false };
  let caches = [machineCacheFromSnapshot(profile, { ...emptySnapshot(), revision: 1n, generation: 1n, sessions: [task] })];
  const readAuthKey = vi.fn(async () => "credential"), remove = vi.fn(async () => { caches = []; });
  vi.spyOn(LocalState, "open").mockResolvedValue({ taskTeams: emptyTaskTeams, listProfiles: async () => [profile], listMachineCaches: async () => caches,
    readPreferences: async () => DEFAULT_UI_PREFERENCES, readAuthKey, deleteMachineCache: remove,
    loadEndpointTransport: LocalState.prototype.loadEndpointTransport } as unknown as LocalState);
  const probe = vi.mocked(probeOrchestratorOrigin);
  probe.mockRejectedValue(new ConnectError("Unreachable", Code.Unavailable));
  let app!: AppController;
  function Probe() { app = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  await act(async () => { await expect(app.connect(profile)).rejects.toThrow("Unreachable"); });
  expect(app.state).toMatchObject({ activeProfile: profile, connectionState: "offline", snapshot: { revision: 0n } });
  probe.mockResolvedValueOnce({ serverId: "replacement", displayName: "Other", version: "1", apiVersion: "1", pairingEnabled: false });
  await act(async () => { await expect(app.connect(profile)).rejects.toThrow("different Joko node"); });
  expect(remove).toHaveBeenCalledWith(profile.id, profile);
  expect(app.state).toMatchObject({ connectionState: "disconnected", machineCaches: [] });
  await act(async () => { await expect(app.connect(profile)).rejects.toThrow("Unreachable"); });
  expect(app.state.activeProfile).toBeUndefined();
  expect(readAuthKey).not.toHaveBeenCalled();
});

function observeStartupGateways(): string[] {
  const activeProfiles: string[] = [];
  vi.mocked(createOrchestratorGateway).mockImplementation((profile, _key, callbacks) => {
    if (callbacks.onExtensionUiEffect) activeProfiles.push(profile!.id);
    return { connect: async () => { callbacks.onSnapshot?.(emptySnapshot()); callbacks.onState?.("connected"); }, disconnect: () => undefined,
      taskSharingApi: () => undefined, inputHandoffApi: () => undefined, providerSharingApi: () => undefined,
      partnerNetworkApi: () => undefined, partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined,
      listPartners: async () => ({ partners: [] })
    } as unknown as OrchestratorGateway;
  });
  return activeProfiles;
}

it.each(["restore", "cancel before ready", "cancel during preflight"] as const)(
  "keeps the local chooser idle only after an interrupted managed startup (%s)", async mode => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const connection = { profileId: "local", deviceId: "desktop", serverId: "local-node", name: "Local", origin: "http://127.0.0.1:4393" };
    const getStatus = vi.fn().mockResolvedValueOnce({ state: "starting" }).mockResolvedValue({ state: "ready", connection });
    vi.stubGlobal("jokoDesktop", { managedOrchestrator: { getStatus }, appInfo: { get: async () => ({ persistentCredentialStorage: true }) },
      window: { setZoomFactor: async () => undefined }, discovery: { scan: async () => [] }, capabilities: [] });
    let unlock!: () => void;
    const locked = new Promise<void>(resolve => { unlock = resolve; });
    const withConnectionEntryLock = vi.fn(async (_id: string, run: () => Promise<boolean>) => { await locked; return run(); });
    vi.spyOn(LocalState, "open").mockResolvedValue({ taskTeams: emptyTaskTeams, listProfiles: async () => [], listMachineCaches: async () => [],
      readPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, automaticConnectionTarget: { kind: "managedLocal" } }),
      withConnectionEntryLock, readAuthKey: async () => "credential", loadEndpointTransport: LocalState.prototype.loadEndpointTransport,
      saveProfile: async () => undefined, saveMachineCache: async () => undefined } as unknown as LocalState);
    vi.mocked(probeOrchestratorOrigin).mockResolvedValue({
      serverId: connection.serverId, displayName: connection.name, version: "1", apiVersion: "1", pairingEnabled: false });
    const activeProfiles = observeStartupGateways();
    let app!: AppController;
    const readyStates: string[] = [];
    function Probe() {
      app = useAppController();
      if (app.state.managedOrchestratorStatus?.state === "ready") readyStates.push(app.state.connectionState);
      return null;
    }
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root!.render(<Probe />));
    expect(app.state.managedOrchestratorStatus?.state).toBe("starting");
    if (mode === "cancel before ready") app.cancelAutomaticConnectionAttempt();
    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(app.state.managedOrchestratorStatus?.state).toBe("ready");
    expect(activeProfiles).toEqual([]);
    if (mode === "cancel before ready") {
      expect(withConnectionEntryLock).not.toHaveBeenCalled();
    } else {
      expect(withConnectionEntryLock).toHaveBeenCalledOnce();
      expect(new Set(readyStates)).toEqual(new Set(["connecting"]));
      expect(app.state.activeProfile).toMatchObject({ id: connection.profileId, managedLocal: true });
      if (mode === "cancel during preflight") await act(async () => app.disconnect());
    }
    await act(async () => unlock());
    if (mode === "restore") {
      expect(app.state.connectionState).toBe("connected");
      expect(activeProfiles).toEqual([connection.profileId]);
    } else {
      expect(app.state.connectionState).toBe("disconnected");
      expect(app.state.activeProfile).toBeUndefined();
      expect(app.state.profiles).toContainEqual(expect.objectContaining({ id: connection.profileId, managedLocal: true }));
      expect(activeProfiles).toEqual([]);
    }
  });

it("keeps the prepared backup when a preferred entrance probe finishes after return was disabled", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  localStorage.clear(); window.history.replaceState(null, "", "#/settings");
  const endpointPublicKey = `ed25519:${"6".repeat(64)}`;
  const preferred = { id: "preferred", name: "Preferred", origin: "https://preferred-entry.example", provider: "direct",
    kind: "https" as const, published: true, prepared: true };
  const backup = { ...preferred, id: "backup", name: "Backup", origin: "https://backup-entry.example" };
  const profile: ConnectionProfile = { id: "node-profile", serverId: "node", deviceId: "device", endpointPublicKey,
    origin: backup.origin, entryId: backup.id, name: "Node" };
  const owner = { profileId: profile.id, serverId: profile.serverId, deviceId: profile.deviceId, endpointPublicKey };
  let saved: SavedConnectionEntries = { version: 1, owner: connectionEntryOwnerKey(owner), revision: "initial", entries: [preferred, backup],
    preferredId: preferred.id, backupIds: [backup.id], returnToPreferred: true };
  const directory = vi.mocked(readConnectionEntryDirectory).mockResolvedValue(create(ListConnectionEntriesResponseSchema, {
    serverId: owner.serverId, endpointPublicKey, revision: "current", entries: [preferred, backup].map(entry => ({
      entryId: entry.id, origin: entry.origin, displayName: entry.name, provider: entry.provider, transportKind: entry.kind
    }))
  }));
  const resolve = vi.mocked(resolvePreparedConnection).mockImplementation(async (_owner, entries, readAuthKey, _supported, _signal, id) => {
    const entry = entries.entries.find(candidate => candidate.id === (id ?? backup.id));
    const authKey = await readAuthKey();
    if (!entry || !authKey) throw new Error("The selected entrance or credential was unavailable.");
    return { entry, authKey, saved: entries, failures: [] };
  });
  let finishProbe!: () => void;
  const verify = vi.mocked(verifyConnectionEntry).mockResolvedValue(undefined)
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => new Promise<void>(resolve => { finishProbe = resolve; }));
  vi.spyOn(LocalState, "open").mockResolvedValue({ taskTeams: emptyTaskTeams, listProfiles: async () => [profile], listMachineCaches: async () => [],
    readPreferences: async () => DEFAULT_UI_PREFERENCES, readAuthKey: async () => "credential", saveProfile: async () => undefined,
    saveMachineCache: async () => undefined, readConnectionEntries: async () => saved,
    writeConnectionEntries: async (_profile: ConnectionProfile, next: SavedConnectionEntries) => { saved = next; },
    withConnectionEntryLock: async <T,>(_id: string, action: () => Promise<T>) => action()
  } as unknown as LocalState);
  vi.mocked(probeOrchestratorOrigin).mockResolvedValue({ serverId: owner.serverId, displayName: "Node", version: "1", apiVersion: "1", pairingEnabled: false });
  vi.mocked(createOrchestratorGateway).mockImplementation((_profile, _key, callbacks) => ({
    connect: async () => { callbacks.onSnapshot?.(emptySnapshot()); callbacks.onState?.("connected"); }, disconnect: () => undefined,
    taskSharingApi: () => undefined, inputHandoffApi: () => undefined, providerSharingApi: () => undefined,
    partnerNetworkApi: () => undefined, partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined,
    listPartners: async () => ({ partners: [] })
  } as unknown as OrchestratorGateway));
  try {
    let app!: AppController; function Probe() { app = useAppController(); return null; }
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root!.render(<Probe />));
    expect(app.state.ready).toBe(true);
    await act(async () => app.connect(profile));
    expect(app.state.activeProfile?.entryId).toBe(backup.id);
    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    expect(verify).toHaveBeenCalledTimes(3);
    await act(async () => app.setConnectionEntryPolicy!(profile.id, [backup.id], false));
    expect(saved.returnToPreferred).toBe(false);
    await act(async () => finishProbe());
    expect(app.state).toMatchObject({ connectionState: "connected", activeProfile: { entryId: backup.id } });
    expect(resolve).toHaveBeenCalledOnce();

    await act(async () => app.connect(profile, { entryId: preferred.id }));
    expect(app.state.activeProfile?.entryId).toBe(preferred.id);
    expect(saved.returnToPreferred).toBe(false);
  } finally { directory.mockRestore(); resolve.mockRestore(); verify.mockRestore(); }
});

it.each([
  "matching owner", "mismatched owner", "main window", "delayed saved node", "delayed managed node", "replaced managed node"
] as const)("chooses the Desktop startup node from the correct authority (%s)", async input => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  localStorage.clear();
  const mainWindow = input === "main window";
  const managed = input === "delayed managed node" || input === "replaced managed node";
  const replaced = input === "replaced managed node";
  const slowIdentity = managed || input === "delayed saved node";
  if (slowIdentity) {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Identity probe timed out", "TimeoutError")), ms);
      return controller.signal;
    });
  }
  window.history.replaceState(null, "", mainWindow ? "/#/settings" : "/?sessionWindow=1&bootSession=source-task#/tasks/source-task");
  type WindowOwner = { profileId: string; sessionId: string; draftSlot: number };
  let completeOwner!: (owner: WindowOwner) => void;
  const getOwner = vi.fn(() => new Promise<WindowOwner>(resolve => { completeOwner = resolve; }));
  const source: ConnectionProfile = { id: "source", serverId: "source-node", deviceId: "source-device", name: "Source",
    origin: slowIdentity ? "http://127.0.0.1:4391" : "https://task-source.example" };
  vi.stubGlobal("jokoDesktop", { sessionWindows: { getOwner }, appInfo: { get: async () => ({ persistentCredentialStorage: true }) },
    ...(managed ? { managedOrchestrator: { getStatus: async () => ({ state: "ready", connection: { ...source, profileId: source.id } }) } } : {}),
    window: { setZoomFactor: async () => undefined }, discovery: { scan: async () => [] }, capabilities: [] });
  const automatic: ConnectionProfile = { id: "automatic", serverId: "automatic-node", deviceId: "automatic-device", name: "Automatic", origin: "https://automatic-node.example" };
  const profiles = [source, automatic];
  const preferences = { ...DEFAULT_UI_PREFERENCES, automaticConnectionTarget: { kind: "profile" as const, profileId: automatic.id } };
  const readAuthKey = vi.fn(async (_profile: ConnectionProfile) => "credential");
  vi.spyOn(LocalState, "open").mockResolvedValue({ taskTeams: emptyTaskTeams, listProfiles: async () => profiles, listMachineCaches: async () => [],
    readPreferences: async () => preferences, readAuthKey, saveProfile: async () => undefined,
    loadEndpointTransport: LocalState.prototype.loadEndpointTransport, saveMachineCache: async () => undefined
  } as unknown as LocalState);
  vi.mocked(probeOrchestratorOrigin).mockImplementation(async (origin, signal = AbortSignal.timeout(2_000)) => {
    const profile = profiles.find(candidate => candidate.origin === origin)!;
    if (slowIdentity && origin === source.origin) {
      await new Promise(resolve => setTimeout(resolve, 2_500));
      signal.throwIfAborted();
    }
    const serverId = replaced && origin === source.origin ? "replacement" : profile.serverId;
    return { serverId, displayName: profile.name, version: "1", apiVersion: "1", pairingEnabled: false };
  });
  const activeProfiles = observeStartupGateways();
  let app!: AppController; function Probe() { app = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  if (!mainWindow) {
    expect(getOwner).toHaveBeenCalledOnce();
    expect(app.state.ready).toBe(false);
    expect(activeProfiles).toEqual([]);
    await act(async () => completeOwner({ profileId: source.id, sessionId: input === "mismatched owner" ? "another-task" : "source-task", draftSlot: 0 }));
    if (slowIdentity) {
      expect(activeProfiles).toEqual([]);
      expect(readAuthKey).not.toHaveBeenCalledWith(source);
      await act(async () => vi.advanceTimersByTimeAsync(2_500));
    }
  } else expect(getOwner).not.toHaveBeenCalled();
  const expected = mainWindow ? automatic.id : input === "mismatched owner" || replaced ? undefined : source.id;
  await vi.waitFor(() => {
    expect(app.state.ready).toBe(true);
    expect(app.state.connectionState).toBe(expected === undefined ? "disconnected" : "connected");
  });
  expect(activeProfiles).toEqual(expected === undefined ? [] : [expected]);
  expect(app.state.activeProfile?.id).toBe(expected);
  if (replaced) expect(readAuthKey).not.toHaveBeenCalledWith(source);
  if (input === "replaced managed node") expect(app.state.managedOrchestratorStatus).toMatchObject({ state: "recoveryRequired", reason: "identityConflict" });
  expect(app.state.preferences.automaticConnectionTarget).toEqual(preferences.automaticConnectionTarget);
});

it.each(["original node", "replacement node"] as const)("retries the saved node identity before reading the credential (%s)", async input => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  localStorage.clear();
  window.history.replaceState(null, "", "/#/settings");
  const profile: ConnectionProfile = { id: "saved", serverId: "saved-node", deviceId: "device", name: "Saved", origin: "http://127.0.0.1:4391" };
  const readAuthKey = vi.fn(async () => "credential");
  // The explicit connection supplies the profile. Keep the initial directory empty so no background owner probes it.
  vi.spyOn(LocalState, "open").mockResolvedValue({ taskTeams: emptyTaskTeams, listProfiles: async () => [], listMachineCaches: async () => [],
    readPreferences: async () => DEFAULT_UI_PREFERENCES, readAuthKey, saveProfile: async () => undefined,
    loadEndpointTransport: LocalState.prototype.loadEndpointTransport, saveMachineCache: async () => undefined
  } as unknown as LocalState);
  const replacement = input === "replacement node";
  const identity = { serverId: replacement ? "replacement" : profile.serverId, displayName: profile.name,
    version: "1", apiVersion: "1", pairingEnabled: false };
  let releaseIdentity!: () => void;
  const retryResponse = new Promise<typeof identity>(resolve => { releaseIdentity = () => resolve(identity); });
  const probe = vi.mocked(probeOrchestratorOrigin).mockReset()
    .mockImplementationOnce(async (_origin, signal) => new Promise<never>((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(new ConnectError("signal timed out", Code.Canceled)), { once: true });
    }))
    .mockReturnValueOnce(retryResponse)
    .mockResolvedValue(identity);
  const gateway = vi.mocked(createOrchestratorGateway).mockReset().mockImplementation((_profile, _key, callbacks) => ({
    connect: async () => { callbacks.onSnapshot?.(emptySnapshot()); callbacks.onState?.("connected"); }, disconnect: () => undefined,
    taskSharingApi: () => undefined, inputHandoffApi: () => undefined, providerSharingApi: () => undefined,
    partnerNetworkApi: () => undefined, partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined,
    listPartners: async () => ({ partners: [] })
  } as unknown as OrchestratorGateway));
  let app!: AppController; function Probe() { app = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  expect(app.state.ready).toBe(true);

  const firstDeadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(ms => {
    expect(ms).toBe(6_000);
    return firstDeadline.signal;
  });
  let connecting!: Promise<void>;
  await act(async () => { connecting = app.connect(profile); void connecting.catch(() => undefined); });
  expect(probe).toHaveBeenCalledExactlyOnceWith(profile.origin, expect.any(AbortSignal));
  expect(readAuthKey).not.toHaveBeenCalled();

  await act(async () => firstDeadline.abort(new DOMException("Identity probe timed out", "TimeoutError")));
  expect(probe).toHaveBeenCalledTimes(2);
  expect(probe).toHaveBeenNthCalledWith(2, profile.origin, expect.any(AbortSignal));
  expect(probe.mock.calls[0]?.[1]?.aborted).toBe(true);
  expect(probe.mock.calls[1]?.[1]?.aborted).toBe(false);
  expect(readAuthKey).not.toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();

  await act(async () => {
    releaseIdentity();
    if (replacement) await expect(connecting).rejects.toThrow("different Joko node");
    else await connecting;
  });
  if (replacement) {
    expect(readAuthKey).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
    expect(app.state.connectionState).toBe("disconnected");
  } else {
    expect(readAuthKey).toHaveBeenCalledWith(profile);
    expect(gateway).toHaveBeenCalledWith(expect.objectContaining({ id: profile.id, serverId: profile.serverId }),
      "credential", expect.objectContaining({ onExtensionUiEffect: expect.any(Function) }));
    expect(app.state).toMatchObject({ connectionState: "connected", activeProfile: { id: profile.id } });
  }
});

async function connectFirstProfile() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  localStorage.clear(); window.history.replaceState(null, "", "#/settings");
  const profiles: ConnectionProfile[] = ["first", "second"].map(id => ({ id, serverId: `node-${id}`, deviceId: `device-${id}`,
    name: id, origin: `https://${id}.example` }));
  vi.mocked(discoverOrchestratorNodesAt).mockResolvedValue([]);
  vi.mocked(probeOrchestratorOrigin).mockImplementation(async origin => ({ serverId: profiles.find(profile => profile.origin === origin)!.serverId,
    displayName: "Node", version: "1", apiVersion: "1", pairingEnabled: false }));
  const localUse = vi.fn<LocalState["recordExtensionSuggestionUse"]>(async () => undefined);
  const hostUse = vi.fn(async (_id: string, _extensionId: string, _revision: bigint) => undefined);
  const deleteAuthKey = vi.fn(async () => undefined);
  vi.spyOn(LocalState, "open").mockResolvedValue({ taskTeams: emptyTaskTeams, listProfiles: async () => profiles, listMachineCaches: async () => [], deleteAuthKey, recordExtensionSuggestionUse: localUse,
    readPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, machineSelection: ["unselected-profile"] }),
    readAuthKey: async () => "credential", saveProfile: async () => undefined, saveMachineCache: async () => undefined,
    loadEndpointTransport: LocalState.prototype.loadEndpointTransport
  } as unknown as LocalState);
  const active = new Map<string, GatewayCallbacks>();
  vi.mocked(createOrchestratorGateway).mockImplementation((profile, _key, callbacks) => {
    if (callbacks.onExtensionUiEffect) active.set(profile!.id, callbacks);
    return { recordExtensionSuggestionUse: (id: string, revision: bigint) => hostUse(profile!.id, id, revision),
      connect: async () => { callbacks.onSnapshot?.(emptySnapshot()); callbacks.onState?.("connected"); },
      disconnect: () => undefined, taskSharingApi: () => undefined, inputHandoffApi: () => undefined,
      providerSharingApi: () => undefined, partnerNetworkApi: () => undefined, partnerIdentityApi: () => undefined,
      providerGroupSettingsApi: () => undefined, listPartners: async () => ({ partners: [] }) } as unknown as OrchestratorGateway;
  });
  let app!: AppController; function Probe() { app = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  await vi.waitFor(() => expect(app.state.ready).toBe(true));
  await act(async () => app.connect(profiles[0]!));
  return { get app() { return app; }, profiles, active, deleteAuthKey, localUse, hostUse };
}

it.each([true, false])("records a successful suggestion only for its original connection, desktop=%s", async desktop => {
  if (desktop) vi.stubGlobal("jokoDesktop", { window: { setZoomFactor: async () => undefined },
    discovery: { scan: async () => [] }, capabilities: [] });
  const view = await connectFirstProfile();
  const original = view.app;
  await original.recordExtensionSuggestionUse("installed", 7n);
  if (desktop) {
    expect(view.hostUse).toHaveBeenCalledExactlyOnceWith("first", "installed", 7n);
    expect(view.localUse).not.toHaveBeenCalled();
    await act(async () => view.app.connect(view.profiles[1]!));
    await original.recordExtensionSuggestionUse("retired", 8n);
    expect(view.hostUse).toHaveBeenCalledOnce();
    await view.app.recordExtensionSuggestionUse("installed", 9n, 123);
    expect(view.hostUse).toHaveBeenLastCalledWith("second", "installed", 9n);
    expect(view.localUse).not.toHaveBeenCalled();
  } else {
    expect(view.localUse).toHaveBeenCalledExactlyOnceWith("node-first\u0000first", "installed", undefined);
    await act(async () => view.app.connect(view.profiles[1]!));
    await view.app.recordExtensionSuggestionUse("installed", 9n, 123);
    expect(view.localUse).toHaveBeenCalledTimes(2);
    expect(view.localUse).toHaveBeenLastCalledWith("node-second\u0000second", "installed", 123);
    expect(view.hostUse).not.toHaveBeenCalled();
  }
});

it("keeps connection failures through fresh projections, restores on acceptance, and ignores a retired owner's callbacks", async () => {
  const view = await connectFirstProfile();
  const { active, profiles, deleteAuthKey } = view;
  const first = active.get(profiles[0]!.id)!;
  await act(async () => {
    first.onError?.(new GatewayError("Event upstream offline", { offline: true }));
    first.onState?.("offline", "Retrying event connection");
    first.onSnapshot?.({ ...emptySnapshot(), revision: 2n });
  });
  expect(view.app.state).toMatchObject({ connectionState: "offline", error: "Event upstream offline",
    statusMessage: "Retrying event connection", snapshot: { revision: 2n } });
  await act(async () => first.onState?.("connected"));
  expect(view.app.state.connectionState).toBe("connected"); expect(view.app.state.error).toBeUndefined(); expect(view.app.state.statusMessage).toBeUndefined();

  await act(async () => view.app.connect(profiles[1]!));
  const second = active.get(profiles[1]!.id)!;
  await act(async () => {
    second.onError?.(new GatewayError("Current owner offline", { offline: true }));
    second.onState?.("offline");
    second.onSnapshot?.({ ...emptySnapshot(), revision: 3n });
    first.onState?.("connected"); first.onSnapshot?.({ ...emptySnapshot(), revision: 99n });
  });
  expect(view.app.state).toMatchObject({ activeProfile: { id: profiles[1]!.id }, connectionState: "offline",
    error: "Current owner offline", snapshot: { revision: 3n } });
  await act(async () => second.onState?.("connected"));
  expect(view.app.state.connectionState).toBe("connected"); expect(view.app.state.error).toBeUndefined();
  await act(async () => second.onAuthenticationInvalidated?.(new GatewayError("Verify the node public key.", { cause: new EndpointTrustError() })));
  expect(view.app.state.connectionState).toBe("disconnected");
  expect(view.app.state.activeProfile).toBeUndefined();
  expect(view.app.state.profiles).toHaveLength(2);
  expect(deleteAuthKey).not.toHaveBeenCalled();
});
