import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { OperationalStore, SettingRecord } from "@joko/store";

import type { BridgeToolPolicyDeclaration } from "./mcp-router.js";
import { LANGUAGE_TOOL_SETTING_KEY } from "./lsp-tool-bridge.js";
import { toProtoEntityVersion } from "./proto-mapper.js";

const USER_SCOPE_ID = "orchestrator";
const POLICY_SETTING_PREFIX = "settings.tool_policy.";
const SESSION_SNAPSHOT_KEY = "runtime.tool_policy.snapshot";

const builtinPolicies = {
  docs: "joko-document-tools-policy", ssh: "joko-remote-host-policy", collab: "joko-collaboration-tools"
} as const;
type BuiltinTool = keyof typeof builtinPolicies;
type BuiltinPreferences = Partial<Record<BuiltinTool, boolean>>;
const resetMarker = (key: string) => "preference-reset." + key;
const setupToolPolicies = new Map<contract.SetupBuiltinTool, string>([
  [contract.SetupBuiltinTool.DOCUMENTS, builtinPolicies.docs],
  [contract.SetupBuiltinTool.SSH, builtinPolicies.ssh],
  [contract.SetupBuiltinTool.COLLABORATION, builtinPolicies.collab]
]);

interface StoredPolicyOverride {
  readonly format: 1;
  readonly enabled: boolean;
}

interface StoredSessionPolicySnapshot {
  readonly format: 1;
  readonly targetId: string;
  readonly policies: Readonly<Record<string, boolean>>;
}

export class ToolPolicySettingsRepository {
  readonly #store: OperationalStore;
  readonly #catalog: () => readonly BridgeToolPolicyDeclaration[];
  readonly #now: () => number;

  constructor(options: {
    readonly store: OperationalStore;
    readonly catalog: () => readonly BridgeToolPolicyDeclaration[];
    readonly now?: () => number;
  }) {
    this.#store = options.store;
    this.#catalog = options.catalog;
    this.#now = options.now ?? Date.now;
  }

  snapshot(locale = "en"): readonly contract.ToolPolicySettings[] {
    const health = this.#store.health();
    const targets = this.#store.listTargets();
    return this.#declarations().map((declaration) => {
      const key = policySettingKey(declaration.id);
      const userRecord = this.#store.findSetting<unknown>("service", USER_SCOPE_ID, key);
      const userOverride = optionalOverride(userRecord);
      const userEffectiveEnabled = userOverride?.enabled ?? declaration.productDefaultEnabled;
      const userEffectiveSource = userOverride === undefined
        ? contract.ToolPolicyEffectiveSource.PRODUCT_DEFAULT
        : contract.ToolPolicyEffectiveSource.USER_DEFAULT;
      return create(contract.ToolPolicySettingsSchema, {
        toolProviderId: declaration.id,
        displayName: declaration.localizations?.[locale]?.displayName ?? declaration.displayName,
        description: declaration.localizations?.[locale]?.description ?? declaration.description,
        productDefaultEnabled: declaration.productDefaultEnabled,
        userEffectiveEnabled,
        userEffectiveSource,
        userOverride: userOverride === undefined
          ? undefined
          : create(contract.ToolPolicyOverrideSchema, { enabled: userOverride.enabled }),
        targetSettings: targets.map((target) => {
          const projectRecord = this.#store.findSetting<unknown>("target", target.descriptor.id, key);
          const projectOverride = optionalOverride(projectRecord);
          return create(contract.ToolPolicyTargetSettingsSchema, {
            targetId: target.descriptor.id,
            effectiveEnabled: projectOverride?.enabled ?? userEffectiveEnabled,
            effectiveSource: projectOverride === undefined
              ? userEffectiveSource
              : contract.ToolPolicyEffectiveSource.PROJECT_OVERRIDE,
            projectOverride: projectOverride === undefined
              ? undefined
              : create(contract.ToolPolicyOverrideSchema, { enabled: projectOverride.enabled }),
            version: toProtoEntityVersion(
              projectRecord?.revision ?? target.revision,
              0,
              projectRecord?.updatedAt ?? target.updatedAt
            )
          });
        }),
        version: toProtoEntityVersion(
          userRecord?.revision ?? health.revision,
          0,
          userRecord?.updatedAt ?? this.#now()
        )
      });
    });
  }

  apply(input: {
    readonly toolProviderId: string;
    readonly targetId?: string;
    readonly enabled?: boolean;
    readonly reset: boolean;
  }): void {
    const declaration = this.#declaration(input.toolProviderId);
    if (input.reset === (input.enabled !== undefined)) {
      throw new Error("Specify either a Tool policy value or reset, but not both.");
    }
    const key = policySettingKey(declaration.id);
    if (input.targetId === undefined) {
      if (input.reset) this.#store.transaction(() => {
        if (this.#store.deleteSetting("service", USER_SCOPE_ID, key)) {
          this.#store.setSetting("service", USER_SCOPE_ID, resetMarker(key), true, this.#now());
        }
      });
      else this.#store.setSetting<StoredPolicyOverride>("service", USER_SCOPE_ID, key, encodeOverride(input.enabled!), this.#now());
      return;
    }

    this.#store.getTarget(input.targetId);
    if (input.reset) {
      this.#store.deleteSetting("target", input.targetId, key);
      return;
    }
    const userOverride = optionalOverride(this.#store.findSetting<unknown>("service", USER_SCOPE_ID, key));
    if (userOverride === undefined && input.enabled === declaration.productDefaultEnabled) {
      this.#store.deleteSetting("target", input.targetId, key);
      return;
    }
    this.#store.setSetting<StoredPolicyOverride>("target", input.targetId, key, encodeOverride(input.enabled!), this.#now());
  }

  /** Expose only ordinary, registered built-ins. Workspace overrides and frozen
   * session grants are deliberately outside the owner-defaults review. */
  builtinDefaults() {
    const declarations = new Map(this.#declarations().map(row => [row.id, row]));
    const defaults: BuiltinPreferences = {}, overrides: BuiltinPreferences = {};
    const revisions: string[] = [];
    for (const name of Object.keys(builtinPolicies) as BuiltinTool[]) {
      const declaration = declarations.get(builtinPolicies[name]);
      if (!declaration) continue;
      defaults[name] = declaration.productDefaultEnabled;
      const key = policySettingKey(declaration.id);
      const current = this.#store.findSetting("service", USER_SCOPE_ID, key);
      if (current) overrides[name] = decodeOverride(current.value).enabled;
      revisions.push(String(current?.revision ?? this.#store.findSetting("service", USER_SCOPE_ID, resetMarker(key))?.revision ?? 0n));
    }
    const revision = createHash("sha256").update(JSON.stringify([defaults, overrides, revisions])).digest("hex");
    return { value: { ...defaults, ...overrides }, defaults, overrides, revision };
  }

  applyBuiltinDefaults(patch?: BuiltinPreferences) {
    this.#store.transaction(() => {
      const { defaults, overrides } = this.builtinDefaults();
      for (const name of Object.keys(patch ?? overrides) as BuiltinTool[]) {
        if (!Object.hasOwn(defaults, name)) throw new Error("The requested built-in tool is unavailable.");
        this.apply({ toolProviderId: builtinPolicies[name], enabled: patch?.[name], reset: !patch });
      }
    });
  }

  portable(includeDefaults: boolean): contract.SetupBuiltinToolSettings {
    const declarations = new Map(this.#declarations().map(declaration => [declaration.id, declaration]));
    const entries = [];
    for (const [tool, id] of setupToolPolicies) {
      const declaration = declarations.get(id);
      if (!declaration) continue;
      const explicit = this.#userOverride(id);
      if (includeDefaults || explicit !== undefined) entries.push({ tool, enabled: explicit?.enabled,
        ...(includeDefaults && { productDefaultEnabled: declaration.productDefaultEnabled }) });
    }
    // Language tools have their own opt-in setting, sampled only at task creation.
    const language = this.#store.findSetting<{ enabled?: unknown }>("service", USER_SCOPE_ID, LANGUAGE_TOOL_SETTING_KEY);
    if (language && typeof language.value?.enabled !== "boolean") throw new Error("Invalid language tool setting.");
    if (includeDefaults || language) entries.push({ tool: contract.SetupBuiltinTool.LANGUAGE_TOOLS,
      enabled: typeof language?.value.enabled === "boolean" ? language.value.enabled : undefined,
      ...(includeDefaults && { productDefaultEnabled: false }) });
    return create(contract.SetupBuiltinToolSettingsSchema, { entries });
  }

  applyPortable(input: contract.SetupBuiltinToolSettings): { appliedFields: number; retainedFields: number } {
    return this.#store.transaction(() => {
      const allowed = new Map(this.portable(true).entries.map(entry => [entry.tool, entry]));
      if (!input.entries.length || input.entries.length > allowed.size || new Set(input.entries.map(row => row.tool)).size !== input.entries.length
        || input.entries.some(row => row.enabled === undefined || row.productDefaultEnabled !== undefined || !allowed.has(row.tool))) {
        throw new Error("Choose explicit settings for supported portable tools.");
      }
      let appliedFields = 0;
      for (const row of input.entries) {
        const current = allowed.get(row.tool)!;
        if (current.enabled !== undefined || current.productDefaultEnabled === row.enabled) continue;
        if (row.tool === contract.SetupBuiltinTool.LANGUAGE_TOOLS) {
          this.#store.setSetting("service", USER_SCOPE_ID, LANGUAGE_TOOL_SETTING_KEY,
            create(contract.LanguageToolSettingsPatchSchema, { enabled: row.enabled }), this.#now());
        } else {
          this.apply({ toolProviderId: setupToolPolicies.get(row.tool)!, enabled: row.enabled, reset: false });
        }
        appliedFields++;
      }
      return { appliedFields, retainedFields: input.entries.length - appliedFields };
    });
  }

  /** Capture ordinary Tool availability once; later settings changes affect only new Sessions. */
  freezeSession(sessionId: string, targetId: string): Readonly<Record<string, boolean>> {
    const existing = this.#store.findSetting<unknown>("session", sessionId, SESSION_SNAPSHOT_KEY);
    if (existing !== undefined) {
      const decoded = decodeSessionSnapshot(existing.value);
      if (decoded.targetId === targetId) return decoded.policies;
    }
    this.#store.getTarget(targetId);
    const policies = Object.fromEntries(this.#declarations().map((declaration) => [
      declaration.id,
      this.#effectiveForTarget(declaration, targetId)
    ]));
    const stored: StoredSessionPolicySnapshot = { format: 1, targetId, policies };
    this.#store.setSetting("session", sessionId, SESSION_SNAPSHOT_KEY, stored, this.#now());
    return stored.policies;
  }

  enabledForSession(sessionId: string, targetId: string, toolProviderId: string): boolean {
    this.#declaration(toolProviderId);
    const existing = this.#store.findSetting<unknown>("session", sessionId, SESSION_SNAPSHOT_KEY);
    if (existing !== undefined) {
      const decoded = decodeSessionSnapshot(existing.value);
      if (decoded.targetId === targetId) return decoded.policies[toolProviderId] === true;
    }
    return this.freezeSession(sessionId, targetId)[toolProviderId] === true;
  }

  #effectiveForTarget(declaration: BridgeToolPolicyDeclaration, targetId: string): boolean {
    const key = policySettingKey(declaration.id);
    const projectOverride = optionalOverride(this.#store.findSetting<unknown>("target", targetId, key));
    if (projectOverride !== undefined) return projectOverride.enabled;
    const userOverride = this.#userOverride(declaration.id);
    return userOverride?.enabled ?? declaration.productDefaultEnabled;
  }

  #userOverride(id: string): StoredPolicyOverride | undefined {
    return optionalOverride(this.#store.findSetting<unknown>("service", USER_SCOPE_ID, policySettingKey(id)));
  }

  #declarations(): readonly BridgeToolPolicyDeclaration[] {
    const declarations = this.#catalog();
    const ids = new Set<string>();
    for (const declaration of declarations) {
      validatePolicyId(declaration.id);
      if (ids.has(declaration.id)) throw new Error("Tool policy catalog contains a duplicate ID.");
      ids.add(declaration.id);
    }
    return declarations;
  }

  #declaration(id: string): BridgeToolPolicyDeclaration {
    validatePolicyId(id);
    const declaration = this.#declarations().find((candidate) => candidate.id === id);
    if (declaration === undefined) throw new Error("Tool policy is not available on this Orchestrator node.");
    return declaration;
  }
}

function policySettingKey(id: string): string {
  validatePolicyId(id);
  return `${POLICY_SETTING_PREFIX}${id}`;
}

function validatePolicyId(value: string): void {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(value)) throw new Error("Tool policy ID is invalid.");
}

function encodeOverride(enabled: boolean): StoredPolicyOverride {
  return { format: 1, enabled };
}

function optionalOverride(record: SettingRecord<unknown> | undefined): StoredPolicyOverride | undefined {
  return record === undefined ? undefined : decodeOverride(record.value);
}

function decodeOverride(value: unknown): StoredPolicyOverride {
  if (!isRecord(value) || value["format"] !== 1 || typeof value["enabled"] !== "boolean") {
    throw new Error("Stored Tool policy override is invalid.");
  }
  return { format: 1, enabled: value["enabled"] };
}

function decodeSessionSnapshot(value: unknown): StoredSessionPolicySnapshot {
  if (!isRecord(value) || value["format"] !== 1 || typeof value["targetId"] !== "string" || !isRecord(value["policies"])) {
    throw new Error("Stored Session Tool policy snapshot is invalid.");
  }
  const policies: Record<string, boolean> = {};
  for (const [id, enabled] of Object.entries(value["policies"])) {
    validatePolicyId(id);
    if (typeof enabled !== "boolean") throw new Error("Stored Session Tool policy value is invalid.");
    policies[id] = enabled;
  }
  return { format: 1, targetId: value["targetId"], policies };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
