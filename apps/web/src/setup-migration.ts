import { create, equals, toBinary, toJsonString } from "@bufbuild/protobuf";
import {
  BrowserAutomationTarget, SetupBrowserBackendSchema, ProviderFastPoliciesSchema, SetupPluginConcurrencySchema,
  PluginEnginePreferencesSchema, SetupPluginEnginesSchema, SetupPluginBindingSchema, type SetupPluginEngines,
  SetupBuiltinTool, SetupBuiltinToolSettingSchema, SetupBuiltinToolSettingsSchema, type SetupBuiltinToolSettings,
  SetupCredentialHintsSchema, type SetupCredentialHints,
  AgentResourceSettingsPatchSchema, ApplySetupSettingsGroupMutationSchema, CollaborationSettingsPatchSchema, GitSafetySettingsPatchSchema,
  BackendMemoryKind, GitSafetyMode, ManagedProcessPriority, ModelKeySchema, ModelRouteRefListSchema, OperationState, ProviderDisplayOrderSchema,
  SetupBackendMemorySettingSchema, SetupCompactionSettingsSchema, SetupGoalSettingsSchema, SetupMemorySettingsSchema, SetupModelPriceOverridesSchema, SetupModelVisibilitySchema,
  SetupBaseModelDisplayEntriesSchema, SetupDesktopToggleSettingSchema, SetupLocalModelCatalogSchema, SetupModelCatalogOverridesSchema, SetupSettingsOverridesSchema, SetupSubagentSettingsSchema, SetupToggleSettingSchema,
  SetupDesktopMenubarSettingSchema, SetupDesktopMenubarSetting_Currency as MenuCurrency, SetupDesktopMenubarSetting_Scope as MenuScope,
  SetupDesktopMenubarSetting_StatusText as MenuStatus, SetupDesktopMenubarSourceListSchema, menubarSetupPatch, menubarSourceLists, type SetupDesktopMenubarSetting,
  SetupDesktopWindowBehaviorSettingSchema, SetupDesktopWindowCloseSetting_Choice as CloseChoice, type SetupDesktopWindowBehaviorSetting,
  SetupDesktopAppearanceSettingSchema, desktopAppearanceFields, isDesktopAppearanceStoreId, isDesktopAppearanceValue, type SetupDesktopAppearanceSetting,
  SetupDesktopScreenshotTranslationSchema, isScreenshotLanguage, type ScreenshotLanguage,
  SetupRendererPreferencesSchema, decodeRendererPreferences, encodeRendererPreferences, rendererPreferenceFields, type RendererPreferenceField, type SetupRendererPreferences,
  type ApplySetupSettingsGroupMutation, type ModelRouteRefList, type Operation, type SetupMemorySettings, type SetupModelPriceEntry,
  type SetupBaseModelDisplayEntries, type SetupCatalogModelPatch, type SetupLocalModelCatalog, type SetupModelPriceOverrides, type SetupModelVisibility, type SetupSettingsOverrides, type SetupSubagentSettings
} from "@joko/contracts";
import type { AuxiliaryTextReference } from "@joko/contracts";
import type { MessageKey } from "./i18n.js";
import type { ConnectionProfile, ModelRouteRefView, SubagentModelSettingsView } from "./model.js";
import { sha256HexSync } from "./web-crypto.js";
import { APP_SHORTCUT_DEFINITIONS, formatAppShortcutCombo, isAppShortcutId, isPartnerShortcutId, normalizeAppShortcutOverrides,
  partnerIdFromShortcut, type AppShortcutOverrideValue } from "./app-shortcuts.js";
import { mergeSetupAppShortcuts } from "./setup-app-shortcuts.js";

type SettingsGroup = Exclude<ApplySetupSettingsGroupMutation["group"], { case: undefined }>;
export type SetupGroupId = SettingsGroup["case"];
export const isDesktopSetupGroupId = (id: SetupGroupId | undefined) => id === "autoUpdate" || id === "updateChannel" || id === "menubar" || id === "windowBehavior" || id === "appearance" || id === "rendererPreferences" || id === "keepAwake" || id === "screenshotTranslation";
export const setupGroupTitles = {
  agentResource: "settings.agentResource.title", collaboration: "settings.collaboration.title", gitSafety: "settings.gitSafety.title",
  silentEncryptedRetry: "settings.silentEncryptedRetry.label", sessionRuntimeFallback: "settings.sessionRuntimeFallback.label",
  silentStopAutoResume: "settings.setupMigration.silentStopAutoResume",
  memory: "settings.memory.title", auxiliaryModels: "settings.auxiliaryText.title", subagentModels: "settings.subagentModels.title",
  modelVisibility: "settings.setupMigration.modelAccess", modelPriceOverrides: "settings.setupMigration.modelPrices",
  modelCatalogOverrides: "settings.setupMigration.modelCatalog",
  autoUpdate: "settings.aboutAutoUpdateLabel", updateChannel: "settings.betaChannel.title", menubar: "desktopMenuBar.title",
  windowBehavior: "settings.setupMigration.windowBehavior", appearance: "settings.appearance",
  rendererPreferences: "settings.setupMigration.rendererPreferences",
  screenshotTranslation: "settings.setupMigration.screenshotTranslation",
  keepAwake: "settings.keepAwake",
  remoteControl: "settings.setupMigration.remoteControl",
  builtinTools: "settings.toolPolicies.title",
  browserBackend: "settings.automationBrowserTarget",
  providerFastPolicy: "settings.providerFastPolicy",
  sharedGlobalSkills: "settings.sharedGlobalSkills.title",
  pluginConcurrency: "settings.setupMigration.pluginConcurrency",
  pluginEngines: "settings.setupMigration.pluginEngines",
  goal: "settings.goalDefaults.title", compaction: "settings.claudeCompaction.title", providerOrder: "settings.providerOrder"
} as const satisfies Record<SetupGroupId, MessageKey>;
export const setupGroupIds = Object.keys(setupGroupTitles) as SetupGroupId[];
type FieldValue = MessageKey | number | boolean | { readonly text: string } | { readonly prices: readonly SetupModelPriceEntry[] }
  | { readonly screenshotLanguage: ScreenshotLanguage }
  | { readonly menuSources: number; readonly unavailable: number }
  | { readonly catalogPatches: readonly SetupCatalogModelPatch[] } | { readonly localCatalog: SetupLocalModelCatalog } | { readonly baseModels: SetupBaseModelDisplayEntries };
export interface SetupFieldPreview {
  readonly label: MessageKey;
  readonly backend?: string;
  readonly builtinTool?: SetupBuiltinTool;
  readonly incoming: FieldValue;
  readonly local?: FieldValue;
  readonly status: "ready" | "same" | "keep" | "unavailable";
  readonly reason?: MessageKey;
}
export interface SetupGroupPreview {
  readonly id: SetupGroupId;
  readonly fields: readonly SetupFieldPreview[];
  readonly mutation: SettingsGroup;
}
type BoundSetupGroup = SetupGroupPreview & { readonly intentDigest: string };
export interface SetupGroupOperation { readonly groupId: SetupGroupId; readonly operationId: string; readonly intentDigest?: string }
export interface ReviewedSetupSshHost {
  readonly host: import("@joko/contracts").SetupSshHost;
  enroll(key: { id: string; expectedFingerprint: string }, submit: boolean, signal: AbortSignal):
    Promise<import("@joko/contracts").SetupSshEnrollment | undefined>;
}
export type SetupLocalPermission = "computerAutomation" | "androidAutomation" | "remoteDesktop";
export type SetupGroupReceipt = { readonly state: "pending" | "failed" | "missing" } |
  { readonly state: "succeeded"; readonly appliedFields: number; readonly retainedFields: number };
export interface SetupMigrationPlan {
  readonly partial: boolean;
  readonly groups: readonly BoundSetupGroup[];
  readonly skills?: import("./setup-skill-migration.js").SetupSkillsPreview;
  readonly extensions?: import("./setup-extension-migration.js").SetupExtensionsPreview;
  readonly gitSources?: import("./setup-extension-git.js").SetupGitPreview;
  readonly mcpServers?: import("./setup-mcp-migration.js").SetupMcpPreview;
  readonly providers?: import("./setup-provider-migration.js").SetupProviderPreview;
  readonly sshHosts?: readonly import("@joko/contracts").SetupSshHost[];
  reviewSshHost?(host: import("@joko/contracts").SetupSshHost, signal: AbortSignal): Promise<void>;
  readonly credentialChecklist?: SetupCredentialHints;
  readonly builtinCredentials?: readonly import("./setup-credential-migration.js").SetupBuiltinCredentialItem[];
  readonly pluginCredentials?: readonly import("./setup-credential-migration.js").SetupPluginCredentialItem[];
  readonly localPermissionChecklist?: readonly SetupLocalPermission[];
  selectBuiltinTools?(tools: readonly SetupBuiltinTool[]): BoundSetupGroup | undefined;
  apply(ids: readonly SetupGroupId[], signal: AbortSignal,
    progress: (id: SetupGroupId, receipt: SetupGroupReceipt | Error) => void,
    builtinTools?: readonly SetupBuiltinTool[]): Promise<void>;
}
export interface SetupMigrationApi {
  readonly owner: string;
  readonly destination: ConnectionProfile;
  readonly sources: readonly ConnectionProfile[];
  readonly skillOperations?: import("./setup-skill-migration.js").SetupSkillOperations;
  readonly extensionOperations?: import("./setup-market-operation.js").SetupMarketOperations<import("./setup-extension-migration.js").SetupExtensionOperation>;
  readonly gitOperations?: import("./setup-market-operation.js").SetupMarketOperations<import("./setup-extension-git.js").SetupGitOperation>;
  readonly mcpOperations?: import("./setup-market-operation.js").SetupMarketOperations<import("./setup-mcp-migration.js").SetupMcpOperation>;
  readonly mcpCredentialReviews?: import("./setup-mcp-migration.js").SetupMcpCredentialReviews;
  readonly providerOperations?: import("./setup-market-operation.js").SetupMarketOperations<import("./setup-provider-migration.js").SetupProviderOperation>;
  readonly providerCredentialReviews?: import("./setup-provider-migration.js").SetupProviderCredentialReviews;
  readonly builtinCredentialReviews?: import("./setup-credential-migration.js").SetupBuiltinCredentialReviews;
  readonly pluginCredentialReviews?: import("./setup-credential-migration.js").SetupPluginCredentialReviews;
  readCredentialImportReceipts?(signal: AbortSignal): Promise<import("./setup-credential-migration.js").SetupCredentialImportReceipts>;
  resumeCredentialImport?(pending: import("./setup-credential-migration.js").PendingSetupCredentialImport, signal: AbortSignal): Promise<void>;
  openSshSettings?(): void;
  openExtensionSetup?(extensionId: string): void;
  openCredentialSettings?(section: "providers" | "messaging"): void;
  openLocalPermissionSettings?(item: SetupLocalPermission): void;
  firstPreview?(signal: AbortSignal, visible: () => boolean): Promise<import("./setup-first-preview.js").FirstSetupPreview | undefined>;
  preview(id: string, signal: AbortSignal, requireSetupItems?: boolean): Promise<SetupMigrationPlan>;
  pending(): Promise<readonly SetupGroupOperation[]>;
  check(original: SetupGroupOperation, signal: AbortSignal): Promise<SetupGroupReceipt>;
  retryDesktop?(original: SetupGroupOperation, signal: AbortSignal): Promise<SetupGroupReceipt>;
}

function previewBuiltinTools(source: SetupBuiltinToolSettings, local?: SetupBuiltinToolSettings): SetupGroupPreview {
  const labels = new Map<SetupBuiltinTool, MessageKey>([
    [SetupBuiltinTool.DOCUMENTS, "settings.setupMigration.builtinDocuments"],
    [SetupBuiltinTool.SSH, "settings.setupMigration.builtinSsh"],
    [SetupBuiltinTool.COLLABORATION, "settings.collaboration.title"],
    [SetupBuiltinTool.LANGUAGE_TOOLS, "settings.languageTools.title"]
  ]);
  const fields: SetupFieldPreview[] = [];
  const value = create(SetupBuiltinToolSettingsSchema);
  for (const { tool, enabled } of source.entries) {
    const label = labels.get(tool);
    if (!label || enabled === undefined) continue;
    const target = local?.entries.find(row => row.tool === tool);
    const current = target?.enabled ?? target?.productDefaultEnabled;
    const status = current === undefined ? "unavailable" : current === enabled ? "same" : target?.enabled !== undefined ? "keep" : "ready";
    fields.push({ label, builtinTool: tool, incoming: enabled, local: current, status });
    if (status === "ready") value.entries.push(create(SetupBuiltinToolSettingSchema, { tool, enabled }));
  }
  return { id: "builtinTools", fields, mutation: { case: "builtinTools", value } };
}

function previewFields<T extends object, K extends keyof T>(source: T | undefined, local: T | undefined, patch: T, fields: readonly {
  readonly key: K; readonly label: MessageKey; readonly display?: (value: T[K]) => MessageKey
}[]) {
  const rows: SetupFieldPreview[] = [];
  for (const { key, label, display } of fields) {
    const incoming = source?.[key], current = local?.[key];
    if (incoming === undefined) continue;
    const show = (value: T[K]) => {
      if (display) return display(value);
      if (typeof value === "boolean" || typeof value === "number") return value;
      throw new Error("The node returned an invalid portable setting.");
    };
    const status = !local ? "unavailable" : current === undefined ? "ready" : current === incoming ? "same" : "keep";
    rows.push({ label, incoming: show(incoming), ...(current === undefined ? {} : { local: show(current) }), status });
    if (status === "ready") patch[key] = incoming;
  }
  return { rows, patch };
}

function togglePreview(label: MessageKey, incoming: boolean, local: boolean | undefined, reason?: MessageKey): SetupFieldPreview {
  if (reason) return { label, incoming, status: "unavailable", reason };
  return { label, incoming, local, status: local === undefined ? "ready" : local === incoming ? "same" : "keep" };
}

function hasMenubarSettings(value: SetupDesktopMenubarSetting | undefined): value is SetupDesktopMenubarSetting {
  return Boolean(value?.ownerDeviceId && [value.enabled, value.privacy, value.lowAlert, value.statusText, value.scope,
    value.currency, value.order, value.hidden, value.shown].some(field => field !== undefined));
}

function hasWindowBehavior(value: SetupDesktopWindowBehaviorSetting | undefined): value is SetupDesktopWindowBehaviorSetting {
  return Boolean(value?.ownerDeviceId && (value.swallowActivationClick?.enabled !== undefined || value.windowsCloseBehavior?.choice !== undefined
    || value.linuxCloseBehavior?.choice !== undefined));
}

export function hasDesktopSetupSettings(source: SetupSettingsOverrides) {
  return source.autoUpdate?.enabled !== undefined || source.updateChannel?.enabled !== undefined
    || source.keepAwake?.enabled === true || source.remoteControl?.enabled === true
    || Boolean(source.screenshotTranslation?.ownerDeviceId && isScreenshotLanguage(source.screenshotTranslation.targetLanguage))
    || hasMenubarSettings(source.menubar) || hasWindowBehavior(source.windowBehavior) || hasAppearance(source.appearance)
    || hasRendererPreferences(source.rendererPreferences);
}

export function setupCredentialChecklist(source?: SetupCredentialHints, target?: SetupCredentialHints): SetupCredentialHints | undefined {
  if (!source || !target) return undefined;
  const nativeProviders = source.nativeProviders.filter(provider => !target.nativeProviders.some(local =>
    local.backendId === provider.backendId && local.providerId === provider.providerId && local.kind === provider.kind));
  const messagingChannels = source.messagingChannels.filter(channel => !target.messagingChannels.includes(channel));
  if (nativeProviders.length || messagingChannels.length) return create(SetupCredentialHintsSchema, { nativeProviders, messagingChannels });
}

export function setupLocalPermissionChecklist(source: SetupSettingsOverrides, receiver: {
  computerAutomationAvailable: boolean;
  androidAutomationAvailable: boolean;
  remoteDesktopAvailable: boolean;
}): readonly SetupLocalPermission[] {
  const items: SetupLocalPermission[] = [];
  if (source.computerAutomationEnabled === true && receiver.computerAutomationAvailable) items.push("computerAutomation");
  if (source.androidAutomationEnabled === true && receiver.androidAutomationAvailable) items.push("androidAutomation");
  if (source.remoteDesktopEnabled === true && receiver.remoteDesktopAvailable) items.push("remoteDesktop");
  return items;
}

function hasRendererPreferences(value?: SetupRendererPreferences): value is SetupRendererPreferences {
  return Boolean(value?.ownerDeviceId && isDesktopAppearanceStoreId(value.clientStoreId)
    && (rendererPreferenceFields.some(key => value[key] !== undefined) || value.appShortcuts?.entries.length));
}

function previewRendererPreferences(source: SetupRendererPreferences, local?: SetupRendererPreferences): SetupGroupPreview {
  const patch = create(SetupRendererPreferencesSchema, { ownerDeviceId: local?.ownerDeviceId ?? "", clientStoreId: local?.clientStoreId ?? "" });
  const labels: Record<RendererPreferenceField, MessageKey> = { theme: "settings.theme", locale: "settings.locale", sessionNotificationsEnabled: "settings.sessionNotifications",
    streamFadeEnabled: "settings.streamFade.label", messageNavRailEnabled: "settings.messageNavRail.label", composerSendShortcut: "settings.sendShortcut",
    composerFollowUpBehavior: "settings.composerFollowUp", webLinkOpenPreference: "settings.linkOpen.web.label" };
  const choices: Record<string, MessageKey> = { system: "settings.system", light: "settings.light", dark: "settings.dark", en: "language.en", "zh-CN": "language.zh-CN",
    enter: "settings.sendShortcutEnter", smart: "settings.sendShortcutSmart", "modifier-enter": "settings.sendShortcutModifierEnter", queue: "composer.followUp", steer: "composer.steer",
    sidebar: "settings.linkOpen.web.sidebar", external: "settings.linkOpen.web.external" };
  const incoming = decodeRendererPreferences(source), current = local && decodeRendererPreferences(local);
  const show = (value: string | boolean): FieldValue => typeof value === "boolean" ? value : choices[value] ?? "common.unknown";
  const fields: SetupFieldPreview[] = [];
  for (const key of rendererPreferenceFields) {
    const value = incoming[key], saved = current?.[key];
    if (value === undefined) continue;
    const status = !current ? "unavailable" : saved === undefined ? "ready" : saved === value ? "same" : "keep";
    fields.push({ label: labels[key], status, incoming: show(value), ...(saved === undefined ? {} : { local: show(saved) }),
      ...(current ? {} : { reason: "settings.setupMigration.reviewThisDesktop" as const }) });
    if (status === "ready") Object.assign(patch, { [key]: source[key] });
  }
  if (incoming.appShortcuts) {
    const shortcuts = incoming.appShortcuts, destination = current?.appShortcuts;
    const saved = destination ? normalizeAppShortcutOverrides(Object.fromEntries(destination.entries.map(item => [item.action, item.combo])), destination.platform) : {};
    const { rows, accepted } = mergeSetupAppShortcuts(shortcuts, destination?.platform, saved);
    const shortcutValue = (combo: AppShortcutOverrideValue): FieldValue => combo === null ? "settings.shortcuts.none"
      : { text: formatAppShortcutCombo(combo, shortcuts.platform) };
    for (const { entry: { action, combo }, status, saved } of rows) {
      const label = isAppShortcutId(action) && !isPartnerShortcutId(action)
        ? { label: APP_SHORTCUT_DEFINITIONS[action].labelKey }
        : { label: "settings.setupMigration.shortcut" as const, backend: isPartnerShortcutId(action) ? partnerIdFromShortcut(action) : action };
      fields.push({ ...label, status, incoming: shortcutValue(combo), ...(saved === undefined ? {} : { local: shortcutValue(saved) }),
        ...(!destination ? { reason: "settings.setupMigration.reviewThisDesktop" as const }
          : destination.platform !== shortcuts.platform ? { reason: "settings.setupMigration.samePlatform" as const }
          : status === "unavailable" ? { reason: "settings.setupMigration.shortcutUnavailable" as const } : {}) });
    }
    if (accepted.length) patch.appShortcuts = encodeRendererPreferences({ appShortcuts: { platform: shortcuts.platform, entries: accepted } }).appShortcuts;
  }
  return { id: "rendererPreferences", fields, mutation: { case: "rendererPreferences", value: patch } };
}

export function rendererPreferenceReview(profile: ConnectionProfile, operationId: string, setting: SetupRendererPreferences) {
  if (!profile.managedLocal || profile.deviceId !== setting.ownerDeviceId) throw new Error("Review these preferences on this Desktop.");
  const scope = [profile.serverId, profile.deviceId, profile.deviceId, profile.id, operationId, "rendererPreferences"];
  return { operationKey: sha256HexSync(new TextEncoder().encode(JSON.stringify(scope))), bodyHash: sha256HexSync(toBinary(SetupRendererPreferencesSchema, setting)) };
}

function hasAppearance(value: SetupDesktopAppearanceSetting | undefined): value is SetupDesktopAppearanceSetting {
  return Boolean(value?.ownerDeviceId && isDesktopAppearanceStoreId(value.clientStoreId) && desktopAppearanceFields.some(key => value[key] !== undefined));
}

function previewAppearance(source: SetupDesktopAppearanceSetting, local: SetupDesktopAppearanceSetting | undefined): SetupGroupPreview {
  const patch = create(SetupDesktopAppearanceSettingSchema, { ownerDeviceId: local?.ownerDeviceId ?? "", clientStoreId: local?.clientStoreId ?? "" });
  const fields: SetupFieldPreview[] = [];
  for (const key of desktopAppearanceFields) {
    const incoming = source[key], current = local?.[key];
    if (incoming === undefined) continue;
    const show = (value: string | number): FieldValue => {
      if (!isDesktopAppearanceValue(key, value)) return "common.unknown";
      if (key === "windowZoom" && typeof value === "number") return { text: Math.round(value * 100) + "%" };
      return typeof value === "number" ? value : value ? { text: value } : "settings.appearance.fontDefault";
    };
    const usable = isDesktopAppearanceValue(key, incoming) && local?.ownerDeviceId && isDesktopAppearanceStoreId(local.clientStoreId);
    const status = !usable ? "unavailable" : current === undefined ? "ready" : current === incoming ? "same" : "keep";
    fields.push({ label: `settings.appearance.${key}`, status, incoming: show(incoming), ...(current === undefined ? {} : { local: show(current) }) });
    if (status === "ready") Object.assign(patch, { [key]: incoming });
  }
  return { id: "appearance", fields, mutation: { case: "appearance", value: patch } };
}

function previewWindowBehavior(source: SetupDesktopWindowBehaviorSetting, local: SetupDesktopWindowBehaviorSetting | undefined): SetupGroupPreview {
  const patch = create(SetupDesktopWindowBehaviorSettingSchema, { ownerDeviceId: local?.ownerDeviceId ?? "" }), fields: SetupFieldPreview[] = [];
  const click = source.swallowActivationClick?.enabled;
  if (click !== undefined) {
    const row = togglePreview("settings.activationClick", click, local?.swallowActivationClick?.enabled,
      local?.ownerDeviceId && local.swallowActivationClick ? undefined : "settings.setupMigration.unavailable");
    fields.push(row);
    if (row.status === "ready") patch.swallowActivationClick = source.swallowActivationClick;
  }
  const names: Partial<Record<CloseChoice, MessageKey>> = { [CloseChoice.ASK]: "desktopClose.ask", [CloseChoice.QUIT]: "desktopClose.quit",
    [CloseChoice.TRAY]: "desktopClose.tray", [CloseChoice.MINIMIZE]: "desktopClose.minimize" };
  for (const [key, label] of [["windowsCloseBehavior", "settings.setupMigration.windowsClose"], ["linuxCloseBehavior", "settings.setupMigration.linuxClose"]] as const) {
    const choice = source[key]?.choice;
    if (choice === undefined) continue;
    const current = local?.[key]?.choice;
    const usable = names[choice] && choice !== (key === "windowsCloseBehavior" ? CloseChoice.MINIMIZE : CloseChoice.TRAY) && local?.ownerDeviceId && local[key];
    const status = !usable ? "unavailable" : current === undefined ? "ready" : current === choice ? "same" : "keep";
    fields.push({ label, status, incoming: names[choice] ?? "common.unknown", ...(current === undefined ? {} : { local: names[current] ?? "common.unknown" }) });
    if (status === "ready") patch[key] = source[key];
  }
  return { id: "windowBehavior", fields, mutation: { case: "windowBehavior", value: patch } };
}

function previewMenubar(source: SetupDesktopMenubarSetting, local: SetupDesktopMenubarSetting | undefined): SetupGroupPreview {
  const patch = create(SetupDesktopMenubarSettingSchema, { ownerDeviceId: local?.ownerDeviceId ?? "" }), fields: SetupFieldPreview[] = [];
  for (const [key, label] of [["enabled", "common.enabled"], ["lowAlert", "desktopMenuBar.lowAlert"], ["privacy", "desktopMenuBar.privacy"]] as const) {
    const incoming = source[key];
    if (incoming === undefined) continue;
    const row = togglePreview(label, incoming, local?.[key], local?.ownerDeviceId ? undefined : "settings.setupMigration.unavailable");
    fields.push(row);
    if (row.status === "ready") patch[key] = incoming;
  }
  const choices: Record<"statusText" | "scope" | "currency", Readonly<Partial<Record<number, FieldValue>>>> = {
    statusText: { [MenuStatus.ICON]: "desktopMenuBar.iconOnly", [MenuStatus.LOWEST]: "desktopMenuBar.lowest", [MenuStatus.TODAY]: "desktopMenuBar.today",
      [MenuStatus.TASK]: "desktopMenuBar.currentTask" },
    scope: { [MenuScope.LOCAL]: "desktopMenuBar.localScope", [MenuScope.ALL]: "desktopMenuBar.allScope" },
    currency: { [MenuCurrency.AUTO]: "settings.auxiliaryText.automatic", [MenuCurrency.USD]: { text: "USD" }, [MenuCurrency.CNY]: { text: "CNY" } }
  };
  for (const [key, label] of [["statusText", "desktopMenuBar.statusText"], ["scope", "desktopMenuBar.scope"], ["currency", "desktopMenuBar.currency"]] as const) {
    const incoming = source[key], current = local?.[key];
    if (incoming === undefined) continue;
    const display = choices[key][incoming];
    const status = !display || !local?.ownerDeviceId ? "unavailable" : current === undefined ? "ready" : incoming === current ? "same" : "keep";
    fields.push({ label, incoming: display ?? "common.unknown", status, ...(current === undefined ? {} : { local: choices[key][current] ?? "common.unknown" }) });
    if (status === "ready") Object.assign(patch, { [key]: incoming });
  }
  const labels = { order: "desktopMenuBar.order", hidden: "desktopMenuBar.hidden", shown: "desktopMenuBar.shown" } as const;
  for (const key of menubarSourceLists) {
    const incoming = source[key], current = local?.[key];
    if (!incoming) continue;
    const resolved = create(SetupDesktopMenubarSourceListSchema, { ids: incoming.ids });
    let usable = Boolean(local?.ownerDeviceId) && (incoming.ids.length > 0 || incoming.unavailableCount === 0);
    if (usable) {
      try { menubarSetupPatch(create(SetupDesktopMenubarSettingSchema, { [key]: resolved })); }
      catch { usable = false; }
    }
    const same = current && !incoming.unavailableCount && !current.unavailableCount && equals(SetupDesktopMenubarSourceListSchema, incoming, current);
    const status = !usable ? "unavailable" : !current ? "ready" : same ? "same" : "keep";
    fields.push({ label: labels[key], incoming: { menuSources: incoming.ids.length, unavailable: incoming.unavailableCount }, status,
      ...(current ? { local: { menuSources: current.ids.length, unavailable: current.unavailableCount } } : {}) });
    if (status === "ready") patch[key] = resolved;
  }
  return { id: "menubar", fields, mutation: { case: "menubar", value: patch } };
}

function previewMemory(source: SetupMemorySettings, local: SetupMemorySettings | undefined): SetupGroupPreview {
  const patch = create(SetupMemorySettingsSchema), fields: SetupFieldPreview[] = [];
  if (source.makerEnabled !== undefined) {
    const row = togglePreview("settings.memory.makerLabel", source.makerEnabled, local?.makerEnabled,
      local ? undefined : "settings.setupMigration.unavailable");
    fields.push(row);
    if (row.status === "ready") patch.makerEnabled = source.makerEnabled;
  }
  const effectiveMaker = local?.makerEnabled ?? patch.makerEnabled ?? true;
  for (const [field, backend] of [["pi", "Pi"], ["codex", "Codex"], ["claudeCode", "Claude Code"]] as const) {
    const incoming = source[field], target = local?.[field];
    if (incoming?.enabled === undefined) continue;
    const reason = !target || incoming.kind !== target.kind ? "settings.setupMigration.unavailable"
      : target.enabled === undefined && target.kind === BackendMemoryKind.NATIVE_AUTO_MEMORY && effectiveMaker ? "settings.memory.nativeBlocked" : undefined;
    const row = togglePreview("settings.memory.backendLabel", incoming.enabled, target?.enabled, reason);
    fields.push({ ...row, backend });
    if (row.status === "ready") patch[field] = create(SetupBackendMemorySettingSchema, {
      backendId: target!.backendId, kind: target!.kind, enabled: incoming.enabled
    });
  }
  return { id: "memory", fields, mutation: { case: "memory", value: patch } };
}

interface DestinationModels {
  readonly models: readonly ModelRouteRefView[];
  readonly auxiliaryRoutes: readonly AuxiliaryTextReference[];
  readonly subagents: readonly Pick<SubagentModelSettingsView, "backendId" | "available" | "smartRoutingAvailable" | "model">[];
  readonly accessProviders?: readonly { readonly backendId: string; readonly providerId: string }[];
  readonly accessModels?: readonly ModelRouteRefView[];
  readonly priceModels?: readonly ModelRouteRefView[];
}

function routeAvailable(routes: readonly ModelRouteRefView[] | undefined, wanted: ModelRouteRefView): boolean {
  return routes?.some(route => route.backendId === wanted.backendId && route.providerId === wanted.providerId && route.modelId === wanted.modelId) === true;
}

function modelField(label: MessageKey, incoming: string, local: string | undefined, same: boolean, available: boolean): SetupFieldPreview {
  const status = local !== undefined ? (same ? "same" : "keep") : available ? "ready" : "unavailable";
  return { label, incoming: { text: incoming }, ...(local === undefined ? {} : { local: { text: local } }), status };
}

function previewPluginEngines(source: SetupPluginEngines, local?: SetupPluginEngines): SetupGroupPreview {
  const fields: SetupFieldPreview[] = [], patch = create(SetupPluginEnginesSchema);
  for (const entry of source.entries) {
    const { binding, engineId, packageRevision, preferences } = entry;
    if (!binding || !preferences) continue;
    const matches = local?.entries.filter(row => row.engineId === engineId && row.packageRevision === packageRevision
      && row.binding && equals(SetupPluginBindingSchema, binding, row.binding));
    const target = binding.sourceDigest && packageRevision && matches?.length === 1 ? matches[0] : undefined;
    const label = [binding.backendId, binding.marketName, binding.packageName, binding.bindingName, engineId].filter(Boolean).join(" / ");
    const next = create(PluginEnginePreferencesSchema);
    const review = (title: MessageKey, incoming: string | true, current: string | true | undefined, offered = true, backend = label) => {
      const status = !target?.receiverToken ? "unavailable" : current !== undefined ? current === incoming ? "same" : "keep"
        : offered ? "ready" : "unavailable";
      fields.push({ label: title, backend, status, incoming: incoming === true ? true : { text: incoming },
        local: typeof current === "string" ? { text: current } : current,
        reason: status === "unavailable" ? "settings.setupMigration.pluginUnavailable" : undefined });
      return status === "ready";
    };
    if (preferences.name && review("settings.pluginEngine.name", preferences.name, target?.preferences?.name)) next.name = preferences.name;
    next.hidden = preferences.hidden && review("settings.setupMigration.engineHidden", true, target?.preferences?.hidden || undefined);
    const suspended = entry.suspended && review("settings.setupMigration.engineSuspended", true, target?.suspended || undefined);
    const disabledModelIds = entry.disabledModelIds.length && review("settings.setupMigration.disabledModels",
      entry.disabledModelIds.join(", "), target?.disabledModelIds.join(", ") || undefined,
      entry.disabledModelIds.every(id => target?.availableModels.some(model => model.modelId === id))) ? entry.disabledModelIds : [];
    for (const choice of preferences.modelEfforts) {
      const saved = target?.preferences?.modelEfforts.find(row => row.modelId === choice.modelId);
      if (review("settings.setupMigration.engineEffort", choice.effort, saved?.effort,
        target?.availableModels.some(row => row.modelId === choice.modelId && row.efforts.includes(choice.effort)) === true,
        label + " / " + choice.modelId)) next.modelEfforts.push(choice);
    }
    if (target && (next.name || next.hidden || next.modelEfforts.length || suspended || disabledModelIds.length)) {
      patch.entries.push({ ...target, preferences: next, suspended, disabledModelIds, availableModels: [] });
    }
  }
  return { id: "pluginEngines", fields, mutation: { case: "pluginEngines", value: patch } };
}

function previewModelVisibility(source: SetupModelVisibility, local: SetupModelVisibility | undefined, catalog?: DestinationModels): SetupGroupPreview {
  const fields: SetupFieldPreview[] = [], patch = create(SetupModelVisibilitySchema);
  const showProviders = (rows: SetupModelVisibility["disabledProviders"]) => rows.map(row => `${row.backendId} / ${row.providerId}`).join(", ");
  const showModels = (rows: SetupModelVisibility["disabledModels"]) => rows.map(row => `${row.backendId} / ${row.providerId} / ${row.modelId}`).join(", ");
  if (source.disabledProviders.length) {
    const row = modelField("settings.setupMigration.disabledProviders", showProviders(source.disabledProviders),
      local?.disabledProviders.length ? showProviders(local.disabledProviders) : undefined,
      JSON.stringify(source.disabledProviders) === JSON.stringify(local?.disabledProviders),
      Boolean(local) && source.disabledProviders.every(wanted => catalog?.accessProviders?.some(
        provider => provider.backendId === wanted.backendId && provider.providerId === wanted.providerId)));
    fields.push(row);
    if (row.status === "ready") patch.disabledProviders = source.disabledProviders;
  }
  if (source.disabledModels.length) {
    const row = modelField("settings.setupMigration.disabledModels", showModels(source.disabledModels),
      local?.disabledModels.length ? showModels(local.disabledModels) : undefined,
      JSON.stringify(source.disabledModels) === JSON.stringify(local?.disabledModels),
      Boolean(local) && source.disabledModels.every(model => routeAvailable(catalog?.accessModels, model)));
    fields.push(row);
    if (row.status === "ready") patch.disabledModels = source.disabledModels;
  }
  return { id: "modelVisibility", fields, mutation: { case: "modelVisibility", value: patch } };
}

function previewModelPrices(source: SetupModelPriceOverrides, local: SetupModelPriceOverrides | undefined, catalog?: DestinationModels): SetupGroupPreview {
  const status = local?.entries.length ? (equals(SetupModelPriceOverridesSchema, source, local) ? "same" : "keep")
    : local && source.entries.every(entry => entry.route && routeAvailable(catalog?.priceModels, entry.route)) ? "ready" : "unavailable";
  return { id: "modelPriceOverrides", fields: [{ label: "settings.setupMigration.priceEntries", incoming: { prices: source.entries }, status,
    ...(local?.entries.length ? { local: { prices: local.entries } } : {}) }], mutation: { case: "modelPriceOverrides", value: source } };
}

function previewAuxiliary(source: ModelRouteRefList, local: ModelRouteRefList | undefined, catalog?: DestinationModels): SetupGroupPreview {
  const portable = catalog?.auxiliaryRoutes.filter(route => !route.nativeAccount && !route.taskModelGroupId);
  const show = (list: ModelRouteRefList) => list.values.map(route => `${route.backendId} / ${route.providerId} / ${route.modelId}`).join(" → ");
  const row = modelField("settings.auxiliaryText.mode", show(source), local?.values.length ? show(local) : undefined,
    local !== undefined && equals(ModelRouteRefListSchema, source, local), Boolean(local) && source.values.every(route => !route.auxiliarySource && routeAvailable(portable, route)));
  return { id: "auxiliaryModels", fields: [row], mutation: { case: "auxiliaryModels", value: source } };
}

function previewSubagents(source: SetupSubagentSettings, local: SetupSubagentSettings | undefined, catalog?: DestinationModels): SetupGroupPreview {
  const patch = create(SetupSubagentSettingsSchema), fields: SetupFieldPreview[] = [];
  if (source.claudeModel) {
    const model = source.claudeModel, current = local?.claudeModel, id = local?.claudeBackendId ?? "";
    const selection = catalog?.subagents.find(row => row.backendId === id)?.model;
    const group = selection && "taskModelGroupId" in selection ? selection.taskModelGroupId : undefined;
    const available = catalog?.subagents.some(row => row.backendId === id && row.available) && routeAvailable(catalog.models, { backendId: id, ...model });
    const row = modelField("settings.subagentModels.default", `${model.providerId} / ${model.modelId}`,
      group ?? (current && `${current.providerId} / ${current.modelId}`), Boolean(current && equals(ModelKeySchema, model, current)), Boolean(available));
    fields.push(row);
    if (row.status === "ready") { patch.claudeBackendId = id; patch.claudeModel = model; }
  }
  if (source.codexSmartRoutingEnabled !== undefined) {
    const incoming = source.codexSmartRoutingEnabled, current = local?.codexSmartRoutingEnabled, id = local?.codexBackendId ?? "";
    const usable = id !== "" && (!incoming || current !== undefined || catalog?.subagents.some(row => row.backendId === id && row.smartRoutingAvailable));
    const row = togglePreview("settings.subagentModels.smartRouting", incoming, current, usable ? undefined : "settings.setupMigration.unavailable");
    fields.push(row);
    if (row.status === "ready") { patch.codexBackendId = id; patch.codexSmartRoutingEnabled = incoming; }
  }
  return { id: "subagentModels", fields, mutation: { case: "subagentModels", value: patch } };
}

export function planSetupGroups(source: SetupSettingsOverrides | undefined, local: SetupSettingsOverrides | undefined, catalog?: DestinationModels): SetupGroupPreview[] {
  if (!source || !local) throw new Error("Both nodes must support portable settings.");
  const agent = previewFields(source.agentResource, local.agentResource, create(AgentResourceSettingsPatchSchema), [
    { key: "maxConcurrentCommands", label: "settings.agentResource.maxConcurrent" },
    { key: "maxDelegationDepth", label: "settings.agentResource.delegationDepth" },
    { key: "capToolchainThreads", label: "settings.agentResource.capThreads" },
    { key: "processPriority", label: "settings.agentResource.priority", display: value => {
      if (value === ManagedProcessPriority.NORMAL) return "settings.agentResource.priorityOptions.normal";
      if (value === ManagedProcessPriority.LOW) return "settings.agentResource.priorityOptions.low";
      if (value === ManagedProcessPriority.LOWEST) return "settings.agentResource.priorityOptions.lowest";
      throw new Error("The node uses an unsupported process priority.");
    } }
  ]);
  const collaboration = previewFields(source.collaboration, local.collaboration, create(CollaborationSettingsPatchSchema), [
    { key: "workerSoftLimit", label: "settings.collaboration.workerSoftLimit" },
    { key: "workerHardLimit", label: "settings.collaboration.workerHardLimit" },
    { key: "workerIdleReleaseMinutes", label: "settings.collaboration.idleRelease" },
    { key: "defaultWorkerPermissionMode", label: "settings.collaboration.defaultWorkerPermission", display: value => {
      if (value === "" || value === undefined) return "settings.collaboration.askByDefault";
      if (value === "ask") return "permission.ask";
      if (value === "acceptEdits") return "permission.edits";
      if (value === "auto") return "permission.auto";
      if (value === "bypassPermissions") return "permission.full";
      throw new Error("The node uses an unsupported default worker permission mode.");
    } }
  ]);
  const git = previewFields(source.gitSafety, local.gitSafety, create(GitSafetySettingsPatchSchema), [
    { key: "mode", label: "settings.gitSafety.modeAria", display: value => {
      if (value === GitSafetyMode.OFF) return "settings.gitSafety.modes.off";
      if (value === GitSafetyMode.EXISTING_GIT) return "settings.gitSafety.modes.existingGit";
      if (value === GitSafetyMode.ALL_PROJECTS) return "settings.gitSafety.modes.allProjects";
      throw new Error("The node uses an unsupported Git safety mode.");
    } }
  ]);
  const groups: SetupGroupPreview[] = [
    { id: "agentResource", fields: agent.rows, mutation: { case: "agentResource", value: agent.patch } },
    { id: "collaboration", fields: collaboration.rows, mutation: { case: "collaboration", value: collaboration.patch } },
    { id: "gitSafety", fields: git.rows, mutation: { case: "gitSafety", value: git.patch } }
  ];
  if (source.browserBackend) {
    const browser = previewFields(source.browserBackend, local.browserBackend, create(SetupBrowserBackendSchema), [
      { key: "automationTarget", label: "settings.automationBrowserTarget", display: value => {
        if (value === BrowserAutomationTarget.EXTERNAL) return "settings.automationExternal";
        if (value === BrowserAutomationTarget.SIDEBAR) return "settings.automationSidebar";
        if (value === BrowserAutomationTarget.USER_BROWSER) return "settings.automationUserBrowser";
        throw new Error("Unsupported browser automation target.");
      } },
      { key: "useRealProfile", label: "settings.automationBrowserUseRealProfile" }
    ]);
    groups.push({ id: "browserBackend", fields: browser.rows, mutation: { case: "browserBackend", value: browser.patch } });
  }
  for (const id of ["silentEncryptedRetry", "sessionRuntimeFallback", "silentStopAutoResume", "sharedGlobalSkills"] as const) {
    const incoming = source[id]?.enabled;
    if (incoming === undefined) continue;
    const row = togglePreview("common.enabled", incoming, local[id]?.enabled, local[id] ? undefined : "settings.setupMigration.unavailable");
    groups.push({ id, fields: [row], mutation: { case: id, value: create(SetupToggleSettingSchema, {
      enabled: row.status === "ready" ? incoming : undefined
    }) } });
  }
  for (const id of ["autoUpdate", "updateChannel"] as const) {
    const incoming = source[id], target = local[id];
    if (!incoming?.ownerDeviceId || incoming.enabled === undefined) continue;
    const row = togglePreview("common.enabled", incoming.enabled, target?.enabled,
      target?.ownerDeviceId ? undefined : "settings.setupMigration.unavailable");
    groups.push({ id, fields: [row], mutation: { case: id, value: create(SetupDesktopToggleSettingSchema, {
      ownerDeviceId: target?.ownerDeviceId ?? "", enabled: row.status === "ready" ? incoming.enabled : undefined
    }) } });
  }
  for (const id of ["keepAwake", "remoteControl"] as const) {
    const incoming = source[id], target = local[id];
    if (!incoming?.ownerDeviceId || incoming.enabled !== true) continue;
    const row = togglePreview("common.enabled", true, target?.enabled === true ? true : undefined,
      target?.ownerDeviceId ? undefined : "settings.desktopOnly");
    groups.push({ id, fields: [row], mutation: { case: id, value: create(SetupDesktopToggleSettingSchema, {
      ownerDeviceId: target?.ownerDeviceId ?? "", enabled: row.status === "ready" ? true : undefined
    }) } });
  }
  const translation = source.screenshotTranslation;
  if (translation?.ownerDeviceId && isScreenshotLanguage(translation.targetLanguage)) {
    const target = local.screenshotTranslation, language = target?.targetLanguage;
    const status = !target?.ownerDeviceId || language !== undefined && !isScreenshotLanguage(language) ? "unavailable"
      : language === undefined ? "ready" : language === translation.targetLanguage ? "same" : "keep";
    groups.push({ id: "screenshotTranslation", fields: [{ label: "settings.setupMigration.targetLanguage", status,
      reason: status === "unavailable" ? "settings.desktopOnly" : undefined, incoming: { screenshotLanguage: translation.targetLanguage },
      local: isScreenshotLanguage(language) ? { screenshotLanguage: language } : undefined }],
      mutation: { case: "screenshotTranslation", value: create(SetupDesktopScreenshotTranslationSchema, {
        ownerDeviceId: target?.ownerDeviceId ?? "", targetLanguage: status === "ready" ? translation.targetLanguage : undefined
      }) } });
  }
  if (hasMenubarSettings(source.menubar)) groups.push(previewMenubar(source.menubar, local.menubar));
  if (hasWindowBehavior(source.windowBehavior)) groups.push(previewWindowBehavior(source.windowBehavior, local.windowBehavior));
  if (hasAppearance(source.appearance)) groups.push(previewAppearance(source.appearance, local.appearance));
  if (hasRendererPreferences(source.rendererPreferences)) groups.push(previewRendererPreferences(source.rendererPreferences, local.rendererPreferences));
  if (source.memory) groups.push(previewMemory(source.memory, local.memory));
  if (source.auxiliaryModels?.values.length) groups.push(previewAuxiliary(source.auxiliaryModels, local.auxiliaryModels, catalog));
  if (source.subagentModels) groups.push(previewSubagents(source.subagentModels, local.subagentModels, catalog));
  if (source.pluginEngines?.entries.length) groups.push(previewPluginEngines(source.pluginEngines, local.pluginEngines));
  if (source.pluginConcurrency) {
    const fields: SetupFieldPreview[] = [];
    const patch = create(SetupPluginConcurrencySchema);
    for (const entry of source.pluginConcurrency.entries) {
      if (!entry.binding || entry.limit === undefined) continue;
      const { backendId, packageName, marketName, bindingName, sourceDigest } = entry.binding;
      const matches = local.pluginConcurrency?.entries.filter(({ binding }) => binding && binding.backendId === backendId
        && binding.packageName === packageName && binding.marketName === marketName && binding.bindingName === bindingName
        && binding.sourceDigest === sourceDigest);
      const target = matches?.length === 1 ? matches[0] : undefined;
      const status = !target?.receiverToken || !sourceDigest || entry.limit < 1n || !Number.isSafeInteger(Number(entry.limit)) ? "unavailable"
        : target.limit === undefined ? "ready" : target.limit === entry.limit ? "same" : "keep";
      fields.push({ label: "extensions.tasks.inferenceLimit", backend: [backendId, marketName, packageName, bindingName].filter(Boolean).join(" / "),
        status, incoming: Number(entry.limit), local: target?.limit === undefined ? undefined : Number(target.limit),
        reason: status === "unavailable" ? "settings.setupMigration.pluginUnavailable" : undefined });
      if (status === "ready" && target) patch.entries.push({ ...target, limit: entry.limit });
    }
    if (fields.length) groups.push({ id: "pluginConcurrency", fields, mutation: { case: "pluginConcurrency", value: patch } });
  }
  if (source.providerFastPolicy) {
    const fields: SetupFieldPreview[] = [];
    const patch = create(ProviderFastPoliciesSchema);
    for (const entry of source.providerFastPolicy.entries) {
      if (entry.allowFast === undefined) continue;
      const target = local.providerFastPolicy?.entries.find(row => row.backendId === entry.backendId && row.providerId === entry.providerId);
      const row = togglePreview("settings.allowProviderFast", entry.allowFast, target?.allowFast, target ? undefined : "settings.setupMigration.unavailable");
      fields.push({ ...row, backend: `${entry.backendId} / ${entry.providerId}` });
      if (row.status === "ready") patch.entries.push(entry);
    }
    if (fields.length) groups.push({ id: "providerFastPolicy", fields, mutation: { case: "providerFastPolicy", value: patch } });
  }
  if (source.modelVisibility) groups.push(previewModelVisibility(source.modelVisibility, local.modelVisibility, catalog));
  if (source.modelCatalogOverrides) {
    const incoming = source.modelCatalogOverrides, current = local.modelCatalogOverrides;
    const fields: SetupFieldPreview[] = [], patch = create(SetupModelCatalogOverridesSchema);
    if (incoming.patches.length || incoming.patchesCustomized) {
      const entries = (rows: typeof incoming.patches) => rows.map(({ target, supportsImageInput }) =>
        JSON.stringify([target?.backendId, target?.providerId, target?.modelId, supportsImageInput])).sort();
      const valid = incoming.patches.every(row => row.target && row.supportsImageInput !== undefined);
      const customized = current && (current.patches.length > 0 || current.patchesCustomized);
      const status = !current || !valid ? "unavailable" : !customized ? "ready"
        : JSON.stringify(entries(incoming.patches)) === JSON.stringify(entries(current.patches)) ? "same" : "keep";
      fields.push({ label: "settings.modelAdvanced.imageInput", status,
        incoming: { catalogPatches: incoming.patches }, ...(customized ? { local: { catalogPatches: current.patches } } : {}) });
      if (status === "ready") { patch.patches = incoming.patches; patch.patchesCustomized = incoming.patchesCustomized; }
    }
    if (incoming.localModels) {
      const needsPackages = incoming.localModels.additions !== undefined || incoming.localModels.patches?.entries.some(row => row.packages !== undefined);
      const status = !current?.supportsLocalModels || current.localModelsUnavailable || needsPackages && !current.supportsLocalModelPackages ? "unavailable" : !current.localModels ? "ready"
        : equals(SetupLocalModelCatalogSchema, incoming.localModels, current.localModels) ? "same" : "keep";
      fields.push({ label: "settings.setupMigration.localModelCatalog", status, incoming: { localCatalog: incoming.localModels },
        ...(current?.localModels ? { local: { localCatalog: current.localModels } } : {}) });
      if (status === "ready") patch.localModels = incoming.localModels;
    }
    if (incoming.baseModels) {
      const status = !current?.supportsBaseModelDisplay || current.baseModelsUnavailable ? "unavailable" : !current.baseModels ? "ready"
        : equals(SetupBaseModelDisplayEntriesSchema, incoming.baseModels, current.baseModels) ? "same" : "keep";
      fields.push({ label: "settings.setupMigration.publicModelDisplay", status, incoming: { baseModels: incoming.baseModels },
        ...(current?.baseModels ? { local: { baseModels: current.baseModels } } : {}) });
      if (status === "ready") patch.baseModels = incoming.baseModels;
    }
    if (fields.length) groups.push({ id: "modelCatalogOverrides", fields, mutation: { case: "modelCatalogOverrides", value: patch } });
  }
  if (source.providerOrder?.entries.length) {
    const incoming = source.providerOrder, current = local.providerOrder;
    const show = (order: typeof incoming) => order.entries.map(route => `${route.backendId} / ${route.providerId}`).join(" → ");
    const row = modelField("settings.providerOrder", show(incoming), current?.entries.length ? show(current) : undefined,
      Boolean(current && equals(ProviderDisplayOrderSchema, incoming, current)), Boolean(current));
    groups.push({ id: "providerOrder", fields: [row], mutation: { case: "providerOrder", value: incoming } });
  }
  if (source.modelPriceOverrides?.entries.length) groups.push(previewModelPrices(source.modelPriceOverrides, local.modelPriceOverrides, catalog));
  if (source.builtinTools?.entries.length) groups.push(previewBuiltinTools(source.builtinTools, local.builtinTools));
  if (source.goal) {
    const patch = create(SetupGoalSettingsSchema), fields: SetupFieldPreview[] = [];
    for (const [field, label] of [["maximumTurns", "objective.maximumTurns"], ["tokenBudget", "objective.tokenBudget"],
      ["noProgressTurnLimit", "objective.noProgressTurnLimit"]] as const) {
      const incoming = source.goal[field], current = local.goal?.[field];
      if (!incoming) continue;
      const show = (value?: bigint) => value === undefined ? "objective.unlimited" as const : Number(value);
      const status = !local.goal ? "unavailable" : !current ? "ready" : current.value === incoming.value ? "same" : "keep";
      fields.push({ label, incoming: show(incoming.value), ...(current ? { local: show(current.value) } : {}), status });
      if (status === "ready") patch[field] = incoming;
    }
    groups.push({ id: "goal", fields, mutation: { case: "goal", value: patch } });
  }
  if (source.compaction) {
    const { rows, patch } = previewFields(source.compaction, local.compaction, create(SetupCompactionSettingsSchema), [
      { key: "claudeCodeAutoCompactPct", label: "settings.claudeCompaction.threshold" }
    ]);
    groups.push({ id: "compaction", fields: rows, mutation: { case: "compaction", value: patch } });
  }
  return groups.filter(group => group.fields.length > 0);
}

export function setupGroupReceipt(connectionId: string, original: SetupGroupOperation, operation: Operation | undefined): SetupGroupReceipt {
  const payload = operation?.mutation?.payload;
  if (!operation || operation.operationId !== original.operationId || operation.connectionId !== connectionId
    || payload?.case !== "applySetupSettingsGroup" || payload.value.group.case !== original.groupId) {
    throw new Error("The settings receipt does not match the original connection and group.");
  }
  if ([OperationState.CONFLICT, OperationState.FAILED, OperationState.CANCELLED].includes(operation.state)) return { state: "failed" };
  if (operation.state !== OperationState.SUCCEEDED) return { state: "pending" };
  const result = operation.result?.payload;
  if (result?.case !== "setupSettingsGroup") throw new Error("The node did not confirm the settings result.");
  return { state: "succeeded", appliedFields: result.value.appliedFields, retainedFields: result.value.retainedFields };
}

export function createSetupMigrationPlan(options: {
  sourceOwner: string; source: SetupSettingsOverrides; destination: SetupSettingsOverrides | undefined;
  destinationModels?: DestinationModels;
  assertCurrent: () => void;
  readSource: (signal: AbortSignal) => Promise<SetupSettingsOverrides>;
  submit: (group: BoundSetupGroup, signal: AbortSignal, expiresAt: number) => Promise<SetupGroupReceipt>;
}): SetupMigrationPlan {
  function bind(group: SetupGroupPreview): BoundSetupGroup {
    const mutation = create(ApplySetupSettingsGroupMutationSchema, { group: group.mutation });
    const intent = JSON.stringify([options.sourceOwner, toJsonString(ApplySetupSettingsGroupMutationSchema, mutation)]);
    return { ...group, intentDigest: sha256HexSync(new TextEncoder().encode(intent)) };
  }
  const groups = planSetupGroups(options.source, options.destination, options.destinationModels).map(bind);
  function selectBuiltinTools(tools: readonly SetupBuiltinTool[]): BoundSetupGroup | undefined {
    const group = groups.find(group => group.id === "builtinTools");
    if (group?.mutation.case !== "builtinTools" || !tools.length) return undefined;
    const entries = group.mutation.value.entries.filter(entry => tools.includes(entry.tool));
    if (entries.length !== tools.length) return undefined;
    return bind({ ...group, mutation: { case: "builtinTools", value: create(SetupBuiltinToolSettingsSchema, { entries }) } });
  }
  const expiresAt = Date.now() + 30 * 60_000;
  let used = false;
  return { groups, selectBuiltinTools, partial: options.source.partial || Boolean(options.destination?.partial), async apply(ids, signal, progress, builtinTools) {
    function current() {
      signal.throwIfAborted(); options.assertCurrent();
      if (Date.now() >= expiresAt) throw new Error("The settings preview expired. Preview the source again.");
    }
    current();
    const selected = groups.flatMap(group => {
      if (!ids.includes(group.id) || !group.fields.some(field => field.status === "ready")) return [];
      if (group.id !== "builtinTools" || builtinTools === undefined) return [group];
      const selectedTools = selectBuiltinTools(builtinTools);
      return selectedTools ? [selectedTools] : [];
    });
    if (used || !selected.length || selected.length !== ids.length) throw new Error("Choose groups from a fresh settings preview.");
    used = true;
    const fresh = await options.readSource(signal);
    current();
    const groupsOnly = (snapshot: SetupSettingsOverrides) => ({ ...snapshot, customProviders: undefined, mcpServers: undefined,
      sshHosts: undefined, credentialHints: undefined });
    if (!equals(SetupSettingsOverridesSchema, groupsOnly(options.source), groupsOnly(fresh))) {
      throw new Error("The source settings changed. Preview them again.");
    }
    for (const group of selected) {
      current();
      try { const receipt = await options.submit(group, signal, expiresAt); current(); progress(group.id, receipt); }
      catch (error) { current(); progress(group.id, error instanceof Error ? error : new Error("Could not confirm the settings operation.")); }
    }
  } };
}
