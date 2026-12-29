import { create } from "@bufbuild/protobuf";
import { BackendMemoryKind, BrowserAutomationTarget, ManagedProcessPriority, ProviderApiCompatibility, ProviderConfigurationField,
  ProviderKind, ProviderRuntimeConfigurationSchema, ProviderRuntimeSupportSchema, SetupBuiltinTool, SetupCredentialHintsSchema, SetupDesktopMenubarSetting_Currency as MenuCurrency,
  SetupDesktopMenubarSetting_Scope as MenuScope, SetupDesktopMenubarSetting_StatusText as MenuStatus,
  SetupDesktopWindowCloseSetting_Choice as CloseChoice, SetupMcpServersSchema, SetupSettingsOverridesSchema, encodeRendererPreferences,
  decodeRendererPreferences, rendererPreferenceCount, type RendererAppShortcuts } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { createSetupMigrationPlan, hasDesktopSetupSettings, planSetupGroups, setupCredentialChecklist, setupLocalPermissionChecklist } from "./setup-migration.js";
import { setupProviderRuntimeSupported } from "./setup-provider-migration.js";

it("offers an image generation opt-in only on a receiving route with a matching Responses model", () => {
  const { OPENAI_RESPONSES, OPENAI_COMPLETIONS } = ProviderApiCompatibility;
  const route = create(ProviderRuntimeConfigurationSchema, { backendId: "codex", apiCompatibility: OPENAI_RESPONSES,
    supportsImageGeneration: true, models: [{ modelId: "reviewed" }] });
  const target = create(ProviderRuntimeSupportSchema, { protocols: [OPENAI_RESPONSES, OPENAI_COMPLETIONS] });
  expect(setupProviderRuntimeSupported(route, target)).toBe(false);
  expect(setupProviderRuntimeSupported({ ...route, supportsImageGeneration: false }, target)).toBe(true);
  target.fields.push(ProviderConfigurationField.IMAGE_GENERATION);
  expect(setupProviderRuntimeSupported(route, target)).toBe(true);
  expect(setupProviderRuntimeSupported({ ...route, models: [] }, target)).toBe(false);
  route.models[0]!.apiCompatibility = OPENAI_COMPLETIONS;
  expect(setupProviderRuntimeSupported(route, target)).toBe(false);
  route.models[0]!.apiCompatibility = OPENAI_RESPONSES;
  target.protocols = [OPENAI_COMPLETIONS];
  expect(setupProviderRuntimeSupported(route, target)).toBe(false);
});

it("reviews plugin engines by release and approval, preserving local fields and omitting unsupported efforts", () => {
  const binding = { backendId: "pi", marketName: "Plugins", packageName: "example", bindingName: "primary", sourceDigest: "catalog" };
  const base = { binding, packageRevision: "release-a", engineId: "agent" };
  const source = create(SetupSettingsOverridesSchema, { pluginEngines: { entries: [{
    ...base, preferences: { name: "Original", hidden: true, modelEfforts: [
      { modelId: "a", effort: "medium" }, { modelId: "b", effort: "high" }, { modelId: "c", effort: "low" }
    ] }, suspended: true, disabledModelIds: ["b"], receiverToken: "source"
  }] } });
  const target = { ...base, preferences: { name: "Local", modelEfforts: [{ modelId: "c", effort: "low" }] },
    receiverToken: "target", availableModels: [{ modelId: "a", efforts: ["medium"] }, { modelId: "b", efforts: ["low"] }] };
  const preview = (entries: (typeof target)[]) => planSetupGroups(source, create(SetupSettingsOverridesSchema, { pluginEngines: { entries } }))[0]!;
  const group = preview([target]);
  expect(group.fields.map(row => row.status)).toEqual(["keep", "ready", "ready", "ready", "ready", "unavailable", "same"]);
  expect(group.mutation).toMatchObject({ case: "pluginEngines", value: { entries: [{
    receiverToken: "target", suspended: true, disabledModelIds: ["b"], availableModels: [],
    preferences: { hidden: true, modelEfforts: [{ modelId: "a", effort: "medium" }] }
  }] } });
  expect(JSON.stringify(group.mutation)).not.toContain("Original");
  for (const rows of [[], [target, target], [{ ...target, engineId: "other" }], [{ ...target, packageRevision: "new" }],
    [{ ...target, binding: { ...binding, sourceDigest: "mirror" } }]]) {
    expect(preview(rows).fields.every(field => field.status === "unavailable")).toBe(true);
    expect(preview(rows).mutation).toMatchObject({ value: { entries: [] } });
  }
});

it("offers only source-matched plugin limits and uses the reviewed destination witness", () => {
  const entries = ["first", "saved", "same", "other", "duplicate", "absent", "default"].map((bindingName, i) => ({
    binding: { backendId: "pi", marketName: "Plugins", packageName: "example", bindingName, sourceDigest: "catalog" },
    limit: i === 6 ? undefined : 3n, receiverToken: "source"
  }));
  const source = create(SetupSettingsOverridesSchema, { pluginConcurrency: { entries } });
  const local = create(SetupSettingsOverridesSchema, { pluginConcurrency: { entries: [0, 1, 2, 3, 4, 4, 6].map(i => ({
    binding: { ...entries[i]!.binding, sourceDigest: i === 3 ? "different" : "catalog" },
    limit: i === 1 ? 2n : i === 2 ? 3n : undefined, receiverToken: "current"
  })) } });
  const [group] = planSetupGroups(source, local);
  expect(group?.fields.map(row => row.status)).toEqual(["ready", "keep", "same", "unavailable", "unavailable", "unavailable"]);
  expect(group?.mutation).toMatchObject({ case: "pluginConcurrency", value: { entries: [
    { binding: entries[0]!.binding, limit: 3n, receiverToken: "current" }
  ] } });
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))[0]?.fields.every(row => row.status === "unavailable")).toBe(true);
});

it("copies explicit subscription speed choices only onto the exact unconfigured connection", () => {
  const document = (rows: [string, string, boolean?][]) => create(SetupSettingsOverridesSchema, {
    providerFastPolicy: { entries: rows.map(([backendId, providerId, allowFast]) => ({ backendId, providerId, allowFast })) }
  });
  const incoming = document([["a", "openai", false], ["b", "openai", false], ["c", "openai", true], ["c", "other", true], ["d", "openai"]]);
  const target = document([["d", "openai"], ["c", "openai", true], ["b", "openai", true], ["a", "openai"]]);
  const [group] = planSetupGroups(incoming, target);
  expect(group?.fields.map(row => [row.backend, row.status])).toEqual([
    ["a / openai", "ready"], ["b / openai", "keep"], ["c / openai", "same"], ["c / other", "unavailable"]
  ]);
  expect(group?.mutation).toMatchObject({ case: "providerFastPolicy", value: { entries: [incoming.providerFastPolicy!.entries[0]] } });
  expect(planSetupGroups(document([["a", "openai"]]), target)).toEqual([]);
});

it("offers the browser backend per explicit field and keeps a local login-state choice", () => {
  const source = create(SetupSettingsOverridesSchema, { browserBackend: { automationTarget: BrowserAutomationTarget.USER_BROWSER, useRealProfile: true } });
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))[0]?.fields.map(row => row.status)).toEqual(["unavailable", "unavailable"]);
  const [group] = planSetupGroups(source, create(SetupSettingsOverridesSchema, { browserBackend: { useRealProfile: false } }));
  expect(group).toMatchObject({ id: "browserBackend", fields: [{ incoming: "settings.automationUserBrowser", status: "ready" },
    { incoming: true, local: false, status: "keep" }] });
  if (group!.mutation.case !== "browserBackend") throw new Error("Missing browser backend");
  expect(group!.mutation.value.automationTarget).toBe(BrowserAutomationTarget.USER_BROWSER);
  expect(group!.mutation.value.useRealProfile).toBeUndefined();
});

it("previews only same-platform application shortcuts and validates the whole ordered selection against local bindings", () => {
  const setup = (appShortcuts?: RendererAppShortcuts) => create(SetupSettingsOverridesSchema, {
    rendererPreferences: { ownerDeviceId: "desktop", clientStoreId: crypto.randomUUID(), ...encodeRendererPreferences(appShortcuts ? { appShortcuts } : {}) }
  });
  const combo = { code: "KeyJ", key: "j", meta: true, ctrl: true, alt: true, shift: false };
  const entries = [
    { action: "search-tasks", combo }, { action: "open-partner:p-1", combo }, { action: "toggle-sidebar", combo: null },
    { action: "new-maker", combo }, { action: "session-prev", combo: null }, { action: "unknown-action", combo: null },
    { action: "open-terminal", combo: { ...combo, ctrl: false, alt: false, code: "KeyQ" } },
    { action: "open-partner:p-2", combo: { ...combo, code: "KeyG" } }
  ];
  const source = setup({ platform: "darwin", entries });
  for (const other of [setup(), setup({ platform: "win32", entries: [] })]) {
    const [group] = planSetupGroups(source, other);
    expect(group!.fields.map(row => row.status)).toEqual(entries.map(() => "unavailable"));
    expect(group!.mutation.value).not.toHaveProperty("appShortcuts", expect.anything());
  }
  const destination = setup({ platform: "darwin", entries: [{ action: "new-maker", combo: null }, { action: "session-prev", combo: null }] });
  const [group] = planSetupGroups(source, destination);
  expect(group!.fields.map(row => row.status)).toEqual(["ready", "unavailable", "ready", "keep", "same", "unavailable", "unavailable", "ready"]);
  if (group!.mutation.case !== "rendererPreferences") throw new Error("Missing renderer mutation");
  const result = decodeRendererPreferences(group!.mutation.value, true);
  expect(result.appShortcuts?.entries).toEqual([entries[0], entries[2], entries[7]]);
  expect(rendererPreferenceCount(result)).toBe(3);
  expect(() => decodeRendererPreferences(setup({ platform: "darwin", entries: [] }).rendererPreferences!, true)).toThrow("at least one");
  expect(() => setup({ platform: "linux", entries: [entries[0]!, entries[0]!] })).toThrow("Unsupported");
  const broken = setup({ platform: "linux", entries: [{ action: "search-tasks", combo: null }] }).rendererPreferences!;
  broken.appShortcuts!.entries[0]!.override = { case: "disabled", value: false };
  expect(() => decodeRendererPreferences(broken)).toThrow("disable");
});

it("offers the language tool setting only when the receiving service supports it and has not opted out", () => {
  const tool = SetupBuiltinTool.LANGUAGE_TOOLS;
  const source = create(SetupSettingsOverridesSchema, { builtinTools: { entries: [{ tool, enabled: true }] } });
  for (const status of ["unavailable", "ready", "keep", "same"] as const) {
    const destination = create(SetupSettingsOverridesSchema, { builtinTools: { entries: status === "unavailable" ? [] :
      [{ tool, productDefaultEnabled: false, ...(status === "ready" ? {} : { enabled: status === "same" }) }] } });
    const preview = createSetupMigrationPlan({ sourceOwner: "origin", source, destination, assertCurrent() {}, readSource: async () => source, submit: vi.fn() });
    expect(preview.groups).toMatchObject([{ id: "builtinTools", fields: [{ label: "settings.languageTools.title", status }] }]);
    expect(Boolean(preview.selectBuiltinTools?.([tool]))).toBe(status === "ready");
  }
});

it("selects only the requested built-in tools and binds the receipt to that selection", async () => {
  const { DOCUMENTS, SSH, COLLABORATION } = SetupBuiltinTool;
  const source = create(SetupSettingsOverridesSchema, { builtinTools: { entries: [DOCUMENTS, SSH, COLLABORATION].map(tool => ({ tool, enabled: false })) } });
  const destination = create(SetupSettingsOverridesSchema, { builtinTools: { entries: [
    { tool: DOCUMENTS, productDefaultEnabled: true },
    { tool: SSH, productDefaultEnabled: true },
    { tool: COLLABORATION, productDefaultEnabled: true, enabled: true }
  ] } });
  const signal = new AbortController().signal;
  const submit = vi.fn(async () => ({ state: "succeeded", appliedFields: 1, retainedFields: 0 } as const));
  const preview = createSetupMigrationPlan({ sourceOwner: "origin", source, destination, assertCurrent() {}, readSource: async () => source, submit });
  expect(preview.groups).toMatchObject([{ id: "builtinTools", fields: [{ status: "ready" }, { status: "ready" }, { status: "keep" }] }]);
  expect(preview.selectBuiltinTools?.([COLLABORATION])).toBeUndefined();
  expect(preview.selectBuiltinTools?.([DOCUMENTS])?.intentDigest).not.toBe(preview.selectBuiltinTools?.([SSH])?.intentDigest);
  const report = vi.fn();
  await expect(preview.apply(["builtinTools"], signal, report, [COLLABORATION])).rejects.toThrow("fresh settings preview");
  await preview.apply(["builtinTools"], signal, report, [DOCUMENTS]);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ mutation: { case: "builtinTools", value: expect.objectContaining({
    entries: [expect.objectContaining({ tool: DOCUMENTS, enabled: false })]
  }) } }), signal, expect.any(Number));
  expect(report).toHaveBeenCalledWith("builtinTools", { state: "succeeded", appliedFields: 1, retainedFields: 0 });
});

it("offers keep-awake only on its receiving Desktop and applies just the reviewed power preference", async () => {
  const source = create(SetupSettingsOverridesSchema, { keepAwake: { ownerDeviceId: "source", enabled: true } });
  const destination = create(SetupSettingsOverridesSchema, { keepAwake: { ownerDeviceId: "local-desktop" } });
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))).toMatchObject([{ id: "keepAwake",
    fields: [{ status: "unavailable", reason: "settings.desktopOnly" }] }]);
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema, { keepAwake: { ownerDeviceId: "local-desktop", enabled: true } })))
    .toMatchObject([{ id: "keepAwake", fields: [{ status: "same" }] }]);
  expect(planSetupGroups(create(SetupSettingsOverridesSchema, { keepAwake: { ownerDeviceId: "source" } }), destination)).toHaveLength(0);
  const submit = vi.fn(async () => ({ state: "succeeded", appliedFields: 1, retainedFields: 0 } as const));
  const later = create(SetupSettingsOverridesSchema, { ...source, mcpServers: create(SetupMcpServersSchema, { entries: [{ mcpServerId: "independent" }] }) });
  const preview = createSetupMigrationPlan({ sourceOwner: "origin", source, destination, assertCurrent() {}, readSource: async () => later, submit });
  const signal = new AbortController().signal;
  await preview.apply(["keepAwake"], signal, vi.fn());
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ mutation: { case: "keepAwake",
    value: expect.objectContaining({ ownerDeviceId: "local-desktop", enabled: true }) } }), signal, expect.any(Number));
});

it("reviews an explicit screenshot target only for a capable Desktop and preserves an existing destination language", async () => {
  const setting = (ownerDeviceId: string, targetLanguage?: string) =>
    create(SetupSettingsOverridesSchema, { screenshotTranslation: { ownerDeviceId, targetLanguage } });
  const source = setting("source", "pt-BR"), destination = setting("receiving");
  expect(hasDesktopSetupSettings(source)).toBe(true);
  for (const ignored of [destination, setting("", "he"), setting("source", "ui"), setting("source", "zz")]) {
    expect(hasDesktopSetupSettings(ignored)).toBe(false);
    expect(planSetupGroups(ignored, destination)).toHaveLength(0);
  }
  for (const unsupported of [create(SetupSettingsOverridesSchema), setting("receiving", "zh"), setting("", "he")]) {
    expect(planSetupGroups(source, unsupported)).toMatchObject([{ id: "screenshotTranslation",
      fields: [{ status: "unavailable", reason: "settings.desktopOnly" }] }]);
  }
  expect(planSetupGroups(source, setting("receiving", "pt-BR"))).toMatchObject([{ fields: [{ status: "same" }] }]);
  expect(planSetupGroups(source, setting("receiving", "pt-PT"))).toMatchObject([{ fields: [{ status: "keep",
    incoming: { screenshotLanguage: "pt-BR" }, local: { screenshotLanguage: "pt-PT" } }] }]);
  const submit = vi.fn(async () => ({ state: "succeeded", appliedFields: 1, retainedFields: 0 } as const));
  const preview = createSetupMigrationPlan({ sourceOwner: "origin", source, destination, assertCurrent() {}, readSource: async () => source, submit });
  expect(preview.groups).toMatchObject([{ id: "screenshotTranslation", fields: [{ status: "ready" }] }]);
  const signal = new AbortController().signal;
  await preview.apply(["screenshotTranslation"], signal, vi.fn());
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ mutation: { case: "screenshotTranslation",
    value: expect.objectContaining({ ownerDeviceId: "receiving", targetLanguage: "pt-BR" }) } }), signal, expect.any(Number));
});

it("keeps credential setup items tied to the exact Backend and account type and retains configured channels", () => {
  const provider = { backendId: "pi", providerId: "public-provider", displayName: "Public provider", kind: ProviderKind.API_KEY };
  const source = create(SetupCredentialHintsSchema, { nativeProviders: [provider], messagingChannels: ["discord", "slack"] });
  const target = create(SetupCredentialHintsSchema, { nativeProviders: [{ ...provider, backendId: "other-pi" },
    { ...provider, kind: ProviderKind.SUBSCRIPTION }], messagingChannels: ["slack"] });
  expect(setupCredentialChecklist(source, target)).toMatchObject({ nativeProviders: [provider], messagingChannels: ["discord"] });
  expect(setupCredentialChecklist(source, source)).toBeUndefined();
  expect(setupCredentialChecklist(source)).toBeUndefined();
});

it("offers the existing permission settings only for source opt-ins that the receiver can configure", () => {
  const source = create(SetupSettingsOverridesSchema, { computerAutomationEnabled: true, androidAutomationEnabled: true, remoteDesktopEnabled: true });
  const receiver = { computerAutomationAvailable: true, androidAutomationAvailable: true, remoteDesktopAvailable: true };
  expect(setupLocalPermissionChecklist(source, receiver)).toEqual(["computerAutomation", "androidAutomation", "remoteDesktop"]);
  expect(setupLocalPermissionChecklist(source, { ...receiver, androidAutomationAvailable: false, remoteDesktopAvailable: false })).toEqual(["computerAutomation"]);
  expect(setupLocalPermissionChecklist(create(SetupSettingsOverridesSchema, { computerAutomationEnabled: false, androidAutomationEnabled: false }), receiver)).toEqual([]);
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))).toEqual([]);
});

it("consumes the original renderer review once and expires a preview even while its source is being rechecked", async () => {
  const source = create(SetupSettingsOverridesSchema, { rendererPreferences: { ownerDeviceId: "source", clientStoreId: crypto.randomUUID(),
    ...encodeRendererPreferences({ theme: "light", locale: "en", composerFollowUpBehavior: "steer", streamFadeEnabled: false }) } });
  const destination = create(SetupSettingsOverridesSchema, { rendererPreferences: { ownerDeviceId: "destination", clientStoreId: crypto.randomUUID(),
    ...encodeRendererPreferences({ locale: "en", composerFollowUpBehavior: "queue" }) } });
  expect(planSetupGroups(source, destination)[0]).toMatchObject({ id: "rendererPreferences", fields: [{ status: "ready" }, { status: "same" },
    { status: "ready", incoming: false }, { status: "keep" }], mutation: { value: { ownerDeviceId: "destination", streamFadeEnabled: false } } });
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))[0]!.fields.every(row => row.status === "unavailable")).toBe(true);
  const signal = new AbortController().signal, now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const submit = vi.fn(async () => ({ state: "succeeded", appliedFields: 2, retainedFields: 0 } as const));
  const plan = (readSource: () => Promise<typeof source>) => createSetupMigrationPlan({ sourceOwner: "origin", source, destination, assertCurrent: () => {}, readSource, submit });
  try {
    const expiresDuringRead = plan(async () => { clock.mockReturnValue(now + 30 * 60_000); return source; });
    await expect(expiresDuringRead.apply(["rendererPreferences"], signal, vi.fn())).rejects.toThrow("expired");
    expect(submit).not.toHaveBeenCalled();
    const fresh = plan(async () => source), progress = vi.fn();
    await fresh.apply(["rendererPreferences"], signal, progress);
    expect(submit).toHaveBeenCalledTimes(1);
    await expect(fresh.apply(["rendererPreferences"], signal, progress)).rejects.toThrow("fresh settings preview");
    expect(progress).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); }
});

it("previews only typed appearance values with an identified target database and binds selected fields to its identity", async () => {
  const sourceId = crypto.randomUUID(), targetId = crypto.randomUUID();
  const source = create(SetupSettingsOverridesSchema, { appearance: { ownerDeviceId: "source", clientStoreId: sourceId,
    uiFamily: "", codeFamily: "file:///private", terminalFamily: "Cascadia Mono", uiSize: 16, codeSize: 19, windowZoom: 1.2 } });
  const destination = create(SetupSettingsOverridesSchema, { appearance: { ownerDeviceId: "destination", clientStoreId: targetId, uiSize: 16, codeSize: 20 } });
  const group = planSetupGroups(source, destination)[0]!;
  expect(group).toMatchObject({ id: "appearance", fields: [{ status: "ready", incoming: "settings.appearance.fontDefault" },
    { status: "unavailable", incoming: "common.unknown" }, { status: "ready" }, { status: "same" }, { status: "keep" },
    { status: "ready", incoming: { text: "120%" } }], mutation: { value: { ownerDeviceId: "destination", clientStoreId: targetId,
      uiFamily: "", terminalFamily: "Cascadia Mono", windowZoom: 1.2 } } });
  expect(JSON.stringify(group)).not.toContain("file:");
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))[0]!.fields.every(row => row.status === "unavailable")).toBe(true);
  const submit = vi.fn(), changed = create(SetupSettingsOverridesSchema, { appearance: { ...source.appearance!, clientStoreId: crypto.randomUUID() } });
  const plan = createSetupMigrationPlan({ sourceOwner: "original source", source, destination, assertCurrent: () => {}, submit, readSource: async () => changed });
  await expect(plan.apply(["appearance"], new AbortController().signal, () => {})).rejects.toThrow("source settings changed");
  expect(submit).not.toHaveBeenCalled();
});

it("previews only native window controls on the receiving platform and never moves a Windows quit choice into a Linux field", () => {
  const source = create(SetupSettingsOverridesSchema, { windowBehavior: { ownerDeviceId: "source", swallowActivationClick: { enabled: false },
    windowsCloseBehavior: { choice: CloseChoice.QUIT } } });
  const windows = create(SetupSettingsOverridesSchema, { windowBehavior: { ownerDeviceId: "windows", swallowActivationClick: {},
    windowsCloseBehavior: { choice: CloseChoice.TRAY } } });
  const linux = create(SetupSettingsOverridesSchema, { windowBehavior: { ownerDeviceId: "linux", linuxCloseBehavior: {} } });
  const mac = create(SetupSettingsOverridesSchema, { windowBehavior: { ownerDeviceId: "mac", swallowActivationClick: {} } });
  expect(planSetupGroups(source, windows)).toMatchObject([{ id: "windowBehavior", fields: [{ status: "ready" }, { status: "keep" }],
    mutation: { value: { ownerDeviceId: "windows", swallowActivationClick: { enabled: false } } } }]);
  expect(planSetupGroups(source, linux)[0]?.fields.map(row => row.status)).toEqual(["unavailable", "unavailable"]);
  expect(planSetupGroups(source, mac)[0]?.fields.map(row => row.status)).toEqual(["ready", "unavailable"]);
  expect(planSetupGroups(mac, windows)).toEqual([]);
  linux.windowBehavior!.linuxCloseBehavior!.choice = CloseChoice.ASK;
  expect(planSetupGroups(linux, windows)[0]?.fields).toMatchObject([{ status: "unavailable", incoming: "desktopClose.ask" }]);
});

it("offers nine explicit native menu settings with exact identities, including explicit empty lists and partial legacy lists", () => {
  const known = "menu-preference:" + "a".repeat(64);
  const source = create(SetupSettingsOverridesSchema, { menubar: { ownerDeviceId: "source", enabled: false, lowAlert: false,
    privacy: true, scope: MenuScope.LOCAL, statusText: MenuStatus.TASK, currency: MenuCurrency.CNY,
    order: { ids: [known], unavailableCount: 2 }, hidden: { unavailableCount: 1 }, shown: {} } });
  const target = create(SetupSettingsOverridesSchema, { menubar: { ownerDeviceId: "target", privacy: true, lowAlert: true } });
  const [group] = planSetupGroups(source, target);
  expect(group?.fields).toHaveLength(9);
  expect(group?.fields.map(row => [row.label, row.status])).toEqual([
    ["common.enabled", "ready"], ["desktopMenuBar.lowAlert", "keep"], ["desktopMenuBar.privacy", "same"], ["desktopMenuBar.statusText", "ready"],
    ["desktopMenuBar.scope", "ready"], ["desktopMenuBar.currency", "ready"], ["desktopMenuBar.order", "ready"],
    ["desktopMenuBar.hidden", "unavailable"], ["desktopMenuBar.shown", "ready"]
  ]);
  expect(group?.fields[6]?.incoming).toEqual({ menuSources: 1, unavailable: 2 });
  expect(group?.mutation).toMatchObject({ case: "menubar", value: { ownerDeviceId: "target", enabled: false, currency: MenuCurrency.CNY,
    shown: { ids: [], unavailableCount: 0 }, order: { ids: [known], unavailableCount: 0 } } });
  for (const key of ["hidden", "lowAlert", "privacy"]) expect(group?.mutation.value).not.toHaveProperty(key);
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))[0]?.fields.every(field => field.status === "unavailable")).toBe(true);
  expect(planSetupGroups(create(SetupSettingsOverridesSchema, { menubar: { ownerDeviceId: "unused" } }), target)).toEqual([]);
});

it("offers only explicit Desktop settings, binds the destination owner, and refuses a changed source Desktop", async () => {
  const source = create(SetupSettingsOverridesSchema, { autoUpdate: { ownerDeviceId: "source", enabled: true },
    updateChannel: { ownerDeviceId: "source", enabled: false } });
  const destination = create(SetupSettingsOverridesSchema, { autoUpdate: { ownerDeviceId: "destination" },
    updateChannel: { ownerDeviceId: "destination", enabled: true } });
  const plan = planSetupGroups(source, destination);
  expect(plan).toMatchObject([{ id: "autoUpdate", fields: [{ status: "ready", incoming: true }],
    mutation: { value: { enabled: true, ownerDeviceId: "destination" } } }, { id: "updateChannel", fields: [{ status: "keep", incoming: false, local: true }] }]);
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema)).map(group => group.fields[0]?.status)).toEqual(["unavailable", "unavailable"]);
  expect(planSetupGroups(destination, source).map(group => group.id)).toEqual(["updateChannel"]);
  const submit = vi.fn();
  const pending = createSetupMigrationPlan({ sourceOwner: "profile", source, destination, assertCurrent: () => {}, submit,
    readSource: async () => create(SetupSettingsOverridesSchema, { updateChannel: source.updateChannel, autoUpdate: { ownerDeviceId: "replacement", enabled: true } }) });
  await expect(pending.apply(["autoUpdate"], new AbortController().signal, () => {})).rejects.toThrow("source settings changed");
  expect(submit).not.toHaveBeenCalled();
});

it("previews sparse catalog patches as one field even before the destination model exists", () => {
  const target = { backendId: "pi", providerId: "supplier", modelId: "future" };
  const settings = (supportsImageInput?: boolean) => create(SetupSettingsOverridesSchema, {
    modelCatalogOverrides: { patches: supportsImageInput === undefined ? [] : [{ target, supportsImageInput }] }
  });
  const source = settings(false);
  expect(planSetupGroups(source, settings())[0]).toMatchObject({ id: "modelCatalogOverrides",
    fields: [{ status: "ready", incoming: { catalogPatches: [{ target, supportsImageInput: false }] } }] });
  expect(planSetupGroups(source, settings(true))[0]?.fields[0]?.status).toBe("keep");
  expect(planSetupGroups(source, source)[0]?.fields[0]?.status).toBe("same");
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))[0]?.fields[0]?.status).toBe("unavailable");
  expect(planSetupGroups(settings(), settings())).toEqual([]);
  const explicitDefault = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { patchesCustomized: true } });
  expect(planSetupGroups(explicitDefault, settings())[0]?.fields[0]?.status).toBe("ready");
  expect(planSetupGroups(source, explicitDefault)[0]?.fields[0]?.status).toBe("keep");
  expect(planSetupGroups(explicitDefault, explicitDefault)[0]?.fields[0]?.status).toBe("same");
});

it("previews each explicit local catalog section independently, preserving empty and unsupported destination sections", () => {
  const source = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { patchesCustomized: true, localModels: { featuredIds: { values: [] } } } });
  const local = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { patchesCustomized: true, supportsLocalModels: true } });
  const plan = () => planSetupGroups(source, local)[0]!;
  expect(plan()).toMatchObject({ fields: [{ status: "same" }, { status: "ready" }],
    mutation: { value: { patchesCustomized: false, localModels: { featuredIds: { values: [] } } } } });
  local.modelCatalogOverrides!.supportsLocalModels = false;
  expect(plan().fields[1]?.status).toBe("unavailable");
  expect(plan().mutation.value).not.toHaveProperty("localModels");
  local.modelCatalogOverrides!.supportsLocalModels = true;
  local.modelCatalogOverrides!.localModelsUnavailable = true;
  expect(plan().fields[1]?.status).toBe("unavailable");
  local.modelCatalogOverrides!.localModelsUnavailable = false;
  local.modelCatalogOverrides!.localModels = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { localModels: {} } }).modelCatalogOverrides!.localModels;
  expect(plan().fields[1]?.status).toBe("keep");
  local.modelCatalogOverrides!.localModels = source.modelCatalogOverrides!.localModels;
  expect(plan().fields[1]?.status).toBe("same");
  local.modelCatalogOverrides!.patchesCustomized = false;
  expect(plan()).toMatchObject({ fields: [{ status: "ready" }, { status: "same" }],
    mutation: { value: { patchesCustomized: true } } });
  expect(plan().mutation.value).not.toHaveProperty("localModels");
});

it("offers complete model packages only to a receiving node that accepts their full section", () => {
  const source = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { patchesCustomized: true, localModels: { additions: {} } } });
  const local = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { supportsLocalModels: true } });
  const plan = () => planSetupGroups(source, local)[0]!;
  expect(plan().fields.map(row => row.status)).toEqual(["ready", "unavailable"]);
  expect(plan().mutation.value).not.toHaveProperty("localModels");
  local.modelCatalogOverrides!.supportsLocalModelPackages = true;
  expect(plan()).toMatchObject({ fields: [{ status: "ready" }, { status: "ready" }], mutation: { value: { localModels: { additions: { entries: [] } } } } });
  source.modelCatalogOverrides!.localModels = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { localModels: {
    patches: { entries: [{ modelId: "small", packages: { gguf: { entries: [] } } }] }
  } } }).modelCatalogOverrides!.localModels;
  expect(plan().fields[1]?.status).toBe("ready");
  local.modelCatalogOverrides!.supportsLocalModelPackages = false;
  expect(plan().fields[1]?.status).toBe("unavailable");
});

it("previews public names separately from local model packages and retains explicit, even empty, local display preferences", () => {
  const source = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { localModels: {}, baseModels: { entries: [{ modelRef: "qwen/qwen3.5-4b", name: "Study model" }] } } });
  const local = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { supportsLocalModels: true, supportsBaseModelDisplay: true } });
  const plan = () => planSetupGroups(source, local)[0]!;
  expect(plan()).toMatchObject({ fields: [{ status: "ready" }, { status: "ready" }], mutation: { value: { localModels: {}, baseModels: { entries: [{ name: "Study model" }] } } } });
  local.modelCatalogOverrides!.supportsBaseModelDisplay = false;
  expect(plan().fields.map(field => field.status)).toEqual(["ready", "unavailable"]);
  expect(plan().mutation.value).not.toHaveProperty("baseModels");
  local.modelCatalogOverrides!.supportsBaseModelDisplay = true;
  local.modelCatalogOverrides!.baseModelsUnavailable = true;
  expect(plan().fields[1]?.status).toBe("unavailable");
  local.modelCatalogOverrides!.baseModelsUnavailable = false;
  const empty = create(SetupSettingsOverridesSchema, { modelCatalogOverrides: { baseModels: {} } }).modelCatalogOverrides!.baseModels!;
  local.modelCatalogOverrides!.baseModels = empty;
  expect(plan().fields[1]?.status).toBe("keep");
  source.modelCatalogOverrides!.baseModels = empty;
  expect(plan().fields[1]?.status).toBe("same");
  local.modelCatalogOverrides!.baseModels = undefined;
  expect(plan().mutation.value).toMatchObject({ baseModels: { entries: [] } });
});

it("previews an explicit silent-stop choice and retains local edits or an unavailable destination", () => {
  const source = create(SetupSettingsOverridesSchema, { silentStopAutoResume: { enabled: false } });
  const local = (enabled?: boolean) => create(SetupSettingsOverridesSchema, { silentStopAutoResume: { enabled } });
  expect(planSetupGroups(source, local())[0]).toMatchObject({ id: "silentStopAutoResume", fields: [{ status: "ready", incoming: false }],
    mutation: { case: "silentStopAutoResume", value: { enabled: false } } });
  expect(planSetupGroups(source, local(true))[0]?.fields[0]?.status).toBe("keep");
  expect(planSetupGroups(source, local(false))[0]?.fields[0]?.status).toBe("same");
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))[0]?.fields[0]?.status).toBe("unavailable");
  expect(planSetupGroups(local(), local())).toEqual([]);
});

it("offers the source Provider order as one display preference, retaining the destination's selected order", () => {
  const document = (ids: string[]) => create(SetupSettingsOverridesSchema, { providerOrder: { entries: ids.map(providerId => ({ backendId: "pi", providerId })) } });
  const incoming = document(["archived-provider", "live-provider"]);
  const preview = (ids: string[]) => planSetupGroups(incoming, document(ids))[0]!;
  expect(preview([])).toMatchObject({ id: "providerOrder", fields: [{ status: "ready", incoming: { text: "pi / archived-provider → pi / live-provider" } }],
    mutation: { case: "providerOrder", value: incoming.providerOrder } });
  expect(preview(["live-provider"]).fields[0]?.status).toBe("keep");
  expect(preview(["archived-provider", "live-provider"]).fields[0]?.status).toBe("same");
  expect(planSetupGroups(document([]), incoming)).toEqual([]);
});

it("previews an explicit unlimited goal limit separately from an inherited or locally chosen limit", () => {
  const source = create(SetupSettingsOverridesSchema, { goal: {
    maximumTurns: {}, tokenBudget: { value: 500n }, noProgressTurnLimit: { value: 3n }
  } });
  const local = create(SetupSettingsOverridesSchema, { goal: { tokenBudget: {}, noProgressTurnLimit: { value: 3n } } });
  const goal = planSetupGroups(source, local)[0]!;
  expect(goal.fields.map(row => [row.status, row.incoming])).toEqual([["ready", "objective.unlimited"], ["keep", 500], ["same", 3]]);
  expect(goal.mutation).toMatchObject({ case: "goal", value: { maximumTurns: {} } });
  expect(goal.mutation.value).not.toHaveProperty("tokenBudget");
});

it("offers the saved Claude Code percentage only to a supported node without a local override", () => {
  const source = create(SetupSettingsOverridesSchema, { compaction: { claudeCodeAutoCompactPct: 90 } });
  const preview = (pct?: number) => planSetupGroups(source, create(SetupSettingsOverridesSchema, { compaction: { claudeCodeAutoCompactPct: pct } }))[0]!;
  expect(preview()).toMatchObject({ id: "compaction", fields: [{ incoming: 90, status: "ready" }],
    mutation: { case: "compaction", value: { claudeCodeAutoCompactPct: 90 } } });
  expect(preview(90).fields[0]?.status).toBe("same");
  expect(preview(80).fields[0]?.status).toBe("keep");
  expect(planSetupGroups(source, create(SetupSettingsOverridesSchema))[0]!.fields[0]?.status).toBe("unavailable");
});

it("keeps local model access fields and the entire local price table while previewing membership on the selected Backend", () => {
  const provider = { backendId: "pi", providerId: "public" }, route = { ...provider, modelId: "chat" };
  const inherited = { agentResource: {}, gitSafety: {}, collaboration: {} };
  const source = create(SetupSettingsOverridesSchema, { ...inherited,
    modelVisibility: { disabledProviders: [provider], disabledModels: [route] },
    modelPriceOverrides: { entries: [{ route, values: { input: 0 }, clearCacheRead: true }] } });
  const local = create(SetupSettingsOverridesSchema, { ...inherited,
    modelVisibility: { disabledProviders: [{ ...provider, providerId: "other" }] }, modelPriceOverrides: {} });
  const catalog = { models: [], subagents: [], auxiliaryRoutes: [], accessProviders: [provider], accessModels: [route],
    priceModels: [{ ...route, backendId: "unrelated" }] };
  const first = planSetupGroups(source, local, catalog);
  expect(first.map(group => [group.id, group.fields.map(field => field.status)])).toEqual([
    ["modelVisibility", ["keep", "ready"]], ["modelPriceOverrides", ["unavailable"]]
  ]);
  expect(first[0]?.mutation).toMatchObject({ case: "modelVisibility", value: { disabledProviders: [], disabledModels: [route] } });
  expect(planSetupGroups(source, local, { ...catalog, priceModels: [route] })[1]?.fields[0]?.status).toBe("ready");
  local.modelPriceOverrides!.entries.push({ ...source.modelPriceOverrides!.entries[0]!, clearCacheRead: false });
  expect(planSetupGroups(source, local, catalog)[1]?.fields[0]?.status).toBe("keep");
  local.partial = true;
  expect(createSetupMigrationPlan({ sourceOwner: "paired", source, destination: local,
    assertCurrent() {}, readSource: async () => source, submit: async () => ({ state: "pending" }) }).partial).toBe(true);
});

it("binds a one-use settings preview to the original source values and keeps explicit local defaults", async () => {
  const source = create(SetupSettingsOverridesSchema, { agentResource: { maxConcurrentCommands: 4, capToolchainThreads: false,
    maxDelegationDepth: 0, processPriority: ManagedProcessPriority.LOW }, gitSafety: {}, collaboration: {} });
  const destination = create(SetupSettingsOverridesSchema, { agentResource: { capToolchainThreads: false,
    maxDelegationDepth: 4, processPriority: ManagedProcessPriority.NORMAL }, gitSafety: {}, collaboration: {} });
  const submit = vi.fn(async () => ({ state: "succeeded", appliedFields: 1, retainedFields: 0 } as const));
  const readSource = vi.fn(async () => source), assertCurrent = vi.fn(), progress = vi.fn(), signal = new AbortController().signal;
  const preview = () => createSetupMigrationPlan({ sourceOwner: "paired-source", source, destination, assertCurrent, readSource, submit });
  const plan = preview();
  expect(plan.groups[0]?.fields.map(row => row.status)).toEqual(["ready", "keep", "same", "keep"]);
  await plan.apply(["agentResource"], signal, progress);
  expect(submit.mock.calls).toHaveLength(1);
  expect(progress).toHaveBeenCalledWith("agentResource", { state: "succeeded", appliedFields: 1, retainedFields: 0 });
  await expect(plan.apply(["agentResource"], signal, progress)).rejects.toThrow("fresh");
  readSource.mockResolvedValueOnce(destination);
  await expect(preview().apply(["agentResource"], signal, progress)).rejects.toThrow("source settings changed");
  readSource.mockImplementationOnce(async () => { assertCurrent.mockImplementationOnce(() => { throw new Error("owner retired"); }); return source; });
  await expect(preview().apply(["agentResource"], signal, progress)).rejects.toThrow("owner retired");
  expect(submit).toHaveBeenCalledTimes(1);
});

it("previews supported recovery switches and binds each memory change to the receiving Backend", () => {
  const native = BackendMemoryKind.NATIVE_AUTO_MEMORY, digest = BackendMemoryKind.COMPACTION_DIGEST;
  const base = { agentResource: {}, gitSafety: {}, collaboration: {} };
  const source = create(SetupSettingsOverridesSchema, { ...base,
    silentEncryptedRetry: { enabled: false }, sessionRuntimeFallback: { enabled: false },
    memory: { makerEnabled: false, codex: { backendId: "source-codex", kind: native, enabled: true },
      pi: { backendId: "pi", kind: digest, enabled: false } }
  });
  const local = create(SetupSettingsOverridesSchema, { ...base, sessionRuntimeFallback: { enabled: false },
    memory: { codex: { backendId: "receiver-codex", kind: native } } });
  const groups = planSetupGroups(source, local);
  expect(groups.map(group => [group.id, group.fields.map(field => field.status)])).toEqual([
    ["silentEncryptedRetry", ["unavailable"]], ["sessionRuntimeFallback", ["same"]], ["memory", ["ready", "unavailable", "ready"]]
  ]);
  expect(groups[2]?.mutation).toMatchObject({ case: "memory", value: { makerEnabled: false,
    codex: { backendId: "receiver-codex", enabled: true } } });
  local.memory!.makerEnabled = true;
  const memory = planSetupGroups(source, local).find(group => group.id === "memory")!;
  expect(memory.fields.map(field => field.status)).toEqual(["keep", "unavailable", "unavailable"]);
  expect(memory.fields[2]?.reason).toBe("settings.memory.nativeBlocked");
});

it("keeps local model selections and offers the source's ordered routes only on eligible destination runtimes", () => {
  const base = { agentResource: {}, gitSafety: {}, collaboration: {} };
  const model = { providerId: "provider", modelId: "first" }, primary = { backendId: "pi", ...model };
  const fallback = { ...primary, modelId: "second" };
  const source = create(SetupSettingsOverridesSchema, { ...base, auxiliaryModels: { values: [primary, fallback] }, subagentModels: {
    claudeBackendId: "source-claude", claudeModel: model, codexBackendId: "source-codex", codexSmartRoutingEnabled: true
  } });
  const local = create(SetupSettingsOverridesSchema, { ...base, auxiliaryModels: {}, subagentModels: {
    claudeBackendId: "local-claude", codexBackendId: "local-codex"
  } });
  const catalog = { models: [{ ...model, backendId: "local-claude" }], auxiliaryRoutes: [fallback, primary], subagents: [
    { backendId: "local-codex", available: false, smartRoutingAvailable: true },
    { backendId: "local-claude", available: true, smartRoutingAvailable: false }
  ] };
  const ready = planSetupGroups(source, local, catalog);
  expect(ready.map(group => group.fields.map(field => field.status))).toEqual([["ready"], ["ready", "ready"]]);
  expect(ready[0]?.mutation).toMatchObject({ case: "auxiliaryModels", value: { values: [primary, fallback] } });
  expect(ready[1]?.mutation).toMatchObject({ case: "subagentModels", value: { claudeBackendId: "local-claude",
    claudeModel: model, codexBackendId: "local-codex", codexSmartRoutingEnabled: true } });
  const protectedRoutes = planSetupGroups(source, local, { ...catalog,
    auxiliaryRoutes: [primary, { ...fallback, nativeAccount: true }],
    subagents: [catalog.subagents[0]!, { ...catalog.subagents[1]!, model: { taskModelGroupId: "local", groupRevision: 7n } }] });
  expect(protectedRoutes.map(group => group.fields.map(field => field.status))).toEqual([["unavailable"], ["keep", "ready"]]);
  expect(protectedRoutes[1]?.mutation).not.toHaveProperty("value.claudeModel");
  local.subagentModels!.codexSmartRoutingEnabled = false;
  expect(planSetupGroups(source, local, { ...catalog, models: [], auxiliaryRoutes: [primary] })
    .map(group => group.fields.map(field => field.status))).toEqual([["unavailable"], ["unavailable", "keep"]]);
  local.auxiliaryModels!.values = [...source.auxiliaryModels!.values].reverse();
  expect(planSetupGroups(source, local, catalog)[0]?.fields[0]?.status).toBe("keep");
});
