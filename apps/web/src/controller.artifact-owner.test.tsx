// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import { useAppController, type AppController } from "./controller.js";
import { createOrchestratorGateway, discoverOrchestratorNodesAt, probeOrchestratorOrigin, type OrchestratorGateway } from "./gateway.js";
import { DEFAULT_UI_PREFERENCES, LocalState, type UiPreferences, type UiPreferencesMutation } from "./local-state.js";
import { emptyTaskTeams } from "./task-teams.test-support.js";
import { emptySnapshot, type AppSnapshot, type BrowserSettingsView, type SessionView, type TimelineItemView, type ConnectionProfile } from "./model.js";
import { registerWorkspaceHtmlPreviewSurface } from "./workspace-html-auto-reload.js";
import { persistentWebSecretEncryptionAvailable } from "./web-crypto.js";
import { publishConversationPreferencesChange } from "./conversation-preference-sync.js";

vi.mock("./gateway.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./gateway.js")>(),
  createOrchestratorGateway: vi.fn(),
  probeOrchestratorOrigin: vi.fn(),
  discoverOrchestratorNodesAt: vi.fn(async () => [])
}));
vi.mock("./web-crypto.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./web-crypto.js")>(),
  persistentWebSecretEncryptionAvailable: vi.fn(async () => false)
}));

let root: Root | undefined;
beforeAll(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => {
  if (root !== undefined) await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("retires anonymous discovery when an explicit connection begins and rejects its late completion", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.mocked(persistentWebSecretEncryptionAvailable).mockResolvedValue(false);
  vi.spyOn(LocalState, "open").mockResolvedValue({
    taskTeams: emptyTaskTeams, listProfiles: async () => [], listMachineCaches: async () => [],
    readPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, machineSelection: ["unselected-profile"] }),
    readAuthKey: async () => "test-key", saveProfile: async () => undefined, saveMachineCache: async () => undefined,
    loadEndpointTransport: LocalState.prototype.loadEndpointTransport
  } as unknown as LocalState);
  const signals: AbortSignal[] = [];
  let releaseDiscovery!: (value: Awaited<ReturnType<typeof discoverOrchestratorNodesAt>>) => void;
  const discovery = new Promise<Awaited<ReturnType<typeof discoverOrchestratorNodesAt>>>(resolve => { releaseDiscovery = resolve; });
  vi.mocked(discoverOrchestratorNodesAt).mockImplementation(async (_origin, signal) => {
    if (signal !== undefined) signals.push(signal);
    return discovery;
  });
  const owner = profile("discovery-owner");
  let releaseProbe!: (value: Awaited<ReturnType<typeof probeOrchestratorOrigin>>) => void;
  vi.mocked(probeOrchestratorOrigin).mockImplementation(() => new Promise(resolve => { releaseProbe = resolve; }));
  vi.mocked(createOrchestratorGateway).mockImplementation((_profile, _key, callbacks) => ({
    connect: async () => { callbacks.onState?.("connected"); callbacks.onSnapshot?.(emptySnapshot()); },
    disconnect: vi.fn(), taskSharingApi: () => undefined,
    inputHandoffApi: () => undefined, providerSharingApi: () => undefined, partnerNetworkApi: () => undefined, partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined
  } as unknown as OrchestratorGateway));
  let current!: AppController;
  function Probe(): null { current = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  expect(signals.length).toBeGreaterThan(0);
  let connecting!: Promise<void>;
  await act(async () => { connecting = current.connect(owner); await Promise.resolve(); });
  try {
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(current.state.discoveryState).toBe("idle");
  } finally {
    await act(async () => {
      releaseDiscovery([]);
      releaseProbe({ serverId: owner.serverId, displayName: owner.name, version: "1", apiVersion: "1", pairingEnabled: false });
      await connecting;
    });
  }
  expect(current.state.connectionState).toBe("connected");
  expect(current.state.discoveryState).toBe("idle");
});

it("keeps resource and auxiliary operations bound to the controller snapshot's gateway", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const fetch = vi.fn(async () => { throw new Error("Unexpected network request"); });
  vi.stubGlobal("fetch", fetch);
  vi.mocked(persistentWebSecretEncryptionAvailable).mockResolvedValue(false);
  const readDraft = vi.fn(async () => undefined);
  const saveDraft = vi.fn(async () => undefined);
  const readDraftSnapshot = vi.fn(async () => ({ revision: 0 }));
  const saveDraftIfRevision = vi.fn(async () => 1);
  const stageTaskInput = vi.fn<LocalState["stageTaskInput"]>(async () => true);
  const markTaskInputIssued = vi.fn<LocalState["markTaskInputIssued"]>(async () => undefined);
  const finishTaskInput = vi.fn<LocalState["finishTaskInput"]>(async () => undefined);
  const mutationDigest = "1".repeat(64);
  const newDraftMethods = [
    "readNewSessionDraft",
    "saveNewSessionDraft",
    "clearNewSessionDraft",
    "readPendingExtensionUse",
    "savePendingExtensionUse",
    "clearPendingExtensionUse"
  ] as const;
  const newDraftCalls = Object.fromEntries(newDraftMethods.map((method) => [method, vi.fn(async () => undefined)])) as Record<typeof newDraftMethods[number], ReturnType<typeof vi.fn>>;
  const workspaceMethods = ["listWorkspaceChangeSets", "previewWorkspaceRewind", "executeWorkspaceRewind"] as const;
  const workspaceCalls = new Map<string, Record<typeof workspaceMethods[number], ReturnType<typeof vi.fn>>>();
  let storedPreferences = { ...DEFAULT_UI_PREFERENCES, machineSelection: ["unselected-profile"] } as UiPreferences;
  vi.spyOn(LocalState, "open").mockResolvedValue({
    readDraft, saveDraft, readDraftSnapshot, saveDraftIfRevision, ...newDraftCalls,
    stageTaskInput, markTaskInputIssued, finishTaskInput,
    taskTeams: emptyTaskTeams, listProfiles: async () => [], listMachineCaches: async () => [],
    readPreferences: async () => storedPreferences,
    readAuthKey: async () => "test-key", saveProfile: async () => undefined,
    loadEndpointTransport: LocalState.prototype.loadEndpointTransport,
    saveMachineCache: async () => undefined,
    savePreferences: async (value: UiPreferences) => { storedPreferences = value; },
    mutatePreferences: async (mutation: UiPreferencesMutation) => (storedPreferences = mutation(storedPreferences))
  } as unknown as LocalState);
  const first = profile("first");
  const second = profile("second");
  vi.mocked(probeOrchestratorOrigin).mockImplementation(async (origin) => ({ serverId: origin === first.origin ? first.serverId : second.serverId, displayName: "Test", version: "1", apiVersion: "1", pairingEnabled: false }));
  let finishFirst!: () => void;
  const pendingFirst = new Promise<void>((resolve) => { finishFirst = resolve; });
  const inputCalls = new Map<string, Record<"send" | "createSession" | "createTarget" | "prepareTargetWorkspace" | "refresh" | "readSessionArtifact" | "listCommands" | "startSkillLearning", ReturnType<typeof vi.fn>>>();
  const browserCalls = new Map<string, ReturnType<typeof vi.fn>>();
  const htmlCalls = new Map<string, ReturnType<typeof vi.fn>>();
  const reloadCalls = new Map<string, ReturnType<typeof vi.fn>>();
  const gateways = new Map<string, { readonly read: ReturnType<typeof vi.fn>; readonly get: ReturnType<typeof vi.fn>; readonly release: ReturnType<typeof vi.fn>; readonly save: ReturnType<typeof vi.fn>; readonly predict: ReturnType<typeof vi.fn>; readonly download: ReturnType<typeof vi.fn>; readonly navigate: ReturnType<typeof vi.fn>; readonly live: Set<string> }>();
  const voiceCalls = new Map<string, Record<string, ReturnType<typeof vi.fn>>>();
  const queueMethods = ["cancelQueueItem", "setQueueItemEditLock", "setQueueInteractionLock", "editQueueItem", "reorderQueueItem", "steerQueueItemNow", "pauseQueue", "resumeQueue"] as const;
  const queueCalls = new Map<string, Record<typeof queueMethods[number], ReturnType<typeof vi.fn>>>();
  const loginMethods = ["beginProviderLogin", "getProviderLoginFlow", "submitProviderLoginInput", "cancelProviderLogin"] as const;
  const loginCalls = new Map<string, Record<typeof loginMethods[number], ReturnType<typeof vi.fn>>>();
  const sshMethods = ["listSshKeys", "generateSshKey", "addSshKeyToAgent", "readSshPublicKey", "getSshKeyInstallCommand"] as const;
  const sshCalls = new Map<string, Record<typeof sshMethods[number], ReturnType<typeof vi.fn>>>();
  const remoteMethods = ["getRemoteHostCapabilities", "listRemoteHosts", "listRemoteHostDirectories", "refreshRemoteHostCatalog", "createRemoteHost", "updateRemoteHost", "deleteRemoteHost", "connectRemoteHost", "disconnectRemoteHost", "testRemoteHostConnection", "clearRemoteHostTrust", "saveCredential", "saveProvider", "updateTarget"] as const;
  const remoteCalls = new Map<string, Record<typeof remoteMethods[number], ReturnType<typeof vi.fn>>>();
    const voiceMethods = ["getVoiceInputCapabilities", "getVoiceInputDictionary", "setVoiceInputDictionarySyncEnabled", "addVoiceInputDictionaryTerms", "editVoiceInputDictionaryEntry", "deleteVoiceInputDictionaryEntry", "applyVoiceInputDictionaryLearning", "adviseVoiceInputDictionaryEdit", "startVoiceInput", "appendVoiceAudio", "stopVoiceInput", "cancelVoiceInput", "getVoiceInputSession"] as const;
  const publishSnapshot = new Map<string, (snapshot?: AppSnapshot) => void>();
  const activeConnections: string[] = [];
  vi.mocked(createOrchestratorGateway).mockImplementation((owner, _key, callbacks) => {
    let disposed = false;
    const live = new Set<string>();
    const read = vi.fn(async (_workspaceId: string, path: string) => {
      if (disposed) throw new Error("Workspace owner disconnected");
      return { path, blobId: `${owner!.id}/shared` };
    });
    const get = vi.fn(async (blobId: string) => {
      if (disposed) throw new Error("Artifact owner disconnected");
      if (owner!.id === first.id) await pendingFirst;
      if (!disposed) live.add(blobId);
      return `blob:${owner!.id}/${blobId}`;
    });
    const release = vi.fn((blobId: string) => { live.delete(blobId); });
    const download = vi.fn(async () => {
      if (disposed) throw new Error("Download owner disconnected");
      if (owner!.id === first.id) await pendingFirst;
      if (disposed) throw new Error("Download owner disconnected");
      return "saved" as const;
    });
    const save = vi.fn(async () => {
      if (disposed) throw new Error("Auxiliary owner disconnected");
    });
    const predict = vi.fn(async () => {
      if (disposed) throw new Error("Prediction owner disconnected");
      return `Prediction from ${owner!.id}`;
    });
    const navigate = vi.fn(async () => { if (disposed) throw new Error("Navigation owner disconnected"); });
    const workspaceOperations = Object.fromEntries(workspaceMethods.map((method) => [method, vi.fn(async () => { if (disposed) throw new Error("Workspace owner disconnected"); })])) as Record<typeof workspaceMethods[number], ReturnType<typeof vi.fn>>;
    const inputOperations = {
      send: vi.fn<OrchestratorGateway["send"]>(async (_sessionId, _draft, admission) => {
        if (disposed) throw new Error("Input owner disconnected");
        await admission.original?.beforeDispatch(mutationDigest);
      }),
      readSessionArtifact: vi.fn(async () => { if (disposed) throw new Error("Input owner disconnected"); return { id: "artifact", blobId: "blob" }; }),
      createSession: vi.fn(async () => { if (disposed) throw new Error("Input owner disconnected"); return { sessionId: "created", generation: 1n }; }),
      createTarget: vi.fn(async () => { if (disposed) throw new Error("Input owner disconnected"); return "target"; }),
      prepareTargetWorkspace: vi.fn(async () => { if (disposed) throw new Error("Input owner disconnected"); }),
      refresh: vi.fn(async () => { if (disposed) throw new Error("Input owner disconnected"); }),
      listCommands: vi.fn(async () => { if (disposed) throw new Error("Input owner disconnected"); return []; }),
      startSkillLearning: vi.fn(async () => {
        if (disposed) throw new Error("Input owner disconnected");
        return {
          id: "skill_learning_0123456789abcdef0123456789abcdef", revision: 1n, state: "distilling" as const,
          sourceKind: "text" as const, backendId: "backend", targetId: "target", distillationSessionId: "distilled",
          summary: "Learning", createdAt: 1, updatedAt: 1, expiresAt: 2
        };
      })
    };
    const voiceOperations = Object.fromEntries(voiceMethods.map(method => [method, vi.fn(async () => { if (disposed) throw new Error("Voice owner disconnected"); })]));
    const queueOperations = Object.fromEntries(queueMethods.map((method) => [method, vi.fn(async () => { if (disposed) throw new Error("Queue owner disconnected"); })])) as Record<typeof queueMethods[number], ReturnType<typeof vi.fn>>;
    const loginOperations = Object.fromEntries(loginMethods.map((method) => [method, vi.fn(async () => ({
      id: "shared-flow", providerId: "provider", method: "deviceCode", state: "pending", updatedAt: 1
    }))])) as Record<typeof loginMethods[number], ReturnType<typeof vi.fn>>;
    const sshOperations = Object.fromEntries(sshMethods.map((method) => [method, vi.fn(async () => undefined)])) as Record<typeof sshMethods[number], ReturnType<typeof vi.fn>>;
    const remoteOperations = Object.fromEntries(remoteMethods.map(method => [method, vi.fn(async () => { if (disposed) throw new Error("Remote workspace owner disconnected"); })])) as Record<typeof remoteMethods[number], ReturnType<typeof vi.fn>>;
    let browserSnapshot: AppSnapshot = {
      ...emptySnapshot(),
      revision: 1n,
      sessions: [{ id: "shared-session", targetId: "target", generation: 1n, state: "idle", archived: false } as SessionView],
      browsers: [{ id: "browser", name: "Browser", state: "ready" as const, generation: 1n, pages: [] }],
      settings: { ...emptySnapshot().settings, browsers: [browserSettings("sidebar")] }
    };
    const openBrowserPage = vi.fn(async () => { if (disposed) throw new Error("Browser owner disconnected"); await pendingFirst; return "opened-page"; });
    const readWorkspaceHtmlSnapshot = vi.fn(async (_sessionId: string, _workspaceId: string, path: string, signal: AbortSignal) => {
      if (owner!.id === first.id) await pendingFirst;
      if (path === "retire.html") {
        await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return { file: { workspaceId: "workspace", relativePath: path, expectedRevision: `html-revision:${path}` }, html: "<p>Private preview</p>" };
    });
    const performBrowserTakeoverAction = vi.fn(async () => "capture");
    return {
      connect: async (options?: { readonly snapshotOnly?: boolean }) => {
        if (options?.snapshotOnly !== true) {
          activeConnections.push(owner!.id);
          workspaceCalls.set(owner!.id, workspaceOperations); inputCalls.set(owner!.id, inputOperations);
          voiceCalls.set(owner!.id, voiceOperations); queueCalls.set(owner!.id, queueOperations);
          loginCalls.set(owner!.id, loginOperations); sshCalls.set(owner!.id, sshOperations); remoteCalls.set(owner!.id, remoteOperations);
          browserCalls.set(owner!.id, openBrowserPage); htmlCalls.set(owner!.id, readWorkspaceHtmlSnapshot); reloadCalls.set(owner!.id, performBrowserTakeoverAction);
          publishSnapshot.set(owner!.id, (snapshot) => { browserSnapshot = snapshot ?? browserSnapshot; callbacks.onSnapshot?.(browserSnapshot); });
          gateways.set(owner!.id, { read, get, release, save, predict, download, navigate, live });
        }
        callbacks.onState?.("connected"); callbacks.onSnapshot?.(browserSnapshot);
      },
      disconnect: () => { disposed = true; live.clear(); },
      taskSharingApi: () => undefined,
      inputHandoffApi: () => undefined, providerSharingApi: () => undefined, partnerNetworkApi: () => undefined, partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined,
      ...inputOperations, ...workspaceOperations, ...voiceOperations, ...queueOperations, ...remoteOperations, ...loginOperations, ...sshOperations,
      watchRemoteHosts: async function* () { if (disposed) throw new Error("Remote workspace owner disconnected"); yield []; },
      readWorkspaceFile: read, readWorkspaceHtmlSnapshot, performBrowserTakeoverAction, getArtifactUrl: get, releaseArtifactUrl: release,
      navigateSessionBranch: navigate, copyArtifactFile: download, openArtifactFile: download, openArtifactFileWithApplication: download, downloadArtifact: download, exportSession: download, exportPortableSession: download,
      updateAuxiliaryTextSettings: save, predictNextPrompt: predict, openBrowserPage,
      getMessagingSettings: async () => {
        if (owner!.id === first.id) await pendingFirst;
        return { connections: [], routes: [], channels: [] };
      },
      getCollaborationDirectory: async () => {
        if (owner!.id === first.id) await pendingFirst;
        return { available: true, revision: 1n, actor: { id: owner!.id, displayName: owner!.id }, scopes: [], recoveredFromCorruption: false };
      }
    } as unknown as OrchestratorGateway;
  });
  let current!: AppController;
  function Probe() { current = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  expect(current.state.ready).toBe(true);
  await act(async () => current.connect(first));
  const firstController = current;
  await act(async () => publishSnapshot.get(first.id)!());
  expect(current).not.toBe(firstController);
  expect(current.readWorkspaceFile).toBe(firstController.readWorkspaceFile);
  expect(current.getArtifactUrl).toBe(firstController.getArtifactUrl);
  expect(current.releaseArtifactUrl).toBe(firstController.releaseArtifactUrl);
  expect(current.updateAuxiliaryTextSettings).toBe(firstController.updateAuxiliaryTextSettings);
  expect(current.predictNextPrompt).toBe(firstController.predictNextPrompt);
  expect(current.getCollaborationDirectory).toBe(firstController.getCollaborationDirectory);
  expect(current.getMessagingSettings).toBe(firstController.getMessagingSettings);
  for (const method of ["listSkillMarketCatalog", "getSkillMarketEntry", "openSkillMarketPreview",
    "listSkillMarketPreviewFiles", "readSkillMarketPreviewFile", "closeSkillMarketPreview", "listSkillMarketSources",
    "getSkillPublicationPreview", "listSkillPublicationJobs", "getSkillPublicationJob", "listSkills", "openSkill",
    "listSkillFiles", "readSkillFile", "getSkillDiff", "listSkillRecoveries", "closeSkill"] as const) {
    expect(current[method]).toBe(firstController[method]);
  }
  expect(current.downloadArtifact).toBe(firstController.downloadArtifact);
  expect(current.exportSession).toBe(firstController.exportSession);
  expect(current.exportPortableSession).toBe(firstController.exportPortableSession);
  expect(current.copyArtifactFile).toBe(firstController.copyArtifactFile);
  storedPreferences = {
    ...storedPreferences,
    personalizationPrompts: { [first.serverId!]: "Use concise answers.", [second.serverId!]: "Explain tradeoffs." }
  };
  await act(async () => { publishConversationPreferencesChange(); });
  await vi.waitFor(() => expect(current.getPersonalizationPrompt()).toBe("Use concise answers."));
  const personalizedTaskDraft = { targetId: "target", name: "Task", nativeStart: { kind: "fresh" as const }, providerId: "", modelId: "", fastMode: false, permissionMode: "ask" as const, planMode: false };
  await firstController.createSession(personalizedTaskDraft);
  expect(inputCalls.get(first.id)!.createSession).toHaveBeenLastCalledWith({
    ...personalizedTaskDraft, appendSystemPrompt: "Use concise answers."
  });
  const attachedTaskDraft = { ...personalizedTaskDraft, nativeStart: { kind: "attach" as const, reference: "existing-native-task" }, appendSystemPrompt: "Retired instructions." };
  await firstController.createSession(attachedTaskDraft);
  expect(inputCalls.get(first.id)!.createSession.mock.lastCall?.[0]).not.toHaveProperty("appendSystemPrompt");
  expect(current.openArtifactFile).toBe(firstController.openArtifactFile);
  expect(current.openArtifactFileWithApplication).toBe(firstController.openArtifactFileWithApplication);
  expect(current.openHttpLink).toBe(firstController.openHttpLink);
  expect(current.navigateSessionBranch).toBe(firstController.navigateSessionBranch);
  expect(current.readDraft).toBe(firstController.readDraft);
  expect(current.saveDraft).toBe(firstController.saveDraft);
  for (const method of ["readDraftSnapshot", "saveDraftIfRevision", "restoreFirstInputDraft", ...newDraftMethods, ...workspaceMethods] as const) expect(current[method]).toBe(firstController[method]);
  for (const method of ["send", "createSession", "createTarget", "prepareTargetWorkspace", "refresh", "readSessionArtifact", "listCommands", "startSkillLearning"] as const) {
    expect(current[method]).toBe(firstController[method]);
  }
  for (const method of voiceMethods) expect(current[method]).toBe(firstController[method]);
  for (const method of queueMethods) expect(current[method]).toBe(firstController[method]);
  for (const method of loginMethods) expect(current[method]).toBe(firstController[method]);
  for (const method of sshMethods) expect(current[method]).toBe(firstController[method]);
  for (const method of [...remoteMethods, "watchRemoteHosts"] as const) expect(current[method]).toBe(firstController[method]);
  const downloadContext = { ownerDocument: document, signal: new AbortController().signal };
  const frame = document.body.appendChild(document.createElement("iframe"));
  const sourceOpen = vi.spyOn(frame.contentWindow!, "open").mockReturnValue(null);
  const otherOpen = vi.spyOn(window, "open").mockReturnValue(null);
  await firstController.openHttpLink("https://example.test/owned", { forceExternal: true, action: { ownerDocument: frame.contentDocument!, signal: new AbortController().signal } });
  expect(sourceOpen).toHaveBeenCalledExactlyOnceWith("https://example.test/owned", "_blank", "noopener,noreferrer");
  expect(otherOpen).not.toHaveBeenCalled();
  const oldBrowser = expect(firstController.openHttpLink("https://example.test/page", { forceSidebar: true, sessionId: "shared-session", action: downloadContext })).rejects.toThrow("source is no longer current");
  const oldHtml = expect(firstController.openWorkspaceHtml("shared-session", "workspace", "index.html", { action: downloadContext })).rejects.toThrow("source is no longer current");
  const oldDownload = expect(firstController.downloadArtifact("shared", "same.txt", downloadContext)).rejects.toThrow("Download owner disconnected");
  const oldAcquisition = firstController.getArtifactUrl("shared").then((url) => { firstController.releaseArtifactUrl("shared"); return url; });
  const oldDirectory = expect(firstController.getCollaborationDirectory(new AbortController().signal))
    .rejects.toThrow("The collaboration connection is no longer current.");
  const oldMessaging = expect(firstController.getMessagingSettings(new AbortController().signal))
    .rejects.toThrow("The messaging connection is no longer current.");
  await act(async () => current.connect(second));
  const secondController = current;
  expect(secondController.getCollaborationDirectory).not.toBe(firstController.getCollaborationDirectory);
  expect(secondController.getMessagingSettings).not.toBe(firstController.getMessagingSettings);
  await expect(firstController.getMessagingSettings()).rejects.toThrow("The messaging connection is no longer current.");
  await expect(secondController.getMessagingSettings()).resolves.toMatchObject({ connections: [] });
  expect(secondController.listSkillMarketCatalog).not.toBe(firstController.listSkillMarketCatalog);
  await expect(firstController.listSkillMarketCatalog({})).rejects.toThrow("The Skill market connection is no longer current.");
  expect(secondController.listSkills).not.toBe(firstController.listSkills);
  await expect(firstController.listSkills()).rejects.toThrow("The Skill connection is no longer current.");
  await expect(secondController.getCollaborationDirectory(new AbortController().signal))
    .resolves.toMatchObject({ actor: { id: second.id } });
  expect(secondController.getPersonalizationPrompt()).toBe("Explain tradeoffs.");
  const queueArguments: { [Method in typeof queueMethods[number]]: Parameters<AppController[Method]> } = {
    cancelQueueItem: ["shared-item"],
    setQueueItemEditLock: ["shared-item", "captured-token", false],
    setQueueInteractionLock: ["shared-session", "captured-token", false],
    editQueueItem: ["shared-item", {
      text: "Captured edit",
      mentionRanges: [],
      pastedTextRanges: [],
      textSplices: []
    }, "followUp", "captured-token"],
    reorderQueueItem: ["shared-item", "last", undefined, "captured-token"],
    steerQueueItemNow: ["shared-item", "captured-token"],
    pauseQueue: ["shared-session"],
    resumeQueue: ["shared-session"]
  };
  for (const method of queueMethods) {
    const call = firstController[method] as (...args: unknown[]) => Promise<void>;
    await expect(call(...queueArguments[method])).rejects.toThrow("Queue owner disconnected");
    expect(secondController[method]).not.toBe(firstController[method]);
    expect(queueCalls.get(first.id)![method]).toHaveBeenCalledExactlyOnceWith(...queueArguments[method]);
    expect(queueCalls.get(second.id)![method]).not.toHaveBeenCalled();
  }
  await secondController.setQueueItemEditLock("shared-item", "current-token", true);
  await secondController.setQueueItemEditLock("shared-item", "current-token", false);
  expect(queueCalls.get(second.id)!.setQueueItemEditLock.mock.calls).toEqual([
    ["shared-item", "current-token", true], ["shared-item", "current-token", false]
  ]);
  const sshSignal = new AbortController().signal;
  await expect(firstController.listSshKeys(sshSignal)).rejects.toThrow("connection is no longer current");
  await expect(firstController.generateSshKey({ name: "", comment: "", passphrase: "fixture-only-secret" }, sshSignal)).rejects.toThrow("connection is no longer current");
  await expect(firstController.addSshKeyToAgent("key", "SHA256:observed", "fixture-only-secret", sshSignal)).rejects.toThrow("connection is no longer current");
  await expect(firstController.readSshPublicKey("key", "SHA256:observed", sshSignal)).rejects.toThrow("connection is no longer current");
  await expect(firstController.getSshKeyInstallCommand({ keyId: "key", expectedFingerprint: "SHA256:observed", destination: { kind: "savedHost", targetId: "project", hostId: "host", expectedRevision: 1n }, shell: "posix" }, sshSignal)).rejects.toThrow("connection is no longer current");
  for (const method of sshMethods) {
    expect(secondController[method]).not.toBe(firstController[method]);
    expect(sshCalls.get(first.id)![method]).not.toHaveBeenCalled();
    expect(sshCalls.get(second.id)![method]).not.toHaveBeenCalled();
  }
  await secondController.listSshKeys(sshSignal);
  expect(sshCalls.get(second.id)!.listSshKeys).toHaveBeenCalledExactlyOnceWith(sshSignal);
  const loginFlow = { id: "shared-flow", providerId: "provider", method: "deviceCode" as const, state: "pending" as const, updatedAt: 1 };
  await expect(firstController.beginProviderLogin("backend", "provider", "deviceCode")).rejects.toThrow("authorization source is no longer current");
  await expect(firstController.getProviderLoginFlow(loginFlow.id)).rejects.toThrow("authorization source is no longer current");
  await expect(firstController.submitProviderLoginInput(loginFlow, "test verification input")).rejects.toThrow("authorization source is no longer current");
  await expect(firstController.cancelProviderLogin(loginFlow.id)).rejects.toThrow("authorization source is no longer current");
  for (const method of loginMethods) {
    expect(secondController[method]).not.toBe(firstController[method]);
    expect(loginCalls.get(first.id)![method]).not.toHaveBeenCalled();
    expect(loginCalls.get(second.id)![method]).not.toHaveBeenCalled();
  }
  await secondController.beginProviderLogin("backend", "provider", "deviceCode");
  await secondController.getProviderLoginFlow(loginFlow.id);
  await secondController.submitProviderLoginInput(loginFlow, "test verification input");
  await secondController.cancelProviderLogin(loginFlow.id);
  expect(loginCalls.get(second.id)!.beginProviderLogin).toHaveBeenCalledExactlyOnceWith("backend", "provider", "deviceCode");
  expect(loginCalls.get(second.id)!.getProviderLoginFlow).toHaveBeenCalledExactlyOnceWith(loginFlow.id);
  expect(loginCalls.get(second.id)!.submitProviderLoginInput).toHaveBeenCalledExactlyOnceWith(loginFlow, "test verification input");
  expect(loginCalls.get(second.id)!.cancelProviderLogin).toHaveBeenCalledExactlyOnceWith(loginFlow.id);
  await expect(firstController.openHttpLink("https://example.test/stale", { forceExternal: true })).rejects.toThrow("source is no longer current");
  expect(otherOpen).not.toHaveBeenCalled();
  expect(browserCalls.get(first.id)).toHaveBeenCalledExactlyOnceWith("browser", "shared-session", "https://example.test/page", "sidebar");
  expect(browserCalls.get(second.id)).not.toHaveBeenCalled();
  const credential = { id: "ssh-key", name: "Key", kind: "sshPrivateKey" as const, providerId: "", secret: "fixture-secret" };
  await expect(firstController.saveProvider({} as Parameters<AppController["saveProvider"]>[0])).rejects.toThrow("Provider configuration connection is no longer current");
  expect(remoteCalls.get(first.id)!.saveProvider).not.toHaveBeenCalled();
  expect(remoteCalls.get(second.id)!.saveProvider).not.toHaveBeenCalled();
  await expect(firstController.saveCredential(credential, new AbortController().signal)).rejects.toThrow("Remote workspace owner disconnected");
  await expect(firstController.updateTarget("same-target", { workspaceLocation: { kind: "serviceNode" } }, 7n)).rejects.toThrow("Remote workspace owner disconnected");
  const oldCatalog = firstController.watchRemoteHosts("same-target")[Symbol.asyncIterator]();
  await expect(oldCatalog.next()).rejects.toThrow("Remote workspace owner disconnected");
  expect(remoteCalls.get(second.id)!.saveCredential).not.toHaveBeenCalled();
  expect(remoteCalls.get(second.id)!.updateTarget).not.toHaveBeenCalled();
  expect(current.navigateSessionBranch).not.toBe(firstController.navigateSessionBranch);
  expect(current.readDraft).not.toBe(firstController.readDraft);
  expect(current.saveDraft).not.toBe(firstController.saveDraft);
  await expect(firstController.navigateSessionBranch("shared-session", { kind: "session_start" }, { expectedGeneration: 1n })).rejects.toThrow("Navigation owner disconnected");
  expect(gateways.get(second.id)!.navigate).not.toHaveBeenCalled();
  await expect(firstController.copyArtifactFile("shared", "same.txt", 1, downloadContext)).rejects.toThrow("Download owner disconnected");
  await expect(firstController.openArtifactFile("shared", "same.txt", 1, downloadContext)).rejects.toThrow("Download owner disconnected");
  const capturedDraft = { text: "Captured", attachments: [], mentions: [], deliveryMode: "prompt" as const };
  await firstController.readDraft("shared-session");
  await firstController.saveDraft("shared-session", capturedDraft);
  expect(readDraft).toHaveBeenLastCalledWith(first.serverId, first.id, "shared-session", "application");
  expect(saveDraft).toHaveBeenLastCalledWith(first.serverId, first.id, "shared-session", capturedDraft, "application");
  await secondController.saveDraft("shared-session", capturedDraft);
  expect(saveDraft).toHaveBeenLastCalledWith(second.serverId, second.id, "shared-session", capturedDraft, "application");
  await firstController.readDraftSnapshot("shared-session");
  await firstController.saveDraftIfRevision("shared-session", capturedDraft, 0);
  expect(readDraftSnapshot).toHaveBeenLastCalledWith(first.serverId, first.id, "shared-session", "application");
  expect(saveDraftIfRevision).toHaveBeenLastCalledWith(first.serverId, first.id, "shared-session", capturedDraft, 0, "application");
  await act(async () => firstController.restoreFirstInputDraft("shared-session", capturedDraft));
  expect(readDraftSnapshot).toHaveBeenLastCalledWith(first.serverId, first.id, "shared-session", "application");
  expect(saveDraftIfRevision).toHaveBeenLastCalledWith(first.serverId, first.id, "shared-session", expect.objectContaining({
    text: "Captured",
    deliveryMode: "prompt"
  }), 0, "application");
  const newTaskDraft = { selection: { kind: "dialogue" as const, backendId: "backend" }, nativeStart: { kind: "fresh" as const }, providerId: "provider", modelId: "model", fastMode: false, permissionMode: "ask" as const, planMode: false, text: "New task", editorDocument: { type: "doc", content: [] }, mentions: [], attachments: [] };
  const supersededNewTaskDraft = { ...newTaskDraft, text: "Superseded new task" };
  let releaseFirstNewTaskSave!: () => void;
  newDraftCalls.saveNewSessionDraft.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirstNewTaskSave = resolve; }));
  const firstNewTaskSave = firstController.saveNewSessionDraft(supersededNewTaskDraft);
  const latestNewTaskSave = firstController.saveNewSessionDraft(newTaskDraft);
  const readAfterNewTaskSaves = firstController.readNewSessionDraft();
  await vi.waitFor(() => expect(newDraftCalls.saveNewSessionDraft).toHaveBeenCalledExactlyOnceWith(`${first.serverId}\u0000${first.id}`, supersededNewTaskDraft));
  expect(newDraftCalls.readNewSessionDraft).not.toHaveBeenCalled();
  releaseFirstNewTaskSave();
  await Promise.all([firstNewTaskSave, latestNewTaskSave, readAfterNewTaskSaves]);
  await firstController.clearNewSessionDraft();
  const pendingExtensionUse = {
    extensionId: "extension_0123456789abcdef0123456789abcdef",
    extensionRevision: "7",
    commandName: "open-nav",
    runtimeSessionId: "session-runtime",
    displayName: "Workspace navigator",
    owner: {
      kind: "resource" as const,
      resourceId: "resource-extension-a",
      discoveredRevision: "sha256:resource-generation-a",
      resourceRevision: "4"
    }
  };
  await firstController.readPendingExtensionUse();
  await firstController.savePendingExtensionUse(pendingExtensionUse);
  await firstController.clearPendingExtensionUse();
  expect(newDraftCalls.readNewSessionDraft).toHaveBeenLastCalledWith(`${first.serverId}\u0000${first.id}`);
  expect(newDraftCalls.clearNewSessionDraft).toHaveBeenLastCalledWith(`${first.serverId}\u0000${first.id}`);
  expect(newDraftCalls.saveNewSessionDraft).toHaveBeenLastCalledWith(`${first.serverId}\u0000${first.id}`, newTaskDraft);
  expect(newDraftCalls.readPendingExtensionUse).toHaveBeenLastCalledWith(`${first.serverId}\u0000${first.id}`);
  expect(newDraftCalls.clearPendingExtensionUse).toHaveBeenLastCalledWith(`${first.serverId}\u0000${first.id}`);
  expect(newDraftCalls.savePendingExtensionUse).toHaveBeenLastCalledWith(`${first.serverId}\u0000${first.id}`, pendingExtensionUse);
  for (const method of workspaceMethods) {
    const call = firstController[method] as (...args: any[]) => Promise<unknown>;
    await expect(call("workspace", "preview", "change", false)).rejects.toThrow("Workspace owner disconnected");
    expect(workspaceCalls.get(second.id)![method]).not.toHaveBeenCalled();
  }
  for (const method of ["send", "createSession", "createTarget", "prepareTargetWorkspace", "refresh", "readSessionArtifact", "listCommands", "startSkillLearning"] as const) {
    expect(secondController[method]).not.toBe(firstController[method]);
  }
  for (const method of voiceMethods) expect(secondController[method]).not.toBe(firstController[method]);
  await expect(firstController.getVoiceInputCapabilities()).rejects.toThrow("Voice owner disconnected");
  await expect(firstController.getVoiceInputDictionary()).rejects.toThrow("Voice owner disconnected");
  await expect(firstController.startVoiceInput("request", "audio/webm")).rejects.toThrow("Voice owner disconnected");
  await expect(firstController.appendVoiceAudio("shared", 1n, new Uint8Array([1]), 10, false)).rejects.toThrow("Voice owner disconnected");
  await expect(firstController.stopVoiceInput("shared", 1n)).rejects.toThrow("Voice owner disconnected");
  await expect(firstController.cancelVoiceInput("shared")).rejects.toThrow("Voice owner disconnected");
  await expect(firstController.getVoiceInputSession("shared")).rejects.toThrow("Voice owner disconnected");
  for (const call of Object.values(voiceCalls.get(second.id)!)) expect(call).not.toHaveBeenCalled();
  const inputDraft = { text: "Task input", attachments: [], mentions: [], deliveryMode: "prompt" as const };
  const taskDraft = { targetId: "target", name: "Task", nativeStart: { kind: "fresh" as const }, providerId: "", modelId: "", fastMode: false, permissionMode: "ask" as const, planMode: false };
  const targetDraft = { backendId: "backend", name: "Project", workspaceKind: "userProject" as const, serverPath: "project", createIfMissing: false };
  const originalSends = inputCalls.get(first.id)!.send;
  const priorSendCount = originalSends.mock.calls.length;
  await expect(firstController.send("shared-session", inputDraft, { expectedGeneration: 1n }))
    .rejects.toThrow("The original task connection is no longer current.");
  expect(originalSends).toHaveBeenCalledTimes(priorSendCount);
  await expect(firstController.createSession(taskDraft)).rejects.toThrow("Input owner disconnected");
  await expect(firstController.createTarget(targetDraft)).rejects.toThrow("Input owner disconnected");
  await expect(firstController.prepareTargetWorkspace("target", 1n)).rejects.toThrow("Input owner disconnected");
  await expect(firstController.refresh()).rejects.toThrow("Input owner disconnected");
  await expect(firstController.readSessionArtifact("shared-session", "artifact", new AbortController().signal)).rejects.toThrow("Input owner disconnected");
  await expect(firstController.listCommands("shared-session", new AbortController().signal)).rejects.toThrow("Input owner disconnected");
  await expect(firstController.startSkillLearning({
    requestId: "learn", targetId: "target", instruction: "Learn this"
  }, new AbortController().signal)).rejects.toThrow("Input owner disconnected");
  for (const call of Object.values(inputCalls.get(second.id)!)) expect(call).not.toHaveBeenCalled();
  expect(stageTaskInput).not.toHaveBeenCalled();
  await secondController.send("shared-session", inputDraft, { expectedGeneration: 1n });
  expect(stageTaskInput).toHaveBeenCalledOnce();
  const [submittedProfile, surface, staged, keptDraft] = stageTaskInput.mock.calls[0]!;
  expect(submittedProfile).toMatchObject(second);
  expect(staged).toMatchObject({ sessionId: "shared-session", generation: 1n, operationId: expect.any(String) });
  expect(keptDraft).toEqual(inputDraft);
  expect(inputCalls.get(second.id)!.send).toHaveBeenCalledExactlyOnceWith("shared-session", inputDraft, {
    expectedGeneration: 1n, original: { operationId: staged.operationId, beforeDispatch: expect.any(Function) }
  });
  expect(markTaskInputIssued).toHaveBeenCalledExactlyOnceWith(submittedProfile, surface, staged, mutationDigest);
  expect(finishTaskInput).toHaveBeenCalledExactlyOnceWith(submittedProfile, surface, { ...staged, mutationDigest }, false);
  expect(secondController.readWorkspaceFile).not.toBe(firstController.readWorkspaceFile);
  expect(secondController.getArtifactUrl).not.toBe(firstController.getArtifactUrl);
  expect(secondController.releaseArtifactUrl).not.toBe(firstController.releaseArtifactUrl);
  expect(secondController.updateAuxiliaryTextSettings).not.toBe(firstController.updateAuxiliaryTextSettings);
  expect(secondController.predictNextPrompt).not.toBe(firstController.predictNextPrompt);
  expect(secondController.downloadArtifact).not.toBe(firstController.downloadArtifact);
  expect(secondController.exportSession).not.toBe(firstController.exportSession);
  expect(secondController.exportPortableSession).not.toBe(firstController.exportPortableSession);
  await expect(secondController.downloadArtifact("shared", "same.txt", downloadContext)).resolves.toBe("saved");
  await expect(firstController.downloadArtifact("shared", "late.txt", downloadContext)).rejects.toThrow("Download owner disconnected");
  await expect(firstController.exportSession("shared-session", downloadContext)).rejects.toThrow("Download owner disconnected");
  await expect(firstController.exportPortableSession({ id: "shared-session", name: "Shared task" }, { excludeMedia: false }, downloadContext)).rejects.toThrow("Download owner disconnected");
  expect(gateways.get(second.id)!.download).toHaveBeenCalledExactlyOnceWith("shared", "same.txt", downloadContext);
  await secondController.updateAuxiliaryTextSettings([], 2n);
  const predictionSignal = new AbortController().signal;
  await expect(secondController.predictNextPrompt("shared-session", 100, 2n, predictionSignal))
    .resolves.toBe("Prediction from second");
  await expect(firstController.updateAuxiliaryTextSettings([], 1n)).rejects.toThrow("Auxiliary owner disconnected");
  await expect(firstController.predictNextPrompt("shared-session", 100, 1n, predictionSignal))
    .rejects.toThrow("Prediction owner disconnected");
  expect(gateways.get(second.id)!.save).toHaveBeenCalledExactlyOnceWith([], 2n);
  expect(gateways.get(second.id)!.predict).toHaveBeenCalledExactlyOnceWith("shared-session", 100, 2n, predictionSignal);
  const cancelledCaller = new AbortController();
  cancelledCaller.abort();
  await expect(secondController.predictNextPrompt("shared-session", 100, 2n, cancelledCaller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(gateways.get(second.id)!.predict).toHaveBeenCalledTimes(1);
  await expect(secondController.readWorkspaceFile("workspace", "shared.png")).resolves.toMatchObject({ blobId: "second/shared" });
  await expect(firstController.readWorkspaceFile("workspace", "late.png")).rejects.toThrow("Workspace owner disconnected");
  expect(gateways.get(second.id)!.read).toHaveBeenCalledTimes(1);
  await expect(secondController.getArtifactUrl("shared")).resolves.toBe("blob:second/shared");
  expect(gateways.get(second.id)!.live.has("shared")).toBe(true);
  await expect(firstController.getArtifactUrl("late")).rejects.toThrow("Artifact owner disconnected");
  expect(gateways.get(second.id)!.get).toHaveBeenCalledTimes(1);
  await act(async () => finishFirst());
  await oldBrowser;
  await oldDirectory;
  await oldMessaging;
  await oldHtml;
  expect(htmlCalls.get(first.id)).toHaveBeenCalledOnce();
  expect(htmlCalls.get(second.id)).not.toHaveBeenCalled();
  expect(current.state.browserInspectorFocusRequest).toBeUndefined();
  await oldDownload;
  expect(gateways.get(second.id)!.download).toHaveBeenCalledTimes(1);
  await expect(oldAcquisition).resolves.toBe("blob:first/shared");
  expect(gateways.get(first.id)!.release).toHaveBeenCalledWith("shared");
  expect(gateways.get(second.id)!.release).not.toHaveBeenCalled();
  expect(gateways.get(second.id)!.live.has("shared")).toBe(true);
  secondController.releaseArtifactUrl("shared");
  expect(gateways.get(second.id)!.live.size).toBe(0);
  const retiredLoginCalls = loginCalls.get(second.id)!;
  await act(async () => current.setLinkOpenPreference("local", "external"));
  await expect(current.openWorkspaceHtml("shared-session", "workspace", "index.html")).rejects.toThrow("dedicated managed Browser");
  expect(htmlCalls.get(second.id)).not.toHaveBeenCalled();
  const htmlSession = { id: "shared-session", targetId: "target", generation: 1n, state: "idle", archived: false } as SessionView;
  const externalState: AppSnapshot = {
    ...current.state.snapshot,
    sessions: [htmlSession],
    browsers: [{ id: "browser", name: "Browser", state: "stopped", generation: 1n, pages: [] }],
    settings: { ...current.state.snapshot.settings, browsers: [browserSettings("external")] }
  };
  await act(async () => publishSnapshot.get(second.id)!(externalState));

  const blockedExternalSettings: readonly BrowserSettingsView[] = [
    { ...browserSettings("external"), targetSettings: [] },
    { ...browserSettings("external"), targetSettings: [{ targetId: htmlSession.targetId, enabled: false }] },
    { ...browserSettings("external"), support: "temporarilyUnavailable" }
  ];
  for (const settings of blockedExternalSettings) {
    await act(async () => publishSnapshot.get(second.id)!({
      ...externalState,
      settings: { ...externalState.settings, browsers: [settings] }
    }));
    const blockedPreferences = current.state.preferences;
    const blockedRoute = current.state.route;
    const blockedHash = window.location.hash;
    await expect(current.openWorkspaceHtml("shared-session", "workspace", "blocked.html"))
      .rejects.toThrow("dedicated managed Browser");
    expect(htmlCalls.get(second.id)).not.toHaveBeenCalled();
    expect(browserCalls.get(second.id)).not.toHaveBeenCalled();
    expect(current.state.preferences).toEqual(blockedPreferences);
    expect(current.state.route).toEqual(blockedRoute);
    expect(current.state.browserInspectorFocusRequest).toBeUndefined();
    expect(window.location.hash).toBe(blockedHash);
  }
  await act(async () => publishSnapshot.get(second.id)!(externalState));

  const lifecycleFrame = document.body.appendChild(document.createElement("iframe"));
  const retiring = expect(current.openWorkspaceHtml("shared-session", "workspace", "retire.html", {
    action: { ownerDocument: lifecycleFrame.contentDocument!, signal: new AbortController().signal }
  })).rejects.toThrow();
  await vi.waitFor(() => expect(htmlCalls.get(second.id)).toHaveBeenCalledWith(
    "shared-session", "workspace", "retire.html", expect.any(AbortSignal)
  ));
  lifecycleFrame.contentWindow!.dispatchEvent(new Event("pagehide"));
  await retiring;
  expect(browserCalls.get(second.id)).not.toHaveBeenCalled();
  lifecycleFrame.remove();

  const externalPreferences = current.state.preferences;
  const externalRoute = current.state.route;
  const externalHash = window.location.hash;
  const sourceHash = frame.contentWindow!.location.hash;
  await act(async () => current.openWorkspaceHtml("shared-session", "workspace", "index.html", {
    action: { ownerDocument: frame.contentDocument!, signal: new AbortController().signal }
  }));
  expect(browserCalls.get(second.id)).toHaveBeenCalledExactlyOnceWith(
    "browser", "shared-session", "", "external", "",
    { workspaceId: "workspace", relativePath: "index.html", expectedRevision: "html-revision:index.html" }
  );
  expect(current.state.preferences).toEqual(externalPreferences);
  expect(current.state.route).toEqual(externalRoute);
  expect(current.state.browserInspectorFocusRequest).toBeUndefined();
  expect(window.location.hash).toBe(externalHash);
  expect(frame.contentWindow!.location.hash).toBe(sourceHash);
  expect(reloadCalls.get(second.id)).not.toHaveBeenCalled();

  const externalRun = { ...htmlSession, activeRunId: "external-html-run" } as SessionView;
  await act(async () => publishSnapshot.get(second.id)!({ ...externalState, sessions: [externalRun] }));
  await act(async () => publishSnapshot.get(second.id)!({
    ...externalState,
    sessions: [htmlSession],
    timelineBySession: new Map([[htmlSession.id, [{
      runId: "external-html-run",
      workspaceDiff: { changeSetId: "external-change", workspaceId: "workspace", files: [{ path: "index.html", status: "modified" }] }
    }] as unknown as TimelineItemView[]]])
  }));
  expect(reloadCalls.get(second.id)).not.toHaveBeenCalled();

  let htmlState: AppSnapshot = { ...externalState, sessions: [htmlSession], settings: { ...externalState.settings, browsers: [browserSettings("sidebar")] }, browsers: [{ id: "browser", name: "Browser", state: "ready", generation: 1n,
    takeover: { id: "takeover", pageId: "opened-page", connectionId: "connection", state: "active", generation: 1n },
    pages: [{ id: "opened-page", sessionId: "shared-session", title: "HTML", url: "http://preview.preview.joko.localhost/index.html", state: "ready", canGoBack: false, canGoForward: false, recoverable: false, lastKnownGeneration: 1n }] }] };
  await act(async () => publishSnapshot.get(second.id)!(htmlState));
  await act(async () => current.openWorkspaceHtml("shared-session", "workspace", "index.html", { forceSidebar: true }));
  expect(browserCalls.get(second.id)).toHaveBeenLastCalledWith("browser", "shared-session", "", "sidebar", "", { workspaceId: "workspace", relativePath: "index.html", expectedRevision: "html-revision:index.html" });
  expect(browserCalls.get(second.id)).toHaveBeenCalledTimes(2);
  expect(current.state.preferences.localLinkOpenPreference).toBe("external");
  expect(current.state.browserInspectorFocusRequest).toMatchObject({ sessionId: "shared-session", pageId: "opened-page" });
  const previewSurface = document.createElement("div"); document.body.append(previewSurface);
  const releasePreview = registerWorkspaceHtmlPreviewSurface("browser", "opened-page", previewSurface);
  const publishHtml = async (runId?: string, changed = false, path = "index.html", evidenceRunId = "html-run") => {
    const items = changed ? [{ runId: evidenceRunId, workspaceDiff: { changeSetId: `change:${evidenceRunId}`, workspaceId: "workspace", files: [{ path, status: "modified" }] } }] as unknown as TimelineItemView[] : [];
    htmlState = { ...htmlState, sessions: [{ ...htmlSession, ...(runId === undefined ? {} : { activeRunId: runId }) }], timelineBySession: new Map([[htmlSession.id, items]]) };
    await act(async () => publishSnapshot.get(second.id)!(htmlState));
  };
  await publishHtml("html-run"); await publishHtml();
  expect(reloadCalls.get(second.id)).not.toHaveBeenCalled();
  await publishHtml(undefined, true);
  expect(reloadCalls.get(second.id)).toHaveBeenCalledExactlyOnceWith("browser", "opened-page", { kind: "navigationCommand", command: "reload" });
  await publishHtml(undefined, true);
  expect(reloadCalls.get(second.id)).toHaveBeenCalledOnce();
  htmlState = { ...htmlState, browsers: htmlState.browsers.map((browser) => ({ ...browser,
    pages: browser.pages.map((page) => page.id === "opened-page" ? { ...page, url: "http://preview.preview.joko.localhost/pages/details.html?view=current" } : page) })) };
  await act(async () => publishSnapshot.get(second.id)!(htmlState));
  await publishHtml("details-run"); await publishHtml();
  await publishHtml(undefined, true, "index.html", "details-run");
  expect(reloadCalls.get(second.id)).toHaveBeenCalledOnce();
  await publishHtml("details-current"); await publishHtml();
  await publishHtml(undefined, true, "pages/details.html", "details-current");
  expect(reloadCalls.get(second.id)).toHaveBeenCalledTimes(2);
  previewSurface.hidden = true;
  await publishHtml("html-run"); await publishHtml(undefined, true);
  expect(reloadCalls.get(second.id)).toHaveBeenCalledTimes(2);
  previewSurface.hidden = false;
  await publishHtml("html-run");
  await act(async () => {
    current.navigate({ kind: "session", profileId: second.id, sessionId: "pending-route-session" });
    await current.disconnect();
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  });
  expect(current.state.connectionState).toBe("disconnected");
  expect(activeConnections).toEqual([first.id, second.id]);
  await expect(secondController.cancelProviderLogin(loginFlow.id)).rejects.toThrow("authorization source is no longer current");
  await expect(current.cancelProviderLogin(loginFlow.id)).rejects.toThrow("authorization source is no longer current");
  expect(retiredLoginCalls.cancelProviderLogin).toHaveBeenCalledOnce();
  await act(async () => current.connect(second));
  await publishHtml(undefined, true);
  expect(reloadCalls.get(second.id)).not.toHaveBeenCalled();
  releasePreview(); previewSurface.remove();
  expect(current.beginProviderLogin).not.toBe(secondController.beginProviderLogin);
  await expect(secondController.getProviderLoginFlow(loginFlow.id)).rejects.toThrow("authorization source is no longer current");
  expect(loginCalls.get(second.id)!.getProviderLoginFlow).not.toHaveBeenCalled();
  expect(retiredLoginCalls.getProviderLoginFlow).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it("retains a message deep-link target while connecting its saved machine", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.mocked(persistentWebSecretEncryptionAvailable).mockResolvedValue(false);
  window.history.replaceState(window.history.state, "", "#/tasks/current-task");

  const first = profile("route-first");
  const second = profile("route-second");
  const snapshots = new Map<string, AppSnapshot>([
    [first.id, { ...emptySnapshot(), revision: 1n, sessions: [session("current-task", 1)] }],
    [second.id, { ...emptySnapshot(), revision: 2n, sessions: [session("linked-task", 2)] }]
  ]);
  const preferences: UiPreferences = { ...DEFAULT_UI_PREFERENCES, machineSelection: ["unselected-profile"] };
  vi.spyOn(LocalState, "open").mockResolvedValue({
    taskTeams: emptyTaskTeams, listProfiles: async () => [first, second],
    listMachineCaches: async () => [],
    readPreferences: async () => preferences,
    readAuthKey: async () => "test-key",
    loadEndpointTransport: LocalState.prototype.loadEndpointTransport,
    saveProfile: async () => undefined,
    saveMachineCache: async () => undefined,
    deleteMachineCache: async () => undefined
  } as unknown as LocalState);
  vi.mocked(probeOrchestratorOrigin).mockImplementation(async (origin) => {
    const owner = [first, second].find((candidate) => candidate.origin === origin);
    if (owner === undefined) throw new Error("Unexpected machine origin");
    return { serverId: owner.serverId, displayName: owner.name, version: "1", apiVersion: "1", pairingEnabled: false };
  });
  vi.mocked(createOrchestratorGateway).mockImplementation((owner, _authKey, callbacks) => ({
    connect: async () => {
      callbacks.onState?.("connected");
      callbacks.onSnapshot?.(snapshots.get(owner!.id)!);
    },
    disconnect: vi.fn(), taskSharingApi: () => undefined,
    inputHandoffApi: () => undefined, providerSharingApi: () => undefined, partnerNetworkApi: () => undefined, partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined
  } as unknown as OrchestratorGateway));

  let current!: AppController;
  function Probe(): null { current = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  await vi.waitFor(() => expect(current.state.ready).toBe(true));
  await act(async () => current.connect(first));

  const linkedRoute = {
    kind: "session",
    profileId: second.id,
    sessionId: "linked-task",
    messageId: "linked-message",
    messageEventId: "linked-event"
  } as const;
  const navigationRevision = current.state.navigationRevision ?? 0;
  await act(async () => {
    current.navigate(linkedRoute);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  });
  await act(async () => {
    await vi.waitFor(() => {
      expect(current.state.activeProfile?.id).toBe(second.id);
      expect(current.state.connectionState).toBe("connected");
      expect(current.state.navigationRevision).toBeGreaterThanOrEqual(navigationRevision + 2);
    });
  });

  expect(current.state.route).toEqual(linkedRoute);
  expect(window.location.hash).toBe("#/tasks/linked-task?event=linked-event&message=linked-message&profile=route-second");

  const missingRoute = {
    kind: "session",
    profileId: second.id,
    sessionId: "missing-task",
    messageId: "missing-message"
  } as const;
  await act(async () => {
    current.navigate(missingRoute);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  });
  await act(async () => {
    await vi.waitFor(() => {
      expect(current.state.route).toEqual(missingRoute);
      expect(current.state.error ?? "").toContain("no longer exists");
    });
  });
  expect(current.state.route).toEqual(missingRoute);
  expect(window.location.hash).toBe("#/tasks/missing-task?message=missing-message&profile=route-second");
});

it.each([undefined, { messageId: "searched-message", messageEventId: "searched-event" }])("does not let a stale cross-machine task open replace a newer navigation occurrence (%j)", async (messageTarget) => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.mocked(persistentWebSecretEncryptionAvailable).mockResolvedValue(false);
  window.history.replaceState(window.history.state, "", "#/settings");

  const first = profile("stale-route-first");
  const second = profile("stale-route-second");
  const snapshots = new Map<string, AppSnapshot>([
    [first.id, { ...emptySnapshot(), revision: 1n, sessions: [session("current-task", 1)] }],
    [second.id, { ...emptySnapshot(), revision: 2n, sessions: [session("stale-task", 2)] }]
  ]);
  vi.spyOn(LocalState, "open").mockResolvedValue({
    taskTeams: emptyTaskTeams, listProfiles: async () => [first, second],
    listMachineCaches: async () => [],
    readPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, machineSelection: ["unselected-profile"] }),
    readAuthKey: async () => "test-key",
    loadEndpointTransport: LocalState.prototype.loadEndpointTransport,
    saveProfile: async () => undefined,
    saveMachineCache: async () => undefined,
    deleteMachineCache: async () => undefined
  } as unknown as LocalState);

  let blockSecondProbe = false;
  let releaseSecondProbe!: () => void;
  const secondProbeReleased = new Promise<void>((resolve) => { releaseSecondProbe = resolve; });
  let markSecondProbeStarted!: () => void;
  const secondProbeStarted = new Promise<void>((resolve) => { markSecondProbeStarted = resolve; });
  vi.mocked(probeOrchestratorOrigin).mockImplementation(async (origin) => {
    const owner = [first, second].find((candidate) => candidate.origin === origin);
    if (owner === undefined) throw new Error("Unexpected machine origin");
    if (owner.id === second.id && blockSecondProbe) {
      markSecondProbeStarted();
      await secondProbeReleased;
    }
    return { serverId: owner.serverId, displayName: owner.name, version: "1", apiVersion: "1", pairingEnabled: false };
  });
  vi.mocked(createOrchestratorGateway).mockImplementation((owner, _authKey, callbacks) => ({
    connect: async () => {
      callbacks.onState?.("connected");
      callbacks.onSnapshot?.(snapshots.get(owner!.id)!);
    },
    disconnect: vi.fn(), taskSharingApi: () => undefined,
    inputHandoffApi: () => undefined, providerSharingApi: () => undefined, partnerNetworkApi: () => undefined, partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined
  } as unknown as OrchestratorGateway));

  let current!: AppController;
  function Probe(): null { current = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  await vi.waitFor(() => expect(current.state.ready).toBe(true));
  await vi.waitFor(() => expect(current.state.machinePresenceByProfile[second.id]).not.toBe("checking"));
  await act(async () => current.connect(first));

  blockSecondProbe = true;
  let staleOpen!: Promise<void>;
  await act(async () => {
    staleOpen = current.openMachineSession(second.id, "stale-task", messageTarget);
    await secondProbeStarted;
  });
  const previousNavigationRevision = current.state.navigationRevision ?? 0;
  window.history.replaceState(window.history.state, "", "#/settings/providers");
  expect(current.state.navigationRevision).toBe(previousNavigationRevision);

  releaseSecondProbe();
  await act(async () => staleOpen);

  expect(current.state.activeProfile?.id).toBe(first.id);
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await vi.waitFor(() => expect(current.state.navigationRevision).toBe(previousNavigationRevision + 1));

  expect(current.state.route).toEqual({ kind: "settings" });
  expect(window.location.hash).toBe("#/settings/providers");
  expect(current.state.activeProfile?.id).toBe(first.id);
});

it.each(["remote task", "machine menu"] as const)("keeps the old qualified route from taking over the %s connection", async (entry) => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  window.history.replaceState(window.history.state, "", "#/settings");
  const first = profile("handoff-source"), second = profile("handoff-target");
  const firstRoute = { kind: "session" as const, profileId: first.id, sessionId: "original-task" };
  const snapshots = new Map([
    [first.id, { ...emptySnapshot(), revision: 1n, sessions: [session("original-task", 1)] }],
    [second.id, { ...emptySnapshot(), revision: 2n, sessions: [session("destination-task", 2)] }]
  ]);
  let releaseConnect!: () => void, releaseSave!: () => void;
  const connectGate = new Promise<void>(resolve => { releaseConnect = resolve; });
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  const requests: string[] = [];
  const saveProfile = vi.fn(async (owner: ConnectionProfile) => { if (owner.id === second.id) await saveGate; });
  vi.spyOn(LocalState, "open").mockResolvedValue({
    taskTeams: emptyTaskTeams, listProfiles: async () => [first, second], listMachineCaches: async () => [],
    readPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, machineSelection: ["unselected-profile"] }),
    readAuthKey: async () => "test-key", loadEndpointTransport: LocalState.prototype.loadEndpointTransport,
    saveProfile, saveMachineCache: async () => undefined, deleteMachineCache: async () => undefined
  } as unknown as LocalState);
  vi.mocked(probeOrchestratorOrigin).mockImplementation(async origin => {
    const owner = [first, second].find(value => value.origin === origin)!;
    return { serverId: owner.serverId, displayName: owner.name, version: "1", apiVersion: "1", pairingEnabled: false };
  });
  vi.mocked(createOrchestratorGateway).mockImplementation((owner, _authKey, callbacks) => ({
    connect: async (options?: Parameters<OrchestratorGateway["connect"]>[0]) => {
      const primaryConnection = options?.snapshotOnly !== true
        && callbacks.onState !== undefined && callbacks.onLiveSnapshot === undefined;
      if (primaryConnection) requests.push(owner!.id);
      if (primaryConnection && owner!.id === second.id) await connectGate;
      callbacks.onSnapshot?.(snapshots.get(owner!.id)!);
      callbacks.onState?.("connected");
    },
    disconnect: vi.fn(), taskSharingApi: () => undefined,
    inputHandoffApi: () => undefined, providerSharingApi: () => undefined, partnerNetworkApi: () => undefined,
    partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined
  } as unknown as OrchestratorGateway));
  let current!: AppController;
  function Probe(): null { current = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  await vi.waitFor(() => expect(current.state.ready).toBe(true));
  await act(async () => current.connect(first));
  await act(async () => current.navigate(firstRoute, { replace: true }));
  expect(current.state.route).toEqual(firstRoute);
  expect(requests).toEqual([first.id]);
  requests.length = 0;

  let pending!: Promise<void>;
  await act(async () => {
    pending = entry === "remote task" ? current.openMachineSession(second.id, "destination-task") : current.switchMachine(second.id);
  });
  try {
    await vi.waitFor(() => expect(current.state.activeProfile?.id).toBe(second.id));
    expect(current.state.connectionState).toBe("connecting");
    expect(current.state.route).toEqual(firstRoute);
    expect(current.isMachineRouteHandoffPending?.()).toBe(true);
    expect(requests).not.toContain(first.id);
    await act(async () => releaseConnect());
    await vi.waitFor(() => expect(saveProfile).toHaveBeenCalledWith(expect.objectContaining({ id: second.id }), "test-key"));
    expect(current.state.connectionState).toBe("connected");
    expect(current.state.snapshot.sessions.map(item => item.id)).toEqual(["destination-task"]);
    expect(current.state.route).toEqual(firstRoute);
    expect(current.isMachineRouteHandoffPending?.()).toBe(true);
    expect(requests).not.toContain(first.id);
  } finally {
    await act(async () => { releaseConnect(); releaseSave(); await pending; });
  }
  await vi.waitFor(() => expect(current.state.route).toEqual({ kind: "session", profileId: second.id,
    ...(entry === "remote task" ? { sessionId: "destination-task" } : {}) }));
  expect(current.state.activeProfile?.id).toBe(second.id);
  expect(current.isMachineRouteHandoffPending?.()).toBe(false);
  expect(requests).toEqual([second.id]);
});

function profile(id: string): ConnectionProfile { return { id, deviceId: `device-${id}`, name: id, origin: `https://${id}.example`, serverId: `server-${id}` }; }

function session(id: string, updatedAt: number): SessionView {
  return {
    id,
    backendId: "backend",
    targetId: "target",
    name: id,
    state: "idle",
    pinned: false,
    archived: false,
    generation: 1n,
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    updatedAt
  };
}

function browserSettings(automationTarget: BrowserSettingsView["automationTarget"]): BrowserSettingsView {
  return {
    browserProviderId: "browser",
    targetSettings: [{ targetId: "target", enabled: true }],
    backendHealth: { active: automationTarget === "sidebar", status: automationTarget === "sidebar" ? "ready" : "disconnected", canRecover: true },
    profileDisplayName: "Joko",
    takeoverTimeoutSeconds: 900,
    allowUploads: true,
    allowDownloads: true,
    automationTarget,
    useRealProfile: false,
    support: "supported",
    supportReason: "",
    detectedBrowser: "Test Browser"
  };
}
