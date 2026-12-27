import {
  DEFAULT_AGENT_RESOURCE_SETTINGS,
  DEFAULT_COLLABORATION_SETTINGS,
  type AgentResourceSettings,
  type CollaborationSettings,
  validateAgentResourceSettings,
  validateCollaborationSettings
} from "@joko/runtime-governance";
import { DEFAULT_GIT_SAFETY_SETTINGS, type GitSafetySettings } from "@joko/git-safety";
import { RevisionConflictError, type OperationalStore } from "@joko/store";

const SCOPE_TYPE = "service" as const;
const DEFAULT_SCOPE_ID = "orchestrator";
export const AGENT_RESOURCE_SETTING_KEY = "settings.runtime.agent_resource";
export const COLLABORATION_SETTING_KEY = "settings.runtime.collaboration";
export const GIT_SAFETY_SETTING_KEY = "settings.runtime.git_safety";
export const GOAL_SETTING_KEY = "settings.runtime.goal";
const CLAUDE_COMPACTION_SETTING_KEY = "settings.runtime.claude_compaction";
export const DEFAULT_CLAUDE_COMPACTION_PCT = 90;

export interface CompactionPreference { readonly claudeCodeAutoCompactPct: number }

export interface GoalSettings {
  readonly maximumTurns: number | null;
  readonly tokenBudget: number | null;
  readonly noProgressTurnLimit: number | null;
}

export const DEFAULT_GOAL_SETTINGS: GoalSettings = { maximumTurns: null, tokenBudget: null, noProgressTurnLimit: 3 };
export const DEFAULT_COLLABORATION_LIMITS = {
  workerSoftLimit: DEFAULT_COLLABORATION_SETTINGS.workerSoftLimit,
  workerHardLimit: DEFAULT_COLLABORATION_SETTINGS.workerHardLimit,
  workerIdleReleaseMinutes: DEFAULT_COLLABORATION_SETTINGS.workerIdleReleaseMinutes
};

interface GovernanceGroup<T extends object> {
  readonly key: string;
  readonly defaults: T;
  readonly decode: (stored: unknown) => T;
  readonly validate: (value: T) => T;
}

const agentGroup: GovernanceGroup<AgentResourceSettings> = {
  key: AGENT_RESOURCE_SETTING_KEY, defaults: DEFAULT_AGENT_RESOURCE_SETTINGS,
  decode: decodeAgentResource, validate: validateAgentResourceSettings
};
const collaborationGroup: GovernanceGroup<CollaborationSettings> = {
  key: COLLABORATION_SETTING_KEY, defaults: DEFAULT_COLLABORATION_SETTINGS,
  decode: decodeCollaboration, validate: validateCollaborationSettings
};
const gitGroup: GovernanceGroup<GitSafetySettings> = {
  key: GIT_SAFETY_SETTING_KEY, defaults: DEFAULT_GIT_SAFETY_SETTINGS,
  decode: decodeGitSafety, validate: validateGitSafetySettings
};
const goalGroup: GovernanceGroup<GoalSettings> = {
  key: GOAL_SETTING_KEY, defaults: DEFAULT_GOAL_SETTINGS,
  decode: stored => {
    if (!isRecord(stored) || stored["format"] !== 1) throw new Error("Stored goal defaults are invalid.");
    return validateGoalSettings({ maximumTurns: stored["maximumTurns"], tokenBudget: stored["tokenBudget"],
      noProgressTurnLimit: stored["noProgressTurnLimit"] });
  },
  validate: validateGoalSettings
};
const compactionGroup: GovernanceGroup<CompactionPreference> = {
  key: CLAUDE_COMPACTION_SETTING_KEY, defaults: { claudeCodeAutoCompactPct: DEFAULT_CLAUDE_COMPACTION_PCT },
  decode: stored => {
    if (!isRecord(stored) || stored["format"] !== 1) throw new Error("Stored compaction preference is invalid.");
    return { claudeCodeAutoCompactPct: validateCompactionPct(stored["claudeCodeAutoCompactPct"]) };
  },
  validate: value => ({ claudeCodeAutoCompactPct: validateCompactionPct(value.claudeCodeAutoCompactPct) })
};

function validateCompactionPct(value: unknown): number {
  if (!isSavedClaudeCompactionPct(value)) throw new Error("Invalid saved Claude Code compaction percentage.");
  return value;
}

export function isSavedClaudeCompactionPct(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 50 && value <= 95;
}

function validateGoalSettings(value: Record<keyof GoalSettings, unknown>): GoalSettings {
  function limit(field: keyof GoalSettings, maximum: number) {
    const setting = value[field];
    if (setting === null) return null;
    if (typeof setting !== "number" || !Number.isSafeInteger(setting) || setting < 1 || setting > maximum) {
      throw new Error(`Invalid default ${field} limit.`);
    }
    return setting;
  }
  return { maximumTurns: limit("maximumTurns", 10_000), tokenBudget: limit("tokenBudget", Number.MAX_SAFE_INTEGER),
    noProgressTurnLimit: limit("noProgressTurnLimit", 1_000) };
}

export interface GovernanceSettingSnapshot<T> {
  readonly value: T;
  readonly overrides: Partial<T>;
  readonly revision: bigint;
  readonly updatedAt: number;
}

export interface RuntimeGovernanceSnapshot {
  readonly agentResource: GovernanceSettingSnapshot<AgentResourceSettings>;
  readonly collaboration: GovernanceSettingSnapshot<CollaborationSettings>;
  readonly gitSafety: GovernanceSettingSnapshot<GitSafetySettings>;
}

export class RuntimeGovernanceSettingsRepository {
  readonly #store: OperationalStore;
  readonly #scopeId: string;
  readonly #now: () => number;

  constructor(options: {
    readonly store: OperationalStore;
    readonly scopeId?: string;
    readonly now?: () => number;
  }) {
    this.#store = options.store;
    this.#scopeId = boundedScopeId(options.scopeId ?? DEFAULT_SCOPE_ID);
    this.#now = options.now ?? Date.now;
    this.#initialize();
  }

  snapshot(): RuntimeGovernanceSnapshot {
    return {
      agentResource: this.agentResourceSnapshot(),
      collaboration: this.collaborationSnapshot(),
      gitSafety: this.gitSafetySnapshot()
    };
  }

  agentResource(): AgentResourceSettings {
    return this.agentResourceSnapshot().value;
  }

  collaboration(): CollaborationSettings {
    return this.collaborationSnapshot().value;
  }

  gitSafety(): GitSafetySettings {
    return this.gitSafetySnapshot().value;
  }

  agentResourceSnapshot(): GovernanceSettingSnapshot<AgentResourceSettings> {
    return this.#read(agentGroup);
  }

  collaborationSnapshot(): GovernanceSettingSnapshot<CollaborationSettings> {
    return this.#read(collaborationGroup);
  }

  gitSafetySnapshot(): GovernanceSettingSnapshot<GitSafetySettings> {
    return this.#read(gitGroup);
  }

  updateAgentResource(patch: Partial<AgentResourceSettings>, expectedRevision?: bigint) {
    return this.#write(agentGroup, patch, expectedRevision);
  }

  updateCollaboration(patch: Partial<CollaborationSettings>, expectedRevision?: bigint) {
    return this.#write(collaborationGroup, patch, expectedRevision, ["defaultWorkerPermissionMode"]);
  }

  updateGitSafety(patch: Partial<GitSafetySettings>, expectedRevision?: bigint) {
    return this.#write(gitGroup, patch, expectedRevision);
  }

  resetAgentResource(expectedRevision?: bigint) {
    return this.#write(agentGroup, undefined, expectedRevision);
  }

  resetCollaboration(expectedRevision?: bigint) {
    return this.#write(collaborationGroup, undefined, expectedRevision);
  }

  /** Clear just the capacity overrides while preserving the separately chosen permission mode. */
  resetCollaborationLimits(expectedRevision: bigint) {
    return this.#write(collaborationGroup, DEFAULT_COLLABORATION_LIMITS, expectedRevision,
      ["workerSoftLimit", "workerHardLimit", "workerIdleReleaseMinutes"]);
  }

  resetGitSafety(expectedRevision?: bigint) {
    return this.#write(gitGroup, undefined, expectedRevision);
  }

  goalSnapshot(): GovernanceSettingSnapshot<GoalSettings> {
    return this.#read(goalGroup);
  }

  updateGoal(patch: Partial<GoalSettings>, expectedRevision?: bigint) {
    return this.#write(goalGroup, patch, expectedRevision);
  }

  resetGoal(expectedRevision?: bigint) {
    return this.#write(goalGroup, undefined, expectedRevision);
  }

  compactionSnapshot(): GovernanceSettingSnapshot<CompactionPreference> {
    return this.#read(compactionGroup);
  }

  setClaudeCompactionPct(value: number | undefined, expectedRevision?: bigint) {
    if (value !== undefined && !Number.isFinite(value)) throw new Error("A finite compaction percentage is required.");
    const pct = value === undefined ? DEFAULT_CLAUDE_COMPACTION_PCT : Math.min(95, Math.max(50, Math.round(value)));
    return this.#write(compactionGroup, pct === DEFAULT_CLAUDE_COMPACTION_PCT ? undefined : { claudeCodeAutoCompactPct: pct }, expectedRevision);
  }

  importClaudeCompactionPct(pct: number) {
    // A previous client may have explicitly chosen the current default.
    return this.#write(compactionGroup, { claudeCodeAutoCompactPct: validateCompactionPct(pct) });
  }

  #initialize(): void {
    this.#store.transaction(store => {
      for (const group of [agentGroup, collaborationGroup, gitGroup, goalGroup, compactionGroup]) {
        if (store.findSetting(SCOPE_TYPE, this.#scopeId, group.key) === undefined) {
          store.setSetting(SCOPE_TYPE, this.#scopeId, group.key, { format: 1, ...group.defaults, overrideKeys: [] }, this.#now());
        }
      }
      this.snapshot();
    });
  }

  #read<T extends object>(group: GovernanceGroup<T>): GovernanceSettingSnapshot<T> {
    const record = this.#store.getSetting<unknown>(SCOPE_TYPE, this.#scopeId, group.key);
    const value = group.decode(record.value);
    const keys = Object.keys(group.defaults) as (keyof T & string)[];
    const changed = keys.filter(key => value[key] !== group.defaults[key]);
    // Older v1 records only recorded effective values.
    const stored = isRecord(record.value) ? record.value["overrideKeys"] : undefined;
    if (stored !== undefined && (!Array.isArray(stored) || new Set(stored).size !== stored.length
      || stored.some(key => !keys.includes(key)) || changed.some(key => !stored.includes(key)))) {
      throw new Error(`Stored override fields are invalid for ${group.key}.`);
    }
    const explicit = new Set(stored ?? changed);
    const overrides: Partial<T> = {};
    for (const key of keys) if (explicit.has(key)) overrides[key] = value[key];
    return { value, overrides, revision: record.revision, updatedAt: record.updatedAt };
  }

  #write<T extends object>(
    group: GovernanceGroup<T>,
    patch: Partial<T> | undefined,
    expected?: bigint,
    clearOnDefault: readonly (keyof T & string)[] = []
  ): GovernanceSettingSnapshot<T> {
    if (patch !== undefined) assertPatch(patch, Object.keys(group.defaults));
    return this.#store.transaction(store => {
      const current = this.#read(group);
      assertRevision(group.key, current.revision, expected);
      const overrides: Partial<T> = patch === undefined ? {} : { ...current.overrides, ...patch };
      if (patch !== undefined) {
        for (const key of clearOnDefault) {
          if (Object.hasOwn(patch, key) && patch[key] === group.defaults[key]) {
            delete overrides[key];
          }
        }
      }
      const value = group.validate({ ...group.defaults, ...overrides });
      const keys = Object.keys(group.defaults) as (keyof T & string)[];
      if (keys.every(key => value[key] === current.value[key] && Object.hasOwn(overrides, key) === Object.hasOwn(current.overrides, key))) {
        return current;
      }
      const record = store.setSetting(SCOPE_TYPE, this.#scopeId, group.key,
        { format: 1, ...value, overrideKeys: keys.filter(key => Object.hasOwn(overrides, key)) }, this.#now());
      return { value, overrides, revision: record.revision, updatedAt: record.updatedAt };
    });
  }
}

function decodeAgentResource(value: unknown): AgentResourceSettings {
  if (!isRecord(value) || value["format"] !== 1) throw new Error("Stored agent resource settings are invalid.");
  return validateAgentResourceSettings({
    maxConcurrentCommands: value["maxConcurrentCommands"],
    processPriority: value["processPriority"],
    capToolchainThreads: value["capToolchainThreads"]
  } as AgentResourceSettings);
}

function decodeCollaboration(value: unknown): CollaborationSettings {
  if (!isRecord(value) || value["format"] !== 1) throw new Error("Stored collaboration settings are invalid.");
  return validateCollaborationSettings({
    workerSoftLimit: value["workerSoftLimit"],
    workerHardLimit: value["workerHardLimit"],
    workerIdleReleaseMinutes: value["workerIdleReleaseMinutes"],
    defaultWorkerPermissionMode: value["defaultWorkerPermissionMode"] === undefined
      ? null
      : value["defaultWorkerPermissionMode"]
  } as CollaborationSettings);
}

function decodeGitSafety(value: unknown): GitSafetySettings {
  if (!isRecord(value) || value["format"] !== 1 || Object.keys(value).some(key => key !== "format" && key !== "mode" && key !== "overrideKeys")) {
    throw new Error("Stored Git safety settings are invalid.");
  }
  return validateGitSafetySettings({ mode: value["mode"] });
}

function validateGitSafetySettings(value: unknown): GitSafetySettings {
  if (!isRecord(value) || typeof value["mode"] !== "string" || !["off", "existing-git", "all-projects"].includes(value["mode"]) ||
      Object.keys(value).some(key => key !== "mode")) {
    throw new Error("Git safety mode is invalid.");
  }
  return { mode: value["mode"] as GitSafetySettings["mode"] };
}

function assertRevision(key: string, actual: bigint, expected: bigint | undefined): void {
  if (expected !== undefined && expected !== actual) throw new RevisionConflictError("Setting", key, expected, actual);
}

function assertPatch(value: unknown, fields: readonly string[]): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new Error("A settings patch is required.");
  const allowed = new Set(fields);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`Unknown runtime governance setting '${key}'.`);
  }
}

function boundedScopeId(value: string): string {
  const normalized = value.trim();
  if (normalized.length < 1 || normalized.length > 256 || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw new Error("Runtime governance setting scope is invalid.");
  }
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
