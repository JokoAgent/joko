import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MAXIMUM, PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MINIMUM } from "@joko/adapter-pi";
import { z } from "zod";
import { PiSettingsPatchSchema, TASK_SETTINGS_PAGES, buildTaskSettingsLink, type PiSettingsPatch } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import { DEFAULT_GIT_SAFETY_SETTINGS } from "@joko/git-safety";
import { DEFAULT_AGENT_RESOURCE_SETTINGS, MAX_CONCURRENT_COMMANDS, MAX_DELEGATION_DEPTH, MAX_WORKER_IDLE_RELEASE_MINUTES, MAX_WORKERS,
  type ManagedProcessPriority } from "@joko/runtime-governance";
import type { ConnectionRecord } from "@joko/store";
import { DEFAULT_CLAUDE_COMPACTION_PCT, DEFAULT_COLLABORATION_LIMITS, DEFAULT_GOAL_SETTINGS,
  type RuntimeGovernanceSettingsRepository } from "./runtime-governance-settings.js";
import { DEFAULT_DATABASE_WARNING, commitDatabaseWarning, readDatabaseWarning } from "./database-warning.js";
import { DEFAULT_TASK_ARCHIVE_SETTINGS, type TaskArchiveManager } from "./task-archive.js";
import type { SessionHost } from "./session-host.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import type { ExtensionHostSettings } from "./extension-host-settings.js";
import { callPluginSettings, pluginRead, pluginReset, pluginSection, pluginSections, pluginUpdate } from "./session-helper-plugin-settings.js";
import { SessionHelperError } from "./session-helper-error.js";
import { commitPiSettings, readPiCompaction, reconcilePiSettings, type PiSettingsProjection } from "./pi-runtime-settings.js";
import { captureNodeToggle, commitNodeToggle, isNodeToggle, NODE_TOGGLE_DEFAULTS, readNodeToggle,
  type NodeToggleServices } from "./node-toggle-settings.js";
import type { ToolPolicySettingsRepository } from "./tool-policy-settings.js";
import { checkMemoryPatch, commitHelperMemory, readMemoryPreferences, type MemorySettingsProjection } from "./session-helper-memory-settings.js";
import { hasSubagentSettings, planSubagentChange, readSubagentPreferences, subagentPatch, type HelperSubagents } from "./session-helper-subagents.js";
import { auxiliaryOptions, auxiliaryPatch, planAuxiliaryChange, readAuxiliaryPreferences, testAndCommitAuxiliary } from "./session-helper-auxiliary.js";
import type { AuxiliaryTextRouting } from "./auxiliary-text-routing.js";
import { partnerModelOptions, partnerModelPatch, planPartnerModel, readPartnerModel, type HelperPartnerModels } from "./session-helper-partner-model.js";
import { changeRenderer, isRendererSetting, readRenderer, rendererPatches } from "./session-helper-renderer.js";
import type { RendererSettingsCoordinator } from "./renderer-settings.js";

const toggle = z.strictObject({ enabled: z.boolean() });
const patches = {
  ...rendererPatches,
  "teammate-default-model": partnerModelPatch,
  "auxiliary-models": auxiliaryPatch,
  "subagent-models": subagentPatch,
  memory: z.strictObject({ maker: z.boolean(), claudeCode: z.boolean(), codex: z.boolean() }).partial(),
  "codex-compaction": toggle,
  builtinTools: z.strictObject({ docs: z.boolean(), ssh: z.boolean(), collab: z.boolean() }).partial(),
  lsp: toggle,
  chatEmbedding: toggle,
  promptRecommendations: toggle,
  silentEncryptedRetry: toggle,
  databaseWarning: z.strictObject({ thresholdGiB: z.number().min(1).max(1024), disabled: z.boolean() }).partial(),
  "task-management": z.strictObject({ enabled: z.boolean(), days: z.int().min(1).max(365) }).partial(),
  "git-safety": z.strictObject({ mode: z.enum(["off", "existing-git", "all-projects"]) }).partial(),
  collaboration: z.strictObject({ workerSoftLimit: z.int().min(1).max(MAX_WORKERS), workerHardLimit: z.int().min(1).max(MAX_WORKERS),
    workerIdleReleaseMinutes: z.int().min(0).max(MAX_WORKER_IDLE_RELEASE_MINUTES) }).partial(),
  claudeCompaction: z.strictObject({ claudeCodeAutoCompactPct: z.int().min(50).max(95) }),
  piCompaction: z.strictObject({ piAutoCompactPct: z.int().min(PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MINIMUM).max(PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MAXIMUM) }),
  "agent-resources": z.strictObject({ maxConcurrentCommands: z.int().min(0).max(MAX_CONCURRENT_COMMANDS),
    maxDelegationDepth: z.int().min(0).max(MAX_DELEGATION_DEPTH),
    processPriority: z.enum(["normal", "low", "lowest"]), capToolchainThreads: z.boolean() }).partial(),
  "goal-defaults": z.strictObject({ maximumTurns: z.int().positive().max(10_000).nullable(),
    tokenBudget: z.int().positive().nullable(), noProgressTurnLimit: z.int().positive().max(1_000).nullable() }).partial()
};
type Section = keyof typeof patches;
const entries = {
  preferences: { title: "Application preferences", zh: "应用偏好",
    effect: "Change language, theme, notifications, composer, links, reading, Files and Home in the original client. Update promptRecommendations separately because it affects the whole computer. No section reset.",
    zhEffect: "更改原客户端的语言、主题、通知、输入、链接、阅读、文件与首页偏好。提示推荐影响整台电脑，须单独修改。此项不支持整体重置。", defaults: undefined },
  appearance: { title: "Fonts, zoom and wallpaper", zh: "字体、缩放与壁纸",
    effect: "Set fonts and zoom on the original client. Empty names use the default fonts. A null terminal size follows the code size. Desktop can reuse a local wallpaper. Null visibility follows the theme and veil. Reset keeps the image.",
    zhEffect: "更改原客户端的字体与缩放。留空使用默认字体，终端字号设为 null 时跟随代码字号。桌面端可使用已选的本机壁纸，可见度为 null 时跟随主题与遮罩。重置会保留图片。", defaults: undefined },
  "teammate-default-model": { title: "Partner default model", zh: "伙伴默认模型",
    effect: "Replace the model chain for Partners following the default with one local option. Groups use their saved tuning. Reset follows the application model. Permissions, plan mode and customized Partners stay unchanged.",
    zhEffect: "为所有跟随默认值的伙伴选择一个本机选项，替换原模型链。模型组沿用已保存的参数。恢复默认后跟随应用模型。权限、计划模式和单独设置模型的伙伴保持不变。", defaults: undefined },
  "auxiliary-models": { title: "Auxiliary models", zh: "辅助模型",
    effect: "Choose up to three option IDs in order. Saving tests each choice with fixed text. Charges may apply. Groups test only their first local model and may use other local members later. An empty list restores automatic routing without a test.",
    zhEffect: "按顺序选择最多三个选项 ID。保存会对每项发送一条固定文本的连接测试，可能产生费用。模型组仅测试首选本机模型，日后可能使用其他本机成员。空列表恢复自动选择，不发测试请求。", defaults: { models: [] } },
  "subagent-models": { title: "Subagent models", zh: "子代理模型",
    effect: "Choose a local Claude Code model and provider from list_available_models or a route from runtime.claudeCodeGroups. New sessions use only the parent provider and its credentials. Clear the model with null. Codex adopts smart routing when idle.",
    zhEffect: "从 list_available_models 选择本机 Claude Code 模型与来源，或从 runtime.claudeCodeGroups 选择模型组。新会话仅使用父任务的供应商和凭据。将模型设为 null 可清除。Codex 空闲后应用智能调配。", defaults: undefined },
  memory: { title: "Memory switches", zh: "记忆开关",
    effect: "Joko memory overrides native memory. Set maker to false to change native preferences. Local runtimes adopt changes at launch or when idle. Resetting switches keeps saved memories.",
    zhEffect: "开启 Joko 记忆会停用原生记忆。请将 maker 设为 false 后再改原生记忆偏好。本机后端在启动或空闲时应用。恢复默认开关不会删除已有记忆。", defaults: undefined },
  "codex-compaction": { title: "Codex server compaction", zh: "Codex 服务器压缩",
    effect: "New local Codex tasks using the native ChatGPT account can use server compaction. Turning it off uses the same model for summaries. Existing threads and managed or remote routes keep their current protocol.",
    zhEffect: "新建的本机 Codex 原生 ChatGPT 账号任务可使用服务器压缩。关闭后，Codex 仍调用同一模型生成摘要。已有线程、受管模型和远程任务保持其原有协议。",
    defaults: NODE_TOGGLE_DEFAULTS["codex-compaction"] },
  builtinTools: { title: "Built-in tool defaults", zh: "内置工具默认值",
    effect: "New tasks can use the enabled document, SSH and collaboration tools where permitted. Project overrides and existing task permissions stay unchanged.",
    zhEffect: "新任务可在许可范围内使用已开启的文档、SSH 和协作工具。项目覆盖和已有任务权限保持不变。", defaults: undefined },
  lsp: { title: "Language tools", zh: "语言工具",
    effect: "New agents may use language tools in supported trusted local projects. Existing tool grants stay unchanged.",
    zhEffect: "新启动的智能体可在支持且受信任的本机项目使用语言工具。已授予的工具权限保持不变。", defaults: NODE_TOGGLE_DEFAULTS.lsp },
  chatEmbedding: { title: "Semantic chat search", zh: "聊天语义搜索",
    effect: "Indexing can send new task messages and search queries to the configured embedding provider. Turning it off lets queued work finish.",
    zhEffect: "开启索引后，可能将新任务消息和搜索词发送给配置的向量模型供应商。关闭后，已入队的索引任务会继续完成。", defaults: NODE_TOGGLE_DEFAULTS.chatEmbedding },
  promptRecommendations: { title: "Next prompt recommendations", zh: "提示推荐",
    effect: "Apply to all clients of this computer. When enabled, the configured auxiliary text model may use recent task messages to suggest the next prompt.",
    zhEffect: "影响连接到这台电脑的所有客户端。开启后，已配置的辅助文本模型可根据最近的任务消息推荐下一条提示。",
    defaults: NODE_TOGGLE_DEFAULTS.promptRecommendations },
  silentEncryptedRetry: { title: "Silent retry for incompatible reasoning history", zh: "加密推理历史不兼容时静默重试",
    effect: "Compatible Backends may retry a rejected turn without the incompatible reasoning history. Applies to new and active sessions.",
    zhEffect: "请求被拒时，支持此设置的后端可移除不兼容的推理历史后重试。对新建和运行中的会话生效。", defaults: NODE_TOGGLE_DEFAULTS.silentEncryptedRetry },
  databaseWarning: { title: "Database size warning", zh: "数据库大小提醒",
    effect: "Changes the startup reminder for this computer. This does not clean up history.",
    zhEffect: "更改这台电脑启动时的数据库大小提醒，不会清理历史记录。", defaults: DEFAULT_DATABASE_WARNING },
  "task-management": { title: "Automatic task archive", zh: "自动归档", effect: "Idle tasks can be archived on the next scan.",
    zhEffect: "下次扫描时可能归档闲置任务。", defaults: DEFAULT_TASK_ARCHIVE_SETTINGS },
  "git-safety": { title: "Git safety snapshots", zh: "Git 安全快照", effect: "Applies from the next turn. All projects may initialize new Git repositories.",
    zhEffect: "下一轮生效。“所有项目”可能新建 Git 仓库。", defaults: DEFAULT_GIT_SAFETY_SETTINGS },
  collaboration: { title: "Worker limits", zh: "协作成员数量和空闲释放",
    effect: "The soft limit cannot exceed the hard limit. Zero minutes disables idle release. Worker permissions stay unchanged.",
    zhEffect: "软上限不得高于硬上限。空闲释放设为 0 分钟时停用。成员权限保持不变。", defaults: DEFAULT_COLLABORATION_LIMITS },
  claudeCompaction: { title: "Claude Code context compaction", zh: "Claude Code 上下文压缩",
    effect: "New Claude Code processes use this threshold. Setting the default clears the override.",
    zhEffect: "新的 Claude Code 进程会使用该阈值。设为默认值时清除自定义设置。",
    defaults: { claudeCodeAutoCompactPct: DEFAULT_CLAUDE_COMPACTION_PCT } },
  piCompaction: { title: "Pi context compaction", zh: "Pi 上下文压缩",
    effect: "Update the default threshold for new and active Pi sessions. Per-model limits and automatic compaction switches stay unchanged.",
    zhEffect: "更新新建和运行中 Pi 会话的默认压缩阈值。单独设置的模型阈值和自动压缩开关保持不变。", defaults: undefined },
  "agent-resources": { title: "Command resources and delegation", zh: "运行资源与任务委派",
    effect: "Applies to new commands and delegations. A depth of 0 removes the depth limit. Existing processes may retain their priority.",
    zhEffect: "适用于新命令和新委派的任务。深度设为 0 时不限制层数。已有进程可能保留当前优先级。", defaults: DEFAULT_AGENT_RESOURCE_SETTINGS },
  "goal-defaults": { title: "Goal limits", zh: "目标限制", effect: "Applies to new goals. A null value removes the corresponding limit.",
    zhEffect: "新目标将使用该设置。空值会移除对应限制。", defaults: DEFAULT_GOAL_SETTINGS }
};
const section = z.enum(Object.keys(entries) as Section[]);
const revision = z.string().regex(/^(0|[1-9]\d{0,19})$/u);
const policyRevision = z.string().regex(/^[a-f0-9]{64}$/u);
const withOptions = ["auxiliary-models", "teammate-default-model"] as const;
const read = z.discriminatedUnion("section", [
  z.strictObject({ section: section.exclude(withOptions) }),
  z.strictObject({ section: z.enum(withOptions), cursor: z.string().regex(/^[a-f0-9]{64}\.\d{1,8}$/u).optional() })
]);
const reviewedSections = ["preferences", "appearance", "builtinTools", "memory", "subagent-models", ...withOptions] as const;
const predictionField = z.strictObject({ promptRecommendations: z.boolean() });
const reset = z.discriminatedUnion("section", [
  z.strictObject({ section: section.exclude(reviewedSections), expectedRevision: revision }),
  z.strictObject({ section: z.enum(reviewedSections).exclude(["preferences"]), expectedRevision: policyRevision })
]);
const update = z.discriminatedUnion("section", [
  z.strictObject({ section: z.literal("preferences"), expectedRevision: policyRevision,
    patch: z.union([patches.preferences.omit({ promptRecommendations: true }), predictionField]) }),
  z.strictObject({ section: z.literal("appearance"), expectedRevision: policyRevision, patch: patches.appearance }),
  z.strictObject({ section: z.literal("teammate-default-model"), expectedRevision: policyRevision, patch: partnerModelPatch }),
  z.strictObject({ section: z.literal("auxiliary-models"), expectedRevision: policyRevision, patch: auxiliaryPatch }),
  z.strictObject({ section: z.literal("subagent-models"), expectedRevision: policyRevision, patch: subagentPatch }),
  z.strictObject({ section: z.literal("memory"), expectedRevision: policyRevision, patch: patches.memory }),
  z.strictObject({ section: z.literal("codex-compaction"), expectedRevision: revision, patch: toggle }),
  z.strictObject({ section: z.literal("builtinTools"), expectedRevision: policyRevision, patch: patches.builtinTools }),
  z.strictObject({ section: z.literal("lsp"), expectedRevision: revision, patch: toggle }),
  z.strictObject({ section: z.literal("chatEmbedding"), expectedRevision: revision, patch: toggle }),
  z.strictObject({ section: z.literal("promptRecommendations"), expectedRevision: revision, patch: toggle }),
  z.strictObject({ section: z.literal("silentEncryptedRetry"), expectedRevision: revision, patch: toggle }),
  z.strictObject({ section: z.literal("databaseWarning"), expectedRevision: revision, patch: patches.databaseWarning }),
  z.strictObject({ section: z.literal("task-management"), expectedRevision: revision, patch: patches["task-management"] }),
  z.strictObject({ section: z.literal("git-safety"), expectedRevision: revision, patch: patches["git-safety"] }),
  z.strictObject({ section: z.literal("collaboration"), expectedRevision: revision, patch: patches.collaboration }),
  z.strictObject({ section: z.literal("claudeCompaction"), expectedRevision: revision, patch: patches.claudeCompaction }),
  z.strictObject({ section: z.literal("piCompaction"), expectedRevision: revision, patch: patches.piCompaction }),
  z.strictObject({ section: z.literal("agent-resources"), expectedRevision: revision, patch: patches["agent-resources"] }),
  z.strictObject({ section: z.literal("goal-defaults"), expectedRevision: revision, patch: patches["goal-defaults"] })
]);
const search = z.strictObject({ query: z.string().trim().min(1).max(200).optional() });
const navigate = search.extend({ page: z.enum(TASK_SETTINGS_PAGES).optional() });
type Change = z.infer<typeof update> | (z.infer<typeof reset> & { patch?: never });
const schema = (input: z.ZodType) => z.toJSONSchema(input, { target: "draft-7", io: "input" });
const tool = (name: string, description: string, input: z.ZodType, readOnly: boolean) => ({
  category: "settings" as const, name, description, inputSchema: schema(input), readOnly
});

export const HELPER_SETTINGS_TOOLS = [
  tool("get_settings_link", "Omit page to list settings pages. Provide one page and an optional public search query. Show the returned Markdown unchanged. The link opens settings only after a click. It cannot change settings, authorize access or complete a sign-in.", navigate, true),
  tool("list_app_settings", "Find settings managed by this task's original node or connected application window. Client preferences stay on their original device.", search, true),
  tool("get_app_settings", "Read one section, its defaults, update fields and revision. Use the revision as expectedRevision. Continue with nextCursor as cursor to read additional options.", z.union([read, pluginRead]), true),
  tool("update_app_settings", "Only on the user's explicit request. First read the section, then supply its expectedRevision and changed fields. Each write needs approval from the original device.", z.union([update, pluginUpdate]), false),
  tool("reset_app_settings", "Reset one section only, using the expectedRevision from get_app_settings. Each reset needs approval from the original device.", z.union([reset, pluginReset]), false)
];
export const HELPER_SETTINGS_ACTIONS = HELPER_SETTINGS_TOOLS.map(item => item.name);

interface Services extends NodeToggleServices {
  plugins?: ExtensionHostSettings;
  rendererSettings?: RendererSettingsCoordinator;
  partnerModels?: () => HelperPartnerModels | undefined;
  auxiliary?: () => AuxiliaryTextRouting | undefined;
  subagents?: () => HelperSubagents | undefined;
  memory?: () => MemorySettingsProjection;
  toolPolicies?: () => ToolPolicySettingsRepository;
  governance: RuntimeGovernanceSettingsRepository;
  archive: () => TaskArchiveManager | undefined;
  databaseWarningChanged?: () => void;
  pi?: () => (PiSettingsProjection & { backendId: string; isCurrent: () => boolean }) | undefined;
  approve: SessionHost["requestOwnerToolApproval"];
  applyPriority: (priority: ManagedProcessPriority, assertCurrent: () => void) => Promise<void>;
  locale: () => string;
}
interface Owner {
  connection: ConnectionRecord;
  assertCurrent: () => void;
  canUpdate: boolean;
  serverId?: string;
}
const denied = () => new SessionHelperError("PERMISSION_DENIED", "The owner did not approve this setting change.");
const invalid = () => new SessionHelperError("INVALID_ARGS", "Read the section first and use its exact fields and revision.");
const changed = () => new SessionHelperError("PRECONDITION_FAILED", "Settings changed. Read the section again.");

function parse<T>(shape: z.ZodType<T>, input: unknown): T {
  const result = shape.safeParse(input);
  if (!result.success) throw invalid();
  return result.data;
}

function parseChange(name: string, args: unknown): Change {
  if (name === "reset_app_settings") return parse(reset, args);
  if (name !== "update_app_settings") throw invalid();
  const change = parse(update, args);
  if (!Object.keys(change.patch).length) throw invalid();
  return change;
}

export class SessionHelperSettings {
  readonly #pending = new Set<string>();
  #auxiliaryReview = 0;

  constructor(private readonly services: Services) {}

  available(id: string, connectionId?: string): boolean {
    if (pluginSection(id)) return pluginSections(this.services, undefined, false).some(row => row.section === id);
    if (isRendererSetting(id)) return !!this.services.rendererSettings?.available(connectionId);
    if (id === "teammate-default-model") return !!this.services.partnerModels?.();
    if (id === "auxiliary-models") return !!this.services.auxiliary?.();
    if (id === "subagent-models") return hasSubagentSettings(this.services.subagents?.());
    if (id === "memory") return !!this.services.memory;
    if (id === "builtinTools") return !!Object.keys(this.services.toolPolicies?.().builtinDefaults().defaults ?? {}).length;
    if (isNodeToggle(id)) return !!captureNodeToggle(this.services, id);
    if (id === "task-management") return !!this.services.archive();
    if (id === "piCompaction") return !!this.services.pi?.();
    return Object.hasOwn(entries, id);
  }

  #pi() {
    const target = this.services.pi?.();
    if (!target) throw new SessionHelperError("HOST_NOT_READY", "The managed Pi backend is unavailable.");
    return target;
  }

  #defaults(id: Section) {
    if (id === "teammate-default-model") return readPartnerModel(this.services.partnerModels?.()).defaults;
    if (id === "subagent-models") return readSubagentPreferences(this.services.store, this.services.subagents?.()).defaults;
    if (id === "memory") return this.#memory().defaults;
    if (id === "builtinTools") return this.services.toolPolicies?.().builtinDefaults().defaults;
    return id === "piCompaction" ? { piAutoCompactPct: this.#pi().defaultThreshold } : entries[id].defaults;
  }

  #describe(id: Section, canUpdate: boolean) {
    const { zh, title, effect, zhEffect } = entries[id];
    const chinese = this.services.locale() === "zh-CN";
    return { section: id, title: chinese ? zh : title, effect: chinese ? zhEffect : effect,
      scope: isRendererSetting(id) ? "original_client" : "local_node",
      canUpdate, canReset: canUpdate && id !== "preferences", requiresOwnerApproval: true };
  }

  #memory() {
    const target = this.services.memory?.();
    if (!target) throw new SessionHelperError("HOST_NOT_READY", "Memory settings are unavailable.");
    return readMemoryPreferences(this.services.store, target);
  }

  #snapshot(id: Section) {
    if (isRendererSetting(id)) throw changed();
    const { governance } = this.services;
    if (id === "teammate-default-model") return readPartnerModel(this.services.partnerModels?.());
    if (id === "auxiliary-models") return readAuxiliaryPreferences(this.services.auxiliary?.());
    if (id === "subagent-models") return readSubagentPreferences(this.services.store, this.services.subagents?.());
    if (id === "memory") return this.#memory();
    if (id === "builtinTools") {
      const current = this.services.toolPolicies?.().builtinDefaults();
      if (!current || !Object.keys(current.defaults).length) throw new SessionHelperError("HOST_NOT_READY", "Built-in tool defaults are unavailable.");
      return current;
    }
    if (isNodeToggle(id)) {
      if (!this.available(id)) throw new SessionHelperError("HOST_NOT_READY", "The requested setting is unavailable.");
      return readNodeToggle(this.services.store, id);
    }
    if (id === "piCompaction") {
      const target = this.#pi();
      return readPiCompaction(this.services.store, target.backendId, target.defaultThreshold);
    }
    if (id === "databaseWarning") {
      const current = readDatabaseWarning(this.services.store);
      if (!current) throw new SessionHelperError("HOST_NOT_READY", "Database warning settings are unreadable.");
      return { ...current, customizedKeys: Object.keys(current.overrides) };
    }
    if (id === "task-management") {
      const current = this.services.archive()?.state();
      if (!current?.settings) throw new SessionHelperError("HOST_NOT_READY", "The task archive is unavailable.");
      const { enabled, days } = current.settings, value = { enabled, days };
      return { value, overrides: Object.fromEntries(Object.entries(value).filter(([key, item]) =>
        item !== DEFAULT_TASK_ARCHIVE_SETTINGS[key as keyof typeof value])), revision: String(current.revision) };
    }
    if (id === "collaboration") {
      const { value, overrides, revision } = governance.collaborationSnapshot();
      const { workerSoftLimit, workerHardLimit, workerIdleReleaseMinutes } = value;
      return { value: { workerSoftLimit, workerHardLimit, workerIdleReleaseMinutes },
        overrides: Object.fromEntries(Object.entries(overrides).filter(([key]) => Object.hasOwn(DEFAULT_COLLABORATION_LIMITS, key))),
        revision: String(revision) };
    }
    const current = id === "git-safety" ? governance.gitSafetySnapshot()
      : id === "claudeCompaction" ? governance.compactionSnapshot()
      : id === "agent-resources" ? governance.agentResourceSnapshot() : governance.goalSnapshot();
    return { value: current.value, overrides: current.overrides, revision: String(current.revision) };
  }

  async #read(input: z.infer<typeof read>, owner: Owner, sessionId: string, signal?: AbortSignal) {
    const id = input.section;
    if (isRendererSetting(id)) {
      const { snapshot } = await readRenderer(this.services, owner, sessionId, id, signal);
      owner.assertCurrent();
      const shape = z.strictObject(Object.fromEntries(Object.entries(patches[id].shape)
        .filter(([key]) => key !== "promptRecommendations" && Object.hasOwn(snapshot.value, key))));
      const patchSchema = schema("promptRecommendations" in snapshot.value ? z.union([shape, predictionField]) : shape);
      return { ...this.#describe(id, owner.canUpdate), ...snapshot, patchSchema };
    }
    const snapshot = this.#snapshot(id);
    const preview = id === "task-management" ? await this.services.archive()?.preview(undefined, owner.assertCurrent) : undefined;
    owner.assertCurrent();
    if (id === "task-management" && (!preview || String(preview.state.revision) !== snapshot.revision)) throw changed();
    const shape = id === "builtinTools" || id === "memory" || id === "subagent-models"
      ? z.strictObject(Object.fromEntries(Object.entries(patches[id].shape).filter(([key]) => Object.hasOwn(snapshot.value, key)))) : patches[id];
    return { ...this.#describe(id, owner.canUpdate), ...snapshot,
      defaults: "defaults" in snapshot ? snapshot.defaults : this.#defaults(id), patchSchema: schema(shape),
      ...(input.section === "teammate-default-model" && partnerModelOptions(this.services.partnerModels?.(), input.cursor)),
      ...(input.section === "auxiliary-models" && auxiliaryOptions(this.services.auxiliary!()!, input.cursor)),
      ...(preview && { preview: { candidateCount: preview.candidateCount, keptCount: preview.keptCount, protectionReady: preview.protectionReady } }) };
  }

  #commit(change: Change, piPatch?: PiSettingsPatch, approvedSubagentModel?: ReturnType<typeof planSubagentChange>["next"],
    auxiliary?: ReturnType<typeof planAuxiliaryChange>, partner?: ReturnType<typeof planPartnerModel>) {
    const { governance } = this.services;
    if (change.section === "teammate-default-model") {
      if (!partner) throw changed();
      return partner.commit();
    }
    if (change.section === "auxiliary-models") {
      if (!auxiliary) throw changed();
      auxiliary.commit();
      return;
    }
    if (change.section === "subagent-models") {
      const current = planSubagentChange(this.services.store, this.services.subagents?.(), change.patch);
      if (JSON.stringify(current.next) !== JSON.stringify(approvedSubagentModel)) throw changed();
      return current.commit();
    }
    if (change.section === "memory") {
      const target = this.services.memory?.();
      if (!target) throw changed();
      return commitHelperMemory(this.services.store, target, change.patch);
    }
    if (change.section === "builtinTools") {
      const policies = this.services.toolPolicies?.();
      if (!policies) throw changed();
      policies.applyBuiltinDefaults(change.patch);
      return;
    }
    const expected = BigInt(change.expectedRevision);
    switch (change.section) {
      case "codex-compaction":
      case "lsp":
      case "chatEmbedding":
      case "promptRecommendations":
      case "silentEncryptedRetry":
        commitNodeToggle(this.services.store, change.section, change.patch?.enabled);
        break;
      case "databaseWarning":
        commitDatabaseWarning(this.services.store, change.patch, expected);
        break;
      case "task-management": {
        const archive = this.services.archive();
        const previous = archive?.state().settings;
        if (!archive || !previous) throw changed();
        archive.commitPolicy(change.patch
          ? { enabled: previous.enabled, days: previous.days, ...change.patch } : DEFAULT_TASK_ARCHIVE_SETTINGS, expected);
        break;
      }
      case "git-safety":
        if (change.patch) governance.updateGitSafety(change.patch, expected);
        else governance.resetGitSafety(expected);
        break;
      case "collaboration":
        if (change.patch) governance.updateCollaboration(change.patch, expected);
        else governance.resetCollaborationLimits(expected);
        break;
      case "claudeCompaction":
        governance.setClaudeCompactionPct(change.patch?.claudeCodeAutoCompactPct, expected);
        break;
      case "piCompaction":
        if (!piPatch) throw changed();
        commitPiSettings(this.services.store, piPatch);
        break;
      case "goal-defaults":
        if (change.patch) governance.updateGoal(change.patch, expected);
        else governance.resetGoal(expected);
        break;
      case "agent-resources":
        if (change.patch) governance.updateAgentResource(change.patch, expected);
        else governance.resetAgentResource(expected);
        break;
    }
  }

  async call(name: string, args: Readonly<Record<string, unknown>>, context: BridgeToolCallContext, owner: Owner, signal?: AbortSignal) {
    owner.assertCurrent();
    if (name === "get_settings_link") {
      const { page, query } = parse(navigate, args);
      if (!page) return { pages: TASK_SETTINGS_PAGES, instruction: "Choose one page. Desktop-only options depend on the target computer." };
      const deviceId = owner.serverId;
      if (!deviceId) throw new SessionHelperError("CAPABILITY_NOT_AVAILABLE", "The original settings node is unavailable.");
      if (query && containsRecognizedCredential(query)) throw invalid();
      let url: string;
      try { url = buildTaskSettingsLink({ page, deviceId, query }); }
      catch { throw new SessionHelperError("INVALID_ARGS", "Choose a settings page and an optional short public query."); }
      const label = this.services.locale() === "zh-CN" ? "打开设置" : "Open settings";
      return { deviceId, page, url, markdown: "[" + label + "](" + url + ")",
        instruction: "Show markdown unchanged. The user has not opened the link or changed any settings." };
    }
    if (name === "list_app_settings") {
      const term = parse(search, args).query?.toLowerCase();
      const standard = section.options.filter(id => this.available(id, owner.connection.id))
        .filter(id => !term || [id, entries[id].title, entries[id].zh].join(" ").toLowerCase().includes(term)).map(id => this.#describe(id, owner.canUpdate));
      return { sections: [...standard, ...pluginSections(this.services, term, owner.canUpdate)] };
    }
    if (name === "get_app_settings" && pluginSection(args.section)) return callPluginSettings(this.services, owner, context, name, args);
    if (name === "get_app_settings") return this.#read(parse(read, args), owner, context.sessionId, signal);
    if (!owner.canUpdate) throw denied();
    const { requestIdentity, effectIdentity, inputQueueItem: input } = context;
    if (!input || !requestIdentity || !effectIdentity || !/^[a-f0-9]{64}$/u.test(requestIdentity)
      || !/^[a-f0-9]{64}$/u.test(effectIdentity)) throw denied();
    const id = "helper-settings-" + requestIdentity;
    if (this.#pending.has(id)) throw new SessionHelperError("REQUEST_PENDING", "The original setting request is still in progress.");
    this.#pending.add(id);
    try {
      if (pluginSection(args.section)) return await callPluginSettings(this.services, owner, context, name, args, id, signal);
      const change = parseChange(name, args);
      const { store } = this.services, { connection, assertCurrent } = owner;
      const body = { change, effectIdentity, sessionId: context.sessionId, targetId: context.targetId,
        generation: context.generation, inputId: input.id, runId: input.runId, attemptId: input.attemptId };
      if (isRendererSetting(change.section)) {
        const result = await changeRenderer(this.services, owner, { id, kind: name, body }, change.section, signal);
        assertCurrent();
        if (!result.value.approved) throw denied();
        return { ...this.#describe(change.section, true), ...result.value, operationId: id, replayed: result.replayed };
      }
      let approved = false;
      let project: ReturnType<typeof commitHelperMemory> | undefined;
      let approvedSubagentModel: ReturnType<typeof planSubagentChange>["next"] | undefined;
      let auxiliary: ReturnType<typeof planAuxiliaryChange> | undefined;
      let partner: ReturnType<typeof planPartnerModel> | undefined;
      const target = isNodeToggle(change.section) ? captureNodeToggle(this.services, change.section) : undefined;
      const pi = change.section === "piCompaction" ? this.#pi() : undefined;
      const piPatch = pi && change.section === "piCompaction" ? create(PiSettingsPatchSchema, {
        backendId: pi.backendId, autoCompactionThresholdPercent: change.patch?.piAutoCompactPct,
        resetAutoCompactionThresholdPercent: !change.patch
      }) : undefined;
      if (!store.findOperation(id)) {
        if (isNodeToggle(change.section) && !target) throw new SessionHelperError("HOST_NOT_READY", "The requested setting is unavailable.");
        const before = this.#snapshot(change.section);
        if (before.revision !== change.expectedRevision) throw changed();
        if ((change.section === "builtinTools" || change.section === "memory") && change.patch
          && Object.keys(change.patch).some(key => !Object.hasOwn(before.value, key))) throw invalid();
        if (change.section === "memory" && change.patch) checkMemoryPatch(this.#memory().value, change.patch);
        const spec = entries[change.section], zh = this.services.locale() === "zh-CN";
        if (change.section === "subagent-models") {
          approvedSubagentModel = planSubagentChange(store, this.services.subagents?.(), change.patch).next;
        }
        if (change.section === "auxiliary-models") auxiliary = planAuxiliaryChange(this.services.auxiliary?.(), change.patch);
        if (change.section === "teammate-default-model") partner = planPartnerModel(this.services.partnerModels?.(), change.patch);
        const next = partner?.proposed ?? auxiliary?.proposed ?? approvedSubagentModel
          ?? (change.patch ? { ...before.value, ...change.patch } : this.#defaults(change.section));
        if (change.section === "collaboration" && change.patch) {
          const limits = { ...this.services.governance.collaboration(), ...change.patch };
          if (limits.workerSoftLimit > limits.workerHardLimit) throw invalid();
        }
        approved = await this.services.approve({
          id: "helper-settings-permission-" + randomUUID(), queueId: input.id, connectionId: connection.id,
          generation: context.generation, tool: name, risk: "high", assertCurrent,
          title: change.patch ? (zh ? "修改这台电脑的设置？" : "Change settings on this computer?")
            : (zh ? "恢复这台电脑的默认设置？" : "Restore defaults on this computer?"),
          summary: [zh ? spec.zh : spec.title, zh ? spec.zhEffect : spec.effect,
            (zh ? "当前值 " : "Current ") + JSON.stringify(auxiliary?.current ?? before.value),
            (zh ? "新值 " : "Proposed ") + JSON.stringify(next)].join("\n")
        }, signal);
      }
      assertCurrent();
      const operation = { id, kind: name, body };
      const commit = () => {
        assertCurrent();
        if (!approved) return { approved: false as const };
        if (pi && !pi.isCurrent() || target && !target.isCurrent() || this.#snapshot(change.section).revision !== change.expectedRevision) throw changed();
        project = this.#commit(change, piPatch, approvedSubagentModel, auxiliary, partner);
        return { approved: true as const, ...this.#snapshot(change.section) };
      };
      const commitPartner = () => {
        // The Partner directory owns a separate database. A durable claim
        // must precede its mutation, even when both commits are synchronous.
        const claim = store.claimAuthorizedDeferredEffectOperation<ReturnType<typeof commit>>(connection.id, connection.authKeyDigest, operation);
        if (!claim.claimed) return claim;
        try {
          return store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, id, claim.operation.bodyHash, commit);
        } catch (error) {
          store.failEffectOperation(id, claim.operation.bodyHash, new Error("The Partner default setting receipt was not confirmed."));
          if (project) throw new SessionHelperError("DELIVERY_UNKNOWN", "Check the Partner default before another change. Do not retry automatically.");
          throw error;
        }
      };
      const execution = approved && partner ? commitPartner() : approved && auxiliary && auxiliary.proposed.length
        ? await testAndCommitAuxiliary(store, connection, operation, async () => {
          const review = ++this.#auxiliaryReview;
          await auxiliary.test(() => {
            assertCurrent();
            store.authorizeConnection(connection.id, connection.authKeyDigest);
            if (review !== this.#auxiliaryReview || signal?.aborted) throw changed();
          }, signal);
        }, commit)
        : store.runAuthorizedOperation(connection.id, connection.authKeyDigest, operation, commit);
      const saved = execution.value;
      if (!saved.approved) throw denied();
      let liveProjection: "applied" | "partial" | "deferred" | undefined;
      if (!execution.replayed) {
        auxiliary?.invalidate();
        if (project) liveProjection = await project(assertCurrent);
        if (target?.apply) {
          liveProjection = await target.apply(() => {
            assertCurrent();
            if (!target.isCurrent() || this.#snapshot(change.section).revision !== saved.revision) throw changed();
          }) ? "applied" : "partial";
        }
        if (change.section === "databaseWarning") this.services.databaseWarningChanged?.();
        if (change.section === "task-management") this.services.archive()?.publishPolicyChange();
        if (pi && piPatch) {
          liveProjection = await reconcilePiSettings(store, pi, piPatch, () => {
            assertCurrent();
            if (!pi.isCurrent() || this.#snapshot("piCompaction").revision !== saved.revision) throw changed();
          }) ? "applied" : "partial";
        }
        if (change.section === "agent-resources" && (!change.patch || change.patch.processPriority !== undefined)) {
          const priority = change.patch?.processPriority ?? DEFAULT_AGENT_RESOURCE_SETTINGS.processPriority;
          await this.services.applyPriority(priority, () => {
            assertCurrent();
            if (this.#snapshot("agent-resources").revision !== saved.revision) throw changed();
          });
        }
      }
      assertCurrent();
      const current = (change.section === "subagent-models" || change.section === "teammate-default-model")
        && !execution.replayed && project ? this.#snapshot(change.section) : undefined;
      if (current && JSON.stringify(current.value) !== JSON.stringify(saved.value)) throw changed();
      return { ...this.#describe(change.section, owner.canUpdate), ...saved, ...current, operationId: id, replayed: execution.replayed,
        ...(liveProjection && { liveProjection }) };
    } finally { this.#pending.delete(id); }
  }
}
