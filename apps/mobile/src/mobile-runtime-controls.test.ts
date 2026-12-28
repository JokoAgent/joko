import { create } from "@bufbuild/protobuf";
import {
  BackendDescriptorSchema,
  CapabilityManifestSchema,
  CapabilitySchema,
  CapabilitySupport,
  ConnectionSchema,
  ConnectionState,
  DeviceKind,
  DeviceSchema,
  EntityVersionSchema,
  LocalAppToolPolicy,
  ModelDeclaredModalitiesSchema,
  ModelDescriptorSchema,
  ModelInputModality,
  ModelKeySchema,
  ModelOutputModality,
  ModelSourceKind,
  ModelSourceDescriptorSchema,
  ModelFavoriteSettingsSchema,
  ModelSelectionSchema,
  PermissionMode,
  ProviderDescriptorSchema,
  ProviderDisplayOrderSettingsSchema,
  ProviderConfigurationSchema,
  ProviderKind,
  SessionModelCatalogSchema,
  SessionSchema,
  SnapshotSchema,
  TargetSchema,
  TargetState,
  capabilityNames,
  type Capability,
  type ModelDescriptor,
  type Snapshot
} from "@joko/contracts";
import { describe, expect, it } from "vitest";
import {
  assertMobileModelFavoriteMutation,
  assertMobileModelSelection,
  assertMobilePermissionMode,
  assertMobilePlanMode,
  defaultMobileModelSelection,
  filterMobileModelRoutes,
  resolveMobileNewTaskExecutionAuthority,
  formatMobileTokenLimit,
  resolveMobileNewTaskDefaultModelAuthority,
  resolveMobileRuntimeControls,
  resolveMobileSessionModelAuthority
} from "./mobile-runtime-controls";

const identity = {
  profileId: "profile",
  connectionId: "connection",
  deviceId: "device",
  serverId: "server"
};

describe("mobile runtime controls", () => {
  it("retains the exact route's capacity without replacing its estimated working window", () => {
    const reported = create(ModelDescriptorSchema, { ...model("alpha", "a", "Alpha Model"), contextWindowTokens: 128_000n,
      contextWindowMaxTokens: 1_000_000n, contextWindowSource: "estimated" });
    const { owner, detail } = snapshots({ models: [reported] });
    const controls = resolveMobileRuntimeControls(identity, owner, detail, "session");
    expect(controls?.models[0]).toMatchObject({ providerId: "alpha", modelId: "a", contextWindowTokens: 128_000n,
      contextWindowMaxTokens: 1_000_000n, contextWindowSource: "estimated" });
  });

  it("uses only the exact owner working window for a session-scoped choice", () => {
    const original = model("alpha", "a", "Alpha Model");
    const { owner, detail } = snapshots({ models: [create(ModelDescriptorSchema, { ...original, ownerWorkingContextTokens: 45_000n })] });
    const scoped = create(SnapshotSchema, { ...detail, sessions: [{ ...detail.sessions[0]!, modelCatalog: create(SessionModelCatalogSchema, { models: [original] }) }] });
    const project = () => resolveMobileRuntimeControls(identity, owner, scoped, "session")?.models[0];
    expect(project()?.ownerWorkingContextTokens).toBe(45_000n);
    owner.models[0]!.backendId = "other";
    expect(project()?.ownerWorkingContextTokens).toBeUndefined();
    expect(project()?.modelId).toBe("a");
  });

  it("keeps native Ultrafast readback distinct and rejects it when that exact capability is withdrawn", () => {
    const current = create(ModelDescriptorSchema, { ...model("alpha", "a", "Alpha Model", { fast: true }), supportsUltrafastMode: true });
    const { owner, detail } = snapshots({ models: [current] });
    const live = create(SnapshotSchema, { ...detail, sessions: detail.sessions.map(session => ({ ...session,
      model: { ...session.model!, fastMode: false, ultrafastMode: true } })) });
    const controls = resolveMobileRuntimeControls(identity, owner, live, "session")!;
    expect(controls.currentModel?.fastMode).toBe("ultrafast");
    expect(assertMobileModelSelection(controls, { providerId: "alpha", modelId: "a", effortId: "low", fastMode: true }).fastMode).toBe(true);
    const withdrawn = create(SnapshotSchema, { ...owner, models: [{ ...current, supportsUltrafastMode: false }] });
    const next = resolveMobileRuntimeControls(identity, withdrawn, live, "session")!;
    expect(() => assertMobileModelSelection(next, { providerId: "alpha", modelId: "a", effortId: "low", fastMode: "ultrafast" })).toThrow(/not available/);
  });
  it("retains an already running grouped source and its trusted input capability while hiding its saved favorite", () => {
    const { owner, detail } = snapshots();
    const grouped = create(SnapshotSchema, { ...owner, models: owner.models.map(model => create(ModelDescriptorSchema, { ...model,
      source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.DEVICE, displayName: "Account", nativeAdapterKind: "native", grouped: true }) })) });
    const controls = resolveMobileRuntimeControls(identity, grouped, detail, "session")!;
    expect(controls.currentModel?.selectable).toBe(true); expect(controls.models).toHaveLength(1); expect(controls.favorites).toEqual([]);
    expect(resolveMobileSessionModelAuthority(grouped, grouped.sessions[0])).toBeDefined();
  });
  it("keeps same-name models and favorites separate across authenticated sources and hides grouped member entries", () => {
    const { owner, detail } = snapshots();
    const native = owner.backends[0]!;
    const remoteModel = create(ModelDescriptorSchema, { ...owner.models[0]!, backendId: "opaque-device", source: create(ModelSourceDescriptorSchema, {
      kind: ModelSourceKind.DEVICE, displayName: "Account", nodeId: "other-node", nodeName: "Studio", nativeAdapterKind: "native", grouped: false }) });
    const remote = create(BackendDescriptorSchema, { ...native, backendId: "opaque-device", displayName: "Studio",
      capabilities: create(CapabilityManifestSchema, { ...native.capabilities!, capabilities: [...native.capabilities!.capabilities,
        create(CapabilitySchema, { name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED })] }) });
    const member = create(ModelDescriptorSchema, { ...remoteModel, backendId: "grouped-member", source: { ...remoteModel.source!, grouped: true } });
    const unifiedOwner = create(SnapshotSchema, { ...owner, backends: [...owner.backends, remote, { ...remote, backendId: "grouped-member" }],
      models: [...owner.models, remoteModel, member], providers: [...owner.providers, { ...owner.providers[0]!, backendId: "opaque-device" }, { ...owner.providers[0]!, backendId: "grouped-member" }],
      settings: { ...owner.settings!, modelFavorites: create(ModelFavoriteSettingsSchema, { ...owner.settings!.modelFavorites!, favorites: [...owner.settings!.modelFavorites!.favorites,
        { ...owner.settings!.modelFavorites!.favorites[0]!, favoriteId: "remote-copy", backendId: "opaque-device" }] }) } });
    const controls = resolveMobileRuntimeControls(identity, unifiedOwner, detail, "session", true)!;
    expect(controls.models.filter(route => route.providerId === "alpha" && route.modelId === "a").map(route => route.backendId)).toEqual(["backend", "opaque-device"]);
    expect(controls.models.find(route => route.backendId === "grouped-member")).toBeUndefined();
    expect(controls.favorites.map(favorite => favorite.backendId)).toEqual(["backend", "opaque-device"]);
    expect(assertMobileModelSelection(controls, { backendId: "opaque-device", providerId: "alpha", modelId: "a", effortId: "high", fastMode: false })).toEqual({
      backendId: "opaque-device", providerId: "alpha", modelId: "a", effortId: "high", fastMode: false });
    expect(assertMobileModelFavoriteMutation(controls, { kind: "replace", item: { ...controls.favorites[1]!, effortId: "high" } })).toMatchObject({
      item: { backendId: "opaque-device", effortId: "high" } });
    expect(controls.favorites[0]?.effortId).toBe("low");
  });
  it("removes the original ACP default from new routes until its provider permits every model again", () => {
    const backendId = "plugin-acp-" + "7".repeat(32);
    const { owner, detail } = snapshots({
      models: [model("alpha", "a", "Current"), model("alpha", "default", "Default"), model("alpha", "b", "Beta")],
      disabledModels: [{ providerId: "alpha", modelId: "b" }]
    });
    for (const snapshot of [owner, detail]) {
      snapshot.sessions[0]!.backendId = backendId;
      snapshot.sessions[0]!.nativeBinding!.backendId = backendId;
      snapshot.targets[0]!.backendId = backendId;
      snapshot.backends[0]!.backendId = backendId;
      for (const provider of snapshot.providers) provider.backendId = backendId;
      for (const item of snapshot.models) item.backendId = backendId;
    }
    owner.settings!.backends[0]!.backendId = backendId;
    owner.settings!.modelFavorites!.favorites[0]!.backendId = backendId;
    const visible = () => resolveMobileRuntimeControls(identity, owner, detail, "session")?.models.map(item => item.modelId).sort();
    expect(visible()).toEqual(["a"]);
    owner.settings!.backends[0]!.modelAccess!.disabledModels = [];
    expect(visible()).toEqual(["a", "b", "default"]);
  });

  it("projects only current Backend text routes allowed by Provider and model-access settings", () => {
    const declaredOutputs = (...values: string[]) => create(ModelDeclaredModalitiesSchema, { output: { values } });
    const modelA = model("alpha", "a", "Alpha Model", { context: 128_000n });
    const modelB = model("beta", "b", "Beta Model");
    const imageOnly = model("alpha", "image", "Image only", { outputs: [ModelOutputModality.IMAGE] });
    const legacySpeech = create(ModelDescriptorSchema, { ...model("alpha", "speech", "Old speech catalog"),
      declaredModalities: declaredOutputs("audio") });
    const speech = create(ModelDescriptorSchema, { ...model("alpha", "synth", "Synth", { outputs: [ModelOutputModality.AUDIO] }),
      declaredModalities: declaredOutputs("text", "audio") });
    const ownerManaged = model("managed", "private", "Private Model");
    const { owner, detail } = snapshots({
      models: [modelB, imageOnly, legacySpeech, speech, ownerManaged,
        create(ModelDescriptorSchema, { ...modelA, declaredModalities: declaredOutputs("image", "text") })],
      providers: [
        provider("beta", "Zeta Provider"),
        provider("alpha", "Alpha Provider"),
        provider("managed", "Managed Provider", true)
      ],
      disabledModels: [{ providerId: "beta", modelId: "b" }],
      providerConfigurations: [create(ProviderConfigurationSchema, {
        providerId: "managed", displayName: "Managed Provider", kind: ProviderKind.MANAGED, enabled: false
      })]
    });

    const controls = resolveMobileRuntimeControls(identity, owner, detail, "session");
    expect(controls?.models.map((route) => `${route.providerId}/${route.modelId}`)).toEqual(["alpha/a"]);
    expect(controls?.currentModel).toMatchObject({
      providerId: "alpha",
      modelId: "a",
      displayName: "Alpha Model",
      providerName: "Alpha Provider",
      effortId: "low",
      selectable: true
    });
    expect(filterMobileModelRoutes(controls?.models ?? [], "128")).toEqual([]);
    expect(filterMobileModelRoutes(controls?.models ?? [], "alpha")).toHaveLength(1);
    expect(formatMobileTokenLimit(128_000n, "en")).toBe("128K context");
    expect(detail.models).toEqual([]);
    expect(detail.providers).toEqual([]);
    expect(detail.settings).toBeUndefined();
  });

  it("orders the admitted phone task and creation catalogs by the connected node's Backend/Provider entries", () => {
    const { owner, detail } = snapshots({ models: [model("alpha", "a", "Alpha"), model("beta", "b", "Beta")],
      providers: [provider("alpha", "Alpha"), provider("beta", "Beta")] });
    const saved = create(SnapshotSchema, { ...owner, settings: { ...owner.settings!, providerOrder: create(ProviderDisplayOrderSettingsSchema, {
      order: { entries: [{ backendId: "other", providerId: "alpha" }, { backendId: "backend", providerId: "retired" },
        { backendId: "backend", providerId: "beta" }] }, revision: { value: 5n }
    }) } });
    expect(resolveMobileRuntimeControls(identity, saved, detail, "session")?.models.map(route => route.providerId)).toEqual(["beta", "alpha"]);
    saved.backends[0]!.capabilities!.capabilities.push(create(CapabilitySchema, { name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED }));
    expect(resolveMobileNewTaskExecutionAuthority(saved, "backend")?.models.map(route => route.providerId)).toEqual(["beta", "alpha"]);
  });

  it("fails closed on stale authority, duplicate routes, and malformed effort catalogs", () => {
    const duplicateA = model("alpha", "a", "Duplicate");
    const malformedEfforts = model("alpha", "broken", "Broken", {
      efforts: [
        { effortId: "high", displayName: "High", order: 0, defaultLevel: true },
        { effortId: "high", displayName: "Again", order: 1 }
      ]
    });
    const good = model("alpha", "good", "Good");
    const { owner, detail } = snapshots({ models: [model("alpha", "a", "Alpha"), duplicateA, malformedEfforts, good] });
    const controls = resolveMobileRuntimeControls(identity, owner, detail, "session");
    expect(controls?.models.map((route) => route.modelId)).toEqual(["good"]);

    const staleDetail = create(SnapshotSchema, { ...detail, generation: detail.generation + 1n });
    expect(resolveMobileRuntimeControls(identity, owner, staleDetail, "session")).toBeUndefined();
    const staleSession = create(SnapshotSchema, { ...detail, sessions: [create(SessionSchema, {
      ...detail.sessions[0]!,
      version: create(EntityVersionSchema, { revision: { value: 9n }, generation: 7n })
    })] });
    expect(resolveMobileRuntimeControls(identity, owner, staleSession, "session")).toBeUndefined();
    const driftedBackend = create(SnapshotSchema, { ...detail, backends: [create(BackendDescriptorSchema, {
      ...detail.backends[0]!, entityVersion: create(EntityVersionSchema, {
        revision: { value: 99n }, generation: 2n
      })
    })] });
    expect(resolveMobileRuntimeControls(identity, owner, driftedBackend, "session")).toBeUndefined();
    const crossBackendTarget = create(SnapshotSchema, { ...detail, targets: [create(TargetSchema, {
      ...detail.targets[0]!, backendId: "other-backend"
    })] });
    expect(resolveMobileRuntimeControls(identity, owner, crossBackendTarget, "session")).toBeUndefined();
    const duplicateConnection = create(SnapshotSchema, {
      ...owner, connections: [...owner.connections, owner.connections[0]!]
    });
    expect(resolveMobileRuntimeControls(identity, duplicateConnection, detail, "session")).toBeUndefined();
    const missingSettings = create(SnapshotSchema, { ...owner, settings: undefined });
    expect(resolveMobileRuntimeControls(identity, missingSettings, detail, "session")).toBeUndefined();
  });

  it("requires typed capability options and keeps permission and plan authority independent", () => {
    const { owner, detail } = snapshots();
    const controls = resolveMobileRuntimeControls(identity, owner, detail, "session");
    expect(controls).toMatchObject({
      canListModels: true,
      canSwitchModel: true,
      canSetEffort: true,
      canSetFastMode: true,
      canSetPermission: true,
      canSetPlanMode: true,
      permissionModes: [PermissionMode.ASK, PermissionMode.AUTO, PermissionMode.BYPASS_PERMISSIONS]
    });
    expect(assertMobilePermissionMode(controls!, PermissionMode.AUTO)).toBe(PermissionMode.AUTO);
    expect(() => assertMobilePermissionMode(controls!, PermissionMode.ACCEPT_EDITS)).toThrow();
    const edits = withCapabilities(detail, capabilities({ acceptEdits: true }));
    const editsControls = resolveMobileRuntimeControls(identity, owner, edits, "session");
    expect(editsControls?.permissionModes).toContain(PermissionMode.ACCEPT_EDITS);
    expect(assertMobilePermissionMode(editsControls!, PermissionMode.ACCEPT_EDITS)).toBe(PermissionMode.ACCEPT_EDITS);
    expect(assertMobilePlanMode(controls!, true)).toBe(true);

    const malformed = withCapabilities(detail, capabilities({ duplicatePermission: true, plan: true }));
    const malformedControls = resolveMobileRuntimeControls(identity, owner, malformed, "session");
    expect(malformedControls?.permissionModes).toEqual([]);
    expect(malformedControls?.canSetPermission).toBe(false);
    expect(malformedControls?.canSetPlanMode).toBe(true);
    expect(() => assertMobilePermissionMode(malformedControls!, PermissionMode.AUTO)).toThrow(/unavailable/u);

    for (const [policy, expected] of [
      [LocalAppToolPolicy.NATIVE, "native"],
      [LocalAppToolPolicy.CLIENT_ONLY, "client-only"]
    ] as const) {
      const ownedDetail = {
        ...detail,
        sessions: detail.sessions.map((item) => ({ ...item, localAppToolPolicy: policy }))
      };
      const locked = resolveMobileRuntimeControls(identity, owner, ownedDetail, "session");
      expect(locked?.localAppToolPolicy).toBe(expected);
      expect(locked?.canSetPermission).toBe(false);
      expect(locked?.permissionModes).toEqual([]);
      expect(() => assertMobilePermissionMode(locked!, PermissionMode.AUTO)).toThrow(/unavailable/u);
    }
  });

  it("leaves an unknown engine default unset without hiding explicitly available efforts", () => {
    const beta = create(ModelDescriptorSchema, { ...model("beta", "b", "Beta", {
      efforts: [{ effortId: "low", displayName: "Low", order: 0 }, { effortId: "high", displayName: "High", order: 1 }]
    }), defaultEffortUnknown: true });
    const { owner, detail } = snapshots({ models: [model("alpha", "a", "Alpha"), beta],
      providers: [provider("alpha", "Alpha Provider"), provider("beta", "Beta Provider")] });
    const controls = resolveMobileRuntimeControls(identity, owner, detail, "session")!;
    const route = controls.models.find(item => item.modelId === "b")!;
    const selection = defaultMobileModelSelection(controls, route);
    expect(selection).toEqual({ providerId: "beta", modelId: "b", fastMode: false });
    expect(assertMobileModelSelection(controls, { ...selection, effortId: "high" })).toMatchObject({ effortId: "high" });
  });

  it("validates route, effort, and Fast Mode as independent advertised axes", () => {
    const { owner, detail } = snapshots({
      models: [
        model("alpha", "a", "Alpha"),
        model("beta", "b", "Beta", {
          fast: true,
          efforts: [
            { effortId: "medium", displayName: "Medium", order: 1, defaultLevel: true },
            { effortId: "high", displayName: "High", order: 2 }
          ]
        })
      ],
      providers: [provider("alpha", "Alpha Provider"), provider("beta", "Beta Provider")]
    });
    const controls = resolveMobileRuntimeControls(identity, owner, detail, "session")!;
    const beta = controls.models.find((route) => route.modelId === "b")!;
    expect(defaultMobileModelSelection(controls, beta)).toEqual({
      providerId: "beta",
      modelId: "b",
      effortId: "medium",
      fastMode: false
    });
    expect(assertMobileModelSelection(controls, {
      providerId: "beta",
      modelId: "b",
      effortId: "high",
      fastMode: true
    })).toEqual({ providerId: "beta", modelId: "b", effortId: "high", fastMode: true });
    expect(() => assertMobileModelSelection(controls, {
      providerId: "beta", modelId: "b", effortId: "extreme", fastMode: false
    })).toThrow(/not advertised/u);
    expect(() => assertMobileModelSelection(controls, {
      providerId: "alpha", modelId: "a", effortId: "low", fastMode: false
    })).toThrow(/different model setting/u);

    const noFast = resolveMobileRuntimeControls(identity, owner,
      withCapabilities(detail, capabilities({ fast: false, plan: true })), "session")!;
    expect(() => assertMobileModelSelection(noFast, {
      providerId: "beta", modelId: "b", effortId: "high", fastMode: true
    })).toThrow(/Fast Mode/u);
  });

  it("projects shared favorites and validates one exact favorite mutation", () => {
    const { owner, detail } = snapshots();
    const controls = resolveMobileRuntimeControls(identity, owner, detail, "session")!;
    expect(controls.favorites).toEqual([{
      favoriteId: "favorite-alpha",
      backendId: "backend",
      providerId: "alpha",
      modelId: "a",
      effortId: "low",
      fastMode: false
    }]);
    expect(controls.favoriteRevision).toBe(9n);
    expect(controls.favoritesSeeded).toBe(true);
    expect(assertMobileModelFavoriteMutation(controls, {
      kind: "remove",
      favoriteId: "favorite-alpha"
    })).toEqual({ kind: "remove", favoriteId: "favorite-alpha" });
    expect(assertMobileModelFavoriteMutation(controls, {
      kind: "replace",
      item: { ...controls.favorites[0]!, effortId: "high" }
    })).toEqual({
      kind: "replace",
      item: { ...controls.favorites[0]!, effortId: "high" }
    });
    expect(() => assertMobileModelFavoriteMutation(controls, {
      kind: "add",
      item: { ...controls.favorites[0]!, favoriteId: "duplicate-configuration" }
    })).toThrow(/already saved/u);
    expect(() => assertMobileModelFavoriteMutation(controls, {
      kind: "replace",
      item: { ...controls.favorites[0]!, favoriteId: "stale-favorite" }
    })).toThrow(/no longer available/u);
    expect(() => assertMobileModelFavoriteMutation(controls, {
      kind: "replace",
      item: { ...controls.favorites[0]!, providerId: "different-provider" }
    })).toThrow(/route identity cannot change/u);
  });

  it("trusts image input only from one exact current or frozen default model route", () => {
    const vision = model("alpha", "a", "Alpha Vision", {
      inputs: [ModelInputModality.TEXT, ModelInputModality.IMAGE]
    });
    const { owner, detail } = snapshots({ models: [vision] });
    const configured = create(SnapshotSchema, {
      ...owner,
      settings: {
        ...owner.settings!,
        backends: [{
          ...owner.settings!.backends[0]!,
          defaultModel: create(ModelSelectionSchema, {
            model: create(ModelKeySchema, { providerId: "alpha", modelId: "a" }),
            effortId: "low",
            fastMode: false
          })
        }]
      }
    });

    expect(resolveMobileSessionModelAuthority(configured, detail.sessions[0])).toMatchObject({
      selection: { providerId: "alpha", modelId: "a", effortId: "low", fastMode: false },
      supportsImages: true
    });
    expect(resolveMobileNewTaskDefaultModelAuthority(configured, "backend")).toMatchObject({
      selection: { providerId: "alpha", modelId: "a", effortId: "low", fastMode: false },
      supportsImages: true
    });

    const duplicate = create(SnapshotSchema, { ...configured, models: [vision, vision] });
    expect(resolveMobileSessionModelAuthority(duplicate, detail.sessions[0])).toBeUndefined();
    expect(resolveMobileNewTaskDefaultModelAuthority(duplicate, "backend")).toBeUndefined();

    const textOnly = create(SnapshotSchema, {
      ...configured,
      models: [model("alpha", "a", "Alpha Text")]
    });
    expect(resolveMobileSessionModelAuthority(textOnly, detail.sessions[0])?.supportsImages).toBe(false);
    expect(resolveMobileNewTaskDefaultModelAuthority(textOnly, "backend")?.supportsImages).toBe(false);
  });
});

function snapshots(input: {
  readonly models?: readonly ModelDescriptor[];
  readonly providers?: Snapshot["providers"];
  readonly disabledModels?: readonly { readonly providerId: string; readonly modelId: string }[];
  readonly providerConfigurations?: NonNullable<Snapshot["settings"]>["providers"];
} = {}): { readonly owner: Snapshot; readonly detail: Snapshot } {
  const session = create(SessionSchema, {
    sessionId: "session",
    backendId: "backend",
    targetId: "target",
    displayName: "Task",
    nativeBinding: { backendId: "backend", opaqueReference: "native", runtimeGeneration: 8n, runtimeAttached: true },
    model: { model: { providerId: "alpha", modelId: "a" }, effortId: "low", fastMode: false },
    permissionMode: PermissionMode.ASK,
    planMode: false,
    version: { revision: { value: 9n, etag: "session-r9" }, generation: 8n }
  });
  const backend = create(BackendDescriptorSchema, {
    backendId: "backend",
    displayName: "Backend",
    capabilities: create(CapabilityManifestSchema, {
      schemaVersion: "1",
      revision: { value: 4n },
      capabilities: capabilities({ fast: true, plan: true })
    }),
    entityVersion: { revision: { value: 3n }, generation: 2n }
  });
  const models = input.models ?? [model("alpha", "a", "Alpha Model")];
  const providers = input.providers ?? [provider("alpha", "Alpha Provider")];
  const common = {
    generation: 5n,
    server: { serverId: "server" },
    sessions: [session],
    backends: [backend],
    targets: [create(TargetSchema, {
      targetId: "target", backendId: "backend", displayName: "Target", state: TargetState.ACTIVE,
      version: { revision: { value: 2n } }
    })]
  };
  const settings = {
    revision: { value: 6n },
    modelFavorites: {
      favorites: [{
        favoriteId: "favorite-alpha",
        backendId: "backend",
        selection: {
          model: { providerId: "alpha", modelId: "a" },
          effortId: "low",
          fastMode: false
        }
      }],
      seeded: true,
      revision: { value: 9n }
    },
    backends: [{
      backendId: "backend",
      enabled: true,
      modelAccess: { disabledModels: [...(input.disabledModels ?? [])] }
    }],
    providers: [...(input.providerConfigurations ?? [])]
  };
  const connection = create(ConnectionSchema, {
    connectionId: "connection", connectionProfileId: "profile", deviceId: "device",
    state: ConnectionState.CONNECTED, version: { revision: { value: 7n } }
  });
  const device = create(DeviceSchema, {
    deviceId: "device", displayName: "Phone", kind: DeviceKind.MOBILE,
    connectionIds: ["connection"], version: { revision: { value: 8n } }
  });
  return {
    owner: create(SnapshotSchema, {
      ...common,
      snapshotId: "owner",
      revision: { value: 30n, etag: "owner-r30" },
      scope: { kind: { case: "owner", value: {} } },
      connections: [connection],
      devices: [device],
      models: [...models],
      providers: [...providers],
      settings
    }),
    detail: create(SnapshotSchema, {
      ...common,
      snapshotId: "detail",
      revision: { value: 31n, etag: "detail-r31" },
      scope: { kind: { case: "session", value: { sessionId: "session", recentTimelineItems: 120 } } },
      connections: [],
      devices: [],
      models: [],
      providers: []
    })
  };
}

function withCapabilities(snapshot: Snapshot, values: readonly Capability[]): Snapshot {
  return create(SnapshotSchema, {
    ...snapshot,
    backends: [create(BackendDescriptorSchema, {
      ...snapshot.backends[0]!,
      capabilities: create(CapabilityManifestSchema, {
        schemaVersion: snapshot.backends[0]!.capabilities?.schemaVersion ?? "1",
        revision: snapshot.backends[0]!.capabilities?.revision,
        capabilities: [...values]
      })
    })]
  });
}

function capabilities(input: {
  readonly acceptEdits?: boolean;
  readonly fast?: boolean;
  readonly plan?: boolean;
  readonly duplicatePermission?: boolean;
}): Capability[] {
  const result = [
    modelCapability(capabilityNames.modelList, { providerAware: true }),
    modelCapability(capabilityNames.modelSwitch, { providerAware: true, switchDuringSession: true }),
    modelCapability(capabilityNames.modelEffort, { providerAware: true, switchDuringSession: true, supportsEffort: true }),
    modelCapability(capabilityNames.modelFastMode, {
      providerAware: true,
      switchDuringSession: true,
      supportsFastMode: input.fast === true
    }, input.fast === true),
    permissionCapability(capabilityNames.permissionModes, [
      PermissionMode.BYPASS_PERMISSIONS,
      PermissionMode.ASK,
      ...(input.acceptEdits ? [PermissionMode.ACCEPT_EDITS] : []),
      ...(input.duplicatePermission ? [PermissionMode.ASK] : [PermissionMode.AUTO])
    ]),
    permissionCapability(capabilityNames.permissionChange, [], true),
    create(CapabilitySchema, {
      name: capabilityNames.planMode,
      support: input.plan === true ? CapabilitySupport.SUPPORTED : CapabilitySupport.UPSTREAM_MISSING
    })
  ];
  return result;
}

function modelCapability(
  name: string,
  options: { readonly providerAware?: boolean; readonly switchDuringSession?: boolean;
    readonly supportsEffort?: boolean; readonly supportsFastMode?: boolean },
  supported = true
): Capability {
  return create(CapabilitySchema, {
    name,
    support: supported ? CapabilitySupport.SUPPORTED : CapabilitySupport.UPSTREAM_MISSING,
    options: { kind: { case: "model", value: { ...options } } }
  });
}

function permissionCapability(name: string, modes: readonly PermissionMode[], mutableDuringSession = true): Capability {
  return create(CapabilitySchema, {
    name,
    support: CapabilitySupport.SUPPORTED,
    options: { kind: { case: "permission", value: { modes: [...modes], mutableDuringSession } } }
  });
}

function model(
  providerId: string,
  modelId: string,
  displayName: string,
  input: {
    readonly fast?: boolean;
    readonly context?: bigint;
    readonly inputs?: readonly ModelInputModality[];
    readonly outputs?: readonly ModelOutputModality[];
    readonly efforts?: readonly { readonly effortId: string; readonly displayName: string;
      readonly order: number; readonly defaultLevel?: boolean }[];
  } = {}
): ModelDescriptor {
  return create(ModelDescriptorSchema, {
    backendId: "backend",
    key: { providerId, modelId },
    displayName,
    family: "family",
    contextWindowTokens: input.context ?? 64_000n,
    maximumOutputTokens: 8_000n,
    inputModalities: [...(input.inputs ?? [ModelInputModality.TEXT])],
    outputModalities: [...(input.outputs ?? [ModelOutputModality.TEXT])],
    effortLevels: [...(input.efforts ?? [
      { effortId: "low", displayName: "Low", order: 0, defaultLevel: true },
      { effortId: "high", displayName: "High", order: 1 }
    ])],
    supportsFastMode: input.fast === true,
    available: true
  });
}

function provider(providerId: string, displayName: string, ownerManaged = false) {
  return create(ProviderDescriptorSchema, {
    backendId: "backend",
    providerId,
    displayName,
    kind: ownerManaged ? ProviderKind.MANAGED : ProviderKind.SUBSCRIPTION,
    ownerManaged
  });
}
