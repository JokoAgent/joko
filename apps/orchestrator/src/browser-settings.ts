import { create } from "@bufbuild/protobuf";
import {
  BrowserAutomationTarget,
  BrowserBackendFailureReason,
  BrowserBackendHealthSchema,
  BrowserBackendStatus,
  BrowserSettingsSchema,
  BrowserSettingsPatchSchema,
  BrowserTargetSettingsSchema,
  SetupBrowserBackendSchema,
  type SetupBrowserBackend,
  CapabilitySupport,
  type BrowserSettings,
  type BrowserSettingsPatch,
  type BrowserTargetSettings
} from "@joko/contracts";
import type { OperationalStore, SettingRecord, StoredTarget } from "@joko/store";
import type { NativeHostConflict } from "./browser-extension/page-control.js";

import { fromProtoDuration, toProtoDuration, toProtoEntityVersion } from "./proto-mapper.js";

const SERVICE_SCOPE_TYPE = "service" as const;
const TARGET_SCOPE_TYPE = "target" as const;
const DEFAULT_SCOPE_ID = "orchestrator";
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MAX_PROFILE_NAME_CODE_POINTS = 128;

export const MIN_BROWSER_TAKEOVER_TIMEOUT_MS = 1_000;
export const MAX_BROWSER_TAKEOVER_TIMEOUT_MS = 24 * 60 * 60_000;

export type BrowserAutomationMode = "sidebar" | "external" | "user-browser";

export interface BrowserRuntimeSettings {
  readonly browserProviderId: string;
  /** Product default used only when a Target has no explicit activation row. */
  readonly enabled: boolean;
  readonly profileDisplayName: string;
  readonly takeoverTimeoutMs: number;
  readonly allowUploads: boolean;
  readonly allowDownloads: boolean;
  readonly automationTarget: BrowserAutomationMode;
  readonly useRealProfile?: boolean;
  readonly pageControlKey?: string;
}

export interface BrowserSettingsTransition {
  readonly targetId?: string;
  readonly previous: BrowserRuntimeSettings;
  readonly next: BrowserRuntimeSettings;
  readonly assertCurrent?: () => void;
}

export interface BrowserSettingsHooks {
  /** Ensure the Provider is available, then publish a new Target-scoped runtime policy. */
  start(transition: BrowserSettingsTransition): void | Promise<void>;
  /** Publish a disabled policy without stopping grants held by live Sessions. */
  stop(transition: BrowserSettingsTransition): void | Promise<void>;
  /** Reconfigure service-level Browser placement. */
  refresh(transition: BrowserSettingsTransition): void | (() => Promise<void>) | Promise<void | (() => Promise<void>)>;
}

export interface BrowserSettingsControllerOptions {
  readonly store: OperationalStore;
  readonly defaults: BrowserRuntimeSettings;
  readonly hooks: BrowserSettingsHooks;
  readonly scopeId?: string;
  readonly now?: () => number;
  readonly detectedBrowser?: string;
  readonly pageControlPlugins?: () => ReadonlyArray<{ key: string; extensionId: string; name: string; version: string }>;
}

export type BrowserBackendHealthFailureReason =
  | "disposing"
  | "hostUnavailable"
  | "startFailed"
  | "statusFailed"
  | "recoveryFailed"
  | "extensionDisconnected"
  | "extensionPairingRequired"
  | "pluginMissing"
  | "browserMissing"
  | "pluginUpdating"
  | "nativeBindingUnavailable"
  | "nativeHostInUse"
  | "pluginSelectionRequired";

export interface BrowserBackendHealthState {
  readonly active: boolean;
  readonly status: "ready" | "recovering" | "disconnected" | "unavailable" | "error";
  readonly canRecover: boolean;
  readonly reason?: BrowserBackendHealthFailureReason;
  readonly nativeHostConflict?: NativeHostConflict;
}

interface StoredBrowserServiceSettings {
  readonly format: 1;
  readonly selected?: readonly BackendField[];
  readonly browserProviderId: string;
  readonly profileDisplayName: string;
  readonly takeoverTimeoutMs: number;
  readonly allowUploads: boolean;
  readonly allowDownloads: boolean;
  readonly automationTarget: BrowserAutomationMode;
  readonly useRealProfile: boolean;
  readonly pageControlKey?: string;
}
type BackendField = "automationTarget" | "useRealProfile";
const backendFields = ["automationTarget", "useRealProfile"] as const;

interface StoredBrowserTargetSettings {
  readonly format: 1;
  readonly browserProviderId: string;
  readonly enabled: boolean;
}

export type BrowserSettingsEffect = "start" | "stop" | "refresh";

export class BrowserSettingsValidationError extends Error {
  readonly code = "BROWSER_SETTINGS_INVALID";

  constructor(readonly field: string, message: string) {
    super(message);
    this.name = "BrowserSettingsValidationError";
  }
}

export class BrowserSettingsEffectError extends Error {
  readonly code = "BROWSER_SETTINGS_EFFECT_FAILED";

  constructor(readonly effect: BrowserSettingsEffect, options: ErrorOptions) {
    super(`Browser ${effect} failed; settings were not changed.`, options);
    this.name = "BrowserSettingsEffectError";
  }
}

/**
 * Owns service Browser configuration and project-scoped activation separately.
 * A Target toggle publishes a new Pi generation before the target row commits;
 * existing runtimes retain their immutable bridge grant and keep working.
 */
export class BrowserSettingsController {
  readonly #store: OperationalStore;
  readonly #hooks: BrowserSettingsHooks;
  readonly #scopeId: string;
  readonly #serviceSettingKey: string;
  readonly #targetSettingKey: string;
  readonly #providerId: string;
  readonly #defaultEnabled: boolean;
  readonly #defaults: BrowserRuntimeSettings;
  readonly #now: () => number;
  readonly #detectedBrowser: string;
  readonly #pageControlPlugins: NonNullable<BrowserSettingsControllerOptions["pageControlPlugins"]>;
  #backendHealth: BrowserBackendHealthState = { active: false, status: "disconnected", canRecover: true };
  #tail: Promise<void> = Promise.resolve();

  constructor(options: BrowserSettingsControllerOptions) {
    this.#store = options.store;
    this.#hooks = options.hooks;
    this.#pageControlPlugins = options.pageControlPlugins ?? (() => []);
    this.#scopeId = nonBlankScopeId(options.scopeId ?? DEFAULT_SCOPE_ID);
    this.#now = options.now ?? Date.now;
    this.#detectedBrowser = options.detectedBrowser?.trim() ?? "";
    const defaults = validateRuntimeSettings(options.defaults);
    this.#defaults = defaults;
    this.#providerId = defaults.browserProviderId;
    this.#defaultEnabled = defaults.enabled;
    this.#serviceSettingKey = `settings.browser.${this.#providerId}`;
    this.#targetSettingKey = `${this.#serviceSettingKey}.enabled`;

    const stored = this.#store.findSetting<unknown>(SERVICE_SCOPE_TYPE, this.#scopeId, this.#serviceSettingKey);
    if (stored === undefined) {
      this.#store.setSetting(SERVICE_SCOPE_TYPE, this.#scopeId, this.#serviceSettingKey, { ...encodeServiceSettings(defaults), selected: [] }, this.#now());
    } else {
      decodeServiceSettings(stored.value, this.#providerId);
    }

    for (const target of this.#store.listTargets()) {
      const activation = this.#store.findSetting<unknown>(TARGET_SCOPE_TYPE, target.descriptor.id, this.#targetSettingKey);
      if (activation !== undefined) decodeTargetSettings(activation.value, this.#providerId);
    }
  }

  snapshot(): BrowserSettings {
    const service = this.#serviceRecord();
    const value = decodeServiceSettings(service.value, this.#providerId);
    return create(BrowserSettingsSchema, {
      browserProviderId: value.browserProviderId,
      profileDisplayName: value.profileDisplayName,
      takeoverTimeout: toProtoDuration(value.takeoverTimeoutMs),
      allowUploads: value.allowUploads,
      allowDownloads: value.allowDownloads,
      automationTarget: toProtoAutomationTarget(value.automationTarget),
      useRealProfile: value.useRealProfile,
      pageControlKey: value.pageControlKey ?? "",
      pageControlPlugins: [...this.#pageControlPlugins()],
      support: CapabilitySupport.SUPPORTED,
      supportReason: "",
      detectedBrowser: this.#detectedBrowser,
      targetSettings: this.#store.listTargets().map((target) => this.#targetSnapshot(target)),
      backendHealth: create(BrowserBackendHealthSchema, {
        active: this.#backendHealth.active,
        status: toProtoBackendStatus(this.#backendHealth.status),
        canRecover: this.#backendHealth.canRecover,
        reason: toProtoBackendFailureReason(this.#backendHealth.reason),
        nativeHostConflict: this.#backendHealth.nativeHostConflict
      }),
      version: toProtoEntityVersion(service.revision, 0, service.updatedAt)
    });
  }

  #enqueue<T>(change: () => Promise<T>): Promise<T> {
    const task = this.#tail.then(change);
    this.#tail = task.then(() => undefined, () => undefined);
    return task;
  }

  apply(patch: BrowserSettingsPatch, assertCurrent?: () => void): Promise<BrowserSettings> {
    return this.#enqueue(async () => {
      await this.#apply(patch, assertCurrent, persist => this.#store.transaction(persist));
      return this.snapshot();
    });
  }

  #selected(value: StoredBrowserServiceSettings): readonly BackendField[] {
    return value.selected ?? backendFields.filter(key => value[key] !== this.#defaults[key]);
  }

  portable(): SetupBrowserBackend {
    const value = this.#serviceSettings(), selected = this.#selected(value);
    return create(SetupBrowserBackendSchema, {
      automationTarget: selected.includes("automationTarget") ? toProtoAutomationTarget(value.automationTarget) : undefined,
      useRealProfile: selected.includes("useRealProfile") ? value.useRealProfile : undefined
    });
  }

  // Serialize with regular settings changes. The Operation owner commits both the
  // reviewed service row and the counted result in its final Store transaction.
  applySetup<T>(incoming: SetupBrowserBackend, assertCurrent: () => void,
    finish: (counts: { appliedFields: number; retainedFields: number }, persist: (store: OperationalStore) => void) => T,
    assertIdle: () => void): Promise<T> {
    return this.#enqueue(async () => {
      assertCurrent();
      const current = this.portable(), fields = backendFields.filter(key => incoming[key] !== undefined);
      if (!fields.length) throw new BrowserSettingsValidationError("browser_backend", "Choose a browser preference.");
      if (incoming.automationTarget !== undefined) fromProtoAutomationTarget(incoming.automationTarget, "browser_backend.automation_target");
      const patch = create(BrowserSettingsPatchSchema, { browserProviderId: this.#providerId });
      let appliedFields = 0;
      for (const key of fields) {
        if (current[key] !== undefined) continue;
        Object.assign(patch, { [key]: incoming[key] });
        appliedFields++;
      }
      const switching = patch.automationTarget !== undefined && patch.automationTarget !== toProtoAutomationTarget(this.automationTarget())
        || patch.useRealProfile !== undefined && patch.useRealProfile !== this.useRealProfile();
      const check = () => { assertCurrent(); if (switching) assertIdle(); };
      return this.#apply(patch, check, persist => finish({ appliedFields, retainedFields: fields.length - appliedFields }, persist));
    });
  }

  async setAutomationTarget(target: BrowserAutomationMode, assertCurrent?: () => void): Promise<BrowserAutomationMode> {
    await this.apply(create(BrowserSettingsPatchSchema, { browserProviderId: this.#providerId, automationTarget: toProtoAutomationTarget(target) }), assertCurrent);
    return this.automationTarget();
  }

  async setUseRealProfile(enabled: boolean, assertCurrent?: () => void): Promise<boolean> {
    await this.apply(create(BrowserSettingsPatchSchema, { browserProviderId: this.#providerId, useRealProfile: enabled }), assertCurrent);
    return this.useRealProfile();
  }

  enabled(targetId: string): boolean {
    return this.#targetValue(this.#requireTarget(targetId)).enabled;
  }

  anyTargetEnabled(): boolean {
    return this.#store.listTargets().some((target) => this.#targetValue(target).enabled);
  }

  backendHealth(): BrowserBackendHealthState { return { ...this.#backendHealth }; }

  setBackendHealth(health: BrowserBackendHealthState): void {
    this.#backendHealth = validateBackendHealth(health);
  }

  profileDisplayName(): string { return this.#serviceSettings().profileDisplayName; }
  automationTarget(): BrowserAutomationMode { return this.#serviceSettings().automationTarget; }
  pageControlKey(): string { return this.#serviceSettings().pageControlKey ?? ""; }
  useRealProfile(): boolean { return this.#serviceSettings().useRealProfile; }
  takeoverTimeout(): number { return this.#serviceSettings().takeoverTimeoutMs; }
  uploadAllowed(): boolean { return this.#serviceSettings().allowUploads; }
  downloadAllowed(): boolean { return this.#serviceSettings().allowDownloads; }

  async #apply<T>(patch: BrowserSettingsPatch, assertCurrent: (() => void) | undefined,
    finish: (persist: (store: OperationalStore) => void) => T): Promise<T> {
    assertCurrent?.();
    if (patch === null || typeof patch !== "object") throw new BrowserSettingsValidationError("patch", "Browser settings patch is required.");
    const providerId = validateProviderId(patch.browserProviderId, "patch.browser_provider_id");
    if (providerId !== this.#providerId) {
      throw new BrowserSettingsValidationError("patch.browser_provider_id", "Browser settings target a different Provider.");
    }

    const serviceRecord = this.#serviceRecord();
    const previousService = decodeServiceSettings(serviceRecord.value, this.#providerId);
    const requestedKey = patch.pageControlKey;
    const requireSelection = () => {
      if (requestedKey !== undefined && requestedKey !== "" && !this.#pageControlPlugins().some(plugin => plugin.key === requestedKey)) {
        throw new BrowserSettingsValidationError("patch.page_control_key", "The selected browser plugin installation is no longer authorized.");
      }
    };
    requireSelection();
    const nextService = validateServiceSettings({
      ...previousService,
      ...(requestedKey === undefined ? {} : { pageControlKey: requestedKey }),
      ...(patch.profileDisplayName === undefined ? {} : { profileDisplayName: validateProfileDisplayName(patch.profileDisplayName, "patch.profile_display_name") }),
      ...(patch.takeoverTimeout === undefined ? {} : { takeoverTimeoutMs: validateTakeoverTimeout(patch.takeoverTimeout) }),
      ...(patch.allowUploads === undefined ? {} : { allowUploads: strictBoolean(patch.allowUploads, "patch.allow_uploads") }),
      ...(patch.allowDownloads === undefined ? {} : { allowDownloads: strictBoolean(patch.allowDownloads, "patch.allow_downloads") }),
      ...(patch.automationTarget === undefined ? {} : { automationTarget: fromProtoAutomationTarget(patch.automationTarget, "patch.automation_target") }),
      ...(patch.useRealProfile === undefined ? {} : { useRealProfile: strictBoolean(patch.useRealProfile, "patch.use_real_profile") })
    });
    const target = patch.enabled === undefined ? undefined : this.#requireTarget(patch.targetId);
    const previousEnabled = target === undefined ? this.#defaultEnabled : this.#targetValue(target).enabled;
    const nextEnabled = patch.enabled === undefined ? previousEnabled : strictBoolean(patch.enabled, "patch.enabled");
    const previousSelection = this.#selected(previousService);
    const selected = backendFields.filter(key => previousSelection.includes(key) || patch[key] !== undefined);
    const serviceChanged = !sameServiceSettings(previousService, nextService) || selected.length !== previousSelection.length;
    const targetChanged = target !== undefined && previousEnabled !== nextEnabled;
    if (!serviceChanged && !targetChanged) return finish(() => {});

    const previous = runtimeSettings(previousService, previousEnabled);
    const next = runtimeSettings(nextService, nextEnabled);
    const transition: BrowserSettingsTransition = { ...(target === undefined ? {} : { targetId: target.descriptor.id }), previous, next,
      ...(assertCurrent === undefined ? {} : { assertCurrent }) };
    const effect = lifecycleEffect(previous, next, targetChanged);
    let rollback: (() => Promise<void>) | undefined;
    if (effect !== undefined) {
      try {
        assertCurrent?.();
        const result = await this.#hooks[effect](transition);
        if (typeof result === "function") rollback = result;
        assertCurrent?.();
      }
      catch (error) { await rollback?.(); throw new BrowserSettingsEffectError(effect, { cause: error }); }
    }

    const at = this.#now();
    try {
      assertCurrent?.();
      requireSelection();
      return finish((store) => {
        if (serviceChanged) store.setSetting(SERVICE_SCOPE_TYPE, this.#scopeId, this.#serviceSettingKey, { ...encodeServiceSettings(nextService), selected }, at);
        if (targetChanged && target !== undefined) {
          store.setSetting<StoredBrowserTargetSettings>(TARGET_SCOPE_TYPE, target.descriptor.id, this.#targetSettingKey, {
            format: 1,
            browserProviderId: this.#providerId,
            enabled: nextEnabled
          }, at);
        }
      });
    } catch (error) {
      await rollback?.();
      throw error;
    }
  }

  #serviceRecord(): SettingRecord<StoredBrowserServiceSettings> {
    const record = this.#store.getSetting<unknown>(SERVICE_SCOPE_TYPE, this.#scopeId, this.#serviceSettingKey);
    const value = decodeServiceSettings(record.value, this.#providerId);
    return { ...record, value };
  }

  #serviceSettings(): StoredBrowserServiceSettings { return decodeServiceSettings(this.#serviceRecord().value, this.#providerId); }

  #targetValue(target: StoredTarget): StoredBrowserTargetSettings {
    const record = this.#store.findSetting<unknown>(TARGET_SCOPE_TYPE, target.descriptor.id, this.#targetSettingKey);
    return record === undefined
      ? { format: 1, browserProviderId: this.#providerId, enabled: this.#defaultEnabled }
      : decodeTargetSettings(record.value, this.#providerId);
  }

  #targetSnapshot(target: StoredTarget): BrowserTargetSettings {
    const record = this.#store.findSetting<unknown>(TARGET_SCOPE_TYPE, target.descriptor.id, this.#targetSettingKey);
    const value = record === undefined
      ? { format: 1 as const, browserProviderId: this.#providerId, enabled: this.#defaultEnabled }
      : decodeTargetSettings(record.value, this.#providerId);
    return create(BrowserTargetSettingsSchema, {
      targetId: target.descriptor.id,
      enabled: value.enabled,
      version: record === undefined
        ? toProtoEntityVersion(target.revision, 0, target.updatedAt)
        : toProtoEntityVersion(record.revision, 0, record.updatedAt)
    });
  }

  #requireTarget(value: string): StoredTarget {
    const targetId = nonBlankTargetId(value);
    try { return this.#store.getTarget(targetId); }
    catch { throw new BrowserSettingsValidationError("patch.target_id", "Browser settings Target was not found."); }
  }
}

function lifecycleEffect(previous: BrowserRuntimeSettings, next: BrowserRuntimeSettings, targetChanged: boolean): BrowserSettingsEffect | undefined {
  if (previous.automationTarget !== next.automationTarget || previous.pageControlKey !== next.pageControlKey || (previous.useRealProfile === true) !== (next.useRealProfile === true)) return "refresh";
  if (!targetChanged) return undefined;
  if (!previous.enabled && next.enabled) return "start";
  if (previous.enabled && !next.enabled) return "stop";
  return undefined;
}

function encodeServiceSettings(value: Omit<BrowserRuntimeSettings, "enabled">): StoredBrowserServiceSettings {
  return {
    format: 1,
    browserProviderId: value.browserProviderId,
    profileDisplayName: value.profileDisplayName,
    takeoverTimeoutMs: value.takeoverTimeoutMs,
    allowUploads: value.allowUploads,
    allowDownloads: value.allowDownloads,
    automationTarget: value.automationTarget,
    ...(value.pageControlKey ? { pageControlKey: value.pageControlKey } : {}),
    useRealProfile: value.useRealProfile === true
  };
}

function decodeServiceSettings(value: unknown, expectedProviderId: string): StoredBrowserServiceSettings {
  if (!isRecord(value) || value["format"] !== 1) throw new BrowserSettingsValidationError("stored.format", "Stored Browser service settings have an unsupported format.");
  const settings = validateServiceSettings({
    browserProviderId: value["browserProviderId"], profileDisplayName: value["profileDisplayName"], takeoverTimeoutMs: value["takeoverTimeoutMs"],
    allowUploads: value["allowUploads"], allowDownloads: value["allowDownloads"], automationTarget: value["automationTarget"],
    pageControlKey: value["pageControlKey"],
    useRealProfile: value["useRealProfile"] === undefined ? false : value["useRealProfile"]
  });
  if (settings.browserProviderId !== expectedProviderId) throw new BrowserSettingsValidationError("stored.browser_provider_id", "Stored Browser settings belong to a different Provider.");
  const selected = value["selected"];
  if (selected !== undefined && (!Array.isArray(selected) || selected.some(key => !backendFields.includes(key))
    || new Set(selected).size !== selected.length)) throw new BrowserSettingsValidationError("stored.selected", "Invalid Browser preference selection.");
  return { format: 1, ...settings, ...(selected === undefined ? {} : { selected }) };
}

function decodeTargetSettings(value: unknown, expectedProviderId: string): StoredBrowserTargetSettings {
  if (!isRecord(value) || value["format"] !== 1) throw new BrowserSettingsValidationError("stored.target.format", "Stored Browser Target settings have an unsupported format.");
  const providerId = validateProviderId(value["browserProviderId"], "stored.target.browser_provider_id");
  if (providerId !== expectedProviderId) throw new BrowserSettingsValidationError("stored.target.browser_provider_id", "Stored Browser Target settings belong to a different Provider.");
  return { format: 1, browserProviderId: providerId, enabled: strictBoolean(value["enabled"], "stored.target.enabled") };
}

function validateRuntimeSettings(value: {
  readonly browserProviderId: unknown; readonly enabled: unknown; readonly profileDisplayName: unknown; readonly takeoverTimeoutMs: unknown;
  readonly allowUploads: unknown; readonly allowDownloads: unknown; readonly automationTarget: unknown; readonly useRealProfile?: unknown; readonly pageControlKey?: unknown;
}): BrowserRuntimeSettings {
  return { ...validateServiceSettings(value), enabled: strictBoolean(value.enabled, "enabled") };
}

function validateServiceSettings(value: {
  readonly browserProviderId: unknown; readonly profileDisplayName: unknown; readonly takeoverTimeoutMs: unknown;
  readonly allowUploads: unknown; readonly allowDownloads: unknown; readonly automationTarget: unknown; readonly useRealProfile?: unknown; readonly pageControlKey?: unknown;
}): Omit<BrowserRuntimeSettings, "enabled"> & { readonly useRealProfile: boolean } {
  if (value.pageControlKey !== undefined && value.pageControlKey !== ""
    && (typeof value.pageControlKey !== "string" || !/^[a-f0-9]{64}$/u.test(value.pageControlKey))) {
    throw new BrowserSettingsValidationError("page_control_key", "Invalid browser plugin selection.");
  }
  return {
    ...(typeof value.pageControlKey === "string" && value.pageControlKey ? { pageControlKey: value.pageControlKey } : {}),
    browserProviderId: validateProviderId(value.browserProviderId, "browser_provider_id"),
    profileDisplayName: validateProfileDisplayName(value.profileDisplayName, "profile_display_name"),
    takeoverTimeoutMs: validateTakeoverTimeoutMilliseconds(value.takeoverTimeoutMs),
    allowUploads: strictBoolean(value.allowUploads, "allow_uploads"),
    allowDownloads: strictBoolean(value.allowDownloads, "allow_downloads"),
    automationTarget: validateAutomationTarget(value.automationTarget, "automation_target"),
    useRealProfile: value.useRealProfile === undefined ? false : strictBoolean(value.useRealProfile, "use_real_profile")
  };
}

function runtimeSettings(value: Omit<BrowserRuntimeSettings, "enabled">, enabled: boolean): BrowserRuntimeSettings { return { ...value, enabled }; }

function validateProviderId(value: unknown, field: string): string {
  if (typeof value !== "string" || !PROVIDER_ID.test(value)) throw new BrowserSettingsValidationError(field, "Browser Provider ID is invalid.");
  return value;
}

function validateProfileDisplayName(value: unknown, field: string): string {
  if (typeof value !== "string" || value !== value.trim() || value.length === 0 || [...value].length > MAX_PROFILE_NAME_CODE_POINTS || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new BrowserSettingsValidationError(field, "Browser profile display name is invalid.");
  }
  return value;
}

function validateTakeoverTimeout(value: BrowserSettingsPatch["takeoverTimeout"]): number {
  try { return validateTakeoverTimeoutMilliseconds(fromProtoDuration(value, "patch.takeover_timeout")); }
  catch (error) {
    if (error instanceof BrowserSettingsValidationError) throw error;
    throw new BrowserSettingsValidationError("patch.takeover_timeout", "Browser takeover timeout must use whole milliseconds and be between 1 second and 24 hours.");
  }
}

function validateTakeoverTimeoutMilliseconds(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < MIN_BROWSER_TAKEOVER_TIMEOUT_MS || (value as number) > MAX_BROWSER_TAKEOVER_TIMEOUT_MS) {
    throw new BrowserSettingsValidationError("takeover_timeout", "Browser takeover timeout must be an integer between 1 second and 24 hours.");
  }
  return value as number;
}

function strictBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new BrowserSettingsValidationError(field, `${field} must be boolean.`);
  return value;
}

function validateAutomationTarget(value: unknown, field: string): BrowserAutomationMode {
  if (value !== "sidebar" && value !== "external" && value !== "user-browser") {
    throw new BrowserSettingsValidationError(field, "Browser automation target is invalid.");
  }
  return value;
}

function fromProtoAutomationTarget(value: BrowserAutomationTarget, field: string): BrowserAutomationMode {
  switch (value) {
    case BrowserAutomationTarget.SIDEBAR: return "sidebar";
    case BrowserAutomationTarget.EXTERNAL: return "external";
    case BrowserAutomationTarget.USER_BROWSER: return "user-browser";
    case BrowserAutomationTarget.UNSPECIFIED:
    default: throw new BrowserSettingsValidationError(field, "Browser automation target is required.");
  }
}

function toProtoAutomationTarget(value: BrowserAutomationMode): BrowserAutomationTarget {
  switch (value) {
    case "sidebar": return BrowserAutomationTarget.SIDEBAR;
    case "external": return BrowserAutomationTarget.EXTERNAL;
    case "user-browser": return BrowserAutomationTarget.USER_BROWSER;
  }
}

function nonBlankScopeId(value: string): string {
  if (value !== value.trim() || value.length === 0 || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) throw new BrowserSettingsValidationError("scope_id", "Browser settings scope ID is invalid.");
  return value;
}

function nonBlankTargetId(value: string): string {
  if (typeof value !== "string" || value !== value.trim() || value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new BrowserSettingsValidationError("patch.target_id", "Browser settings Target ID is invalid.");
  }
  return value;
}

function sameServiceSettings(left: Omit<BrowserRuntimeSettings, "enabled">, right: Omit<BrowserRuntimeSettings, "enabled">): boolean {
  return left.browserProviderId === right.browserProviderId && left.profileDisplayName === right.profileDisplayName
    && left.takeoverTimeoutMs === right.takeoverTimeoutMs && left.allowUploads === right.allowUploads
    && left.allowDownloads === right.allowDownloads && left.automationTarget === right.automationTarget
    && left.pageControlKey === right.pageControlKey
    && (left.useRealProfile === true) === (right.useRealProfile === true);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateBackendHealth(value: BrowserBackendHealthState): BrowserBackendHealthState {
  if (typeof value.active !== "boolean" || typeof value.canRecover !== "boolean"
    || !["ready", "recovering", "disconnected", "unavailable", "error"].includes(value.status)
    || (value.reason !== undefined && ![
      "disposing", "hostUnavailable", "startFailed", "statusFailed", "recoveryFailed",
      "extensionDisconnected", "extensionPairingRequired", "pluginMissing", "browserMissing", "pluginUpdating", "pluginSelectionRequired", "nativeBindingUnavailable", "nativeHostInUse"
    ].includes(value.reason))) {
    throw new BrowserSettingsValidationError("backend_health", "Browser Backend health is invalid.");
  }
  return { ...value };
}

function toProtoBackendStatus(value: BrowserBackendHealthState["status"]): BrowserBackendStatus {
  switch (value) {
    case "ready": return BrowserBackendStatus.READY;
    case "recovering": return BrowserBackendStatus.RECOVERING;
    case "disconnected": return BrowserBackendStatus.DISCONNECTED;
    case "unavailable": return BrowserBackendStatus.UNAVAILABLE;
    case "error": return BrowserBackendStatus.ERROR;
  }
}

function toProtoBackendFailureReason(value: BrowserBackendHealthState["reason"]): BrowserBackendFailureReason {
  switch (value) {
    case "disposing": return BrowserBackendFailureReason.DISPOSING;
    case "hostUnavailable": return BrowserBackendFailureReason.HOST_UNAVAILABLE;
    case "startFailed": return BrowserBackendFailureReason.START_FAILED;
    case "statusFailed": return BrowserBackendFailureReason.STATUS_FAILED;
    case "recoveryFailed": return BrowserBackendFailureReason.RECOVERY_FAILED;
    case "extensionDisconnected": return BrowserBackendFailureReason.EXTENSION_DISCONNECTED;
    case "extensionPairingRequired": return BrowserBackendFailureReason.EXTENSION_PAIRING_REQUIRED;
    case "pluginMissing": return BrowserBackendFailureReason.PLUGIN_MISSING;
    case "browserMissing": return BrowserBackendFailureReason.BROWSER_MISSING;
    case "pluginUpdating": return BrowserBackendFailureReason.PLUGIN_UPDATING;
    case "pluginSelectionRequired": return BrowserBackendFailureReason.PLUGIN_SELECTION_REQUIRED;
    case "nativeBindingUnavailable": return BrowserBackendFailureReason.NATIVE_BINDING_UNAVAILABLE;
    case "nativeHostInUse": return BrowserBackendFailureReason.NATIVE_HOST_IN_USE;
    case undefined: return BrowserBackendFailureReason.UNSPECIFIED;
  }
}
