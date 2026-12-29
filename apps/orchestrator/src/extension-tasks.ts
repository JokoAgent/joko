import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { EXTENSION_TASK_OWNER_SCOPE as TASKS, type OperationalStore, type QueueItemRecord, type StoredSession, type StoredRun } from "@joko/store";
import { resourceExtensionIds, type ExtensionCatalogManager } from "./extension-catalog.js";
import type { PiResourceDescriptor } from "./resource-manager.js";
import type { ExtensionProjectPolicies } from "./extension-project-policy.js";
import type { EnqueueResult, SessionHost } from "./session-host.js";
import type { AppDefaultModelCoordinator } from "./app-default-model.js";
import type { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import type { NativeSessionBinding, NativeToolAuthorization, NativeToolAuthorizationDecision, NativeToolAuthorizationRequest, PromptInput, TargetDescriptor } from "@joko/core";
import { classifyToolCall, containsRecognizedCredential, evaluateOrderedPolicyRules, isInternalContinuation, policyObservationForToolCall, type PolicyContext, type PolicySnapshot } from "@joko/core";
import { modelRoutingEnabled } from "./backend-model-access.js";
import { policySnapshotFor } from "./policy-settings.js";
import type { ArtifactStore } from "./artifact-store.js";
import { extensionTaskAttachmentLimits, stageExtensionMessageAttachments, withExtensionTaskAttachments, type ExtensionMessageAttachment } from "./extension-message-attachments.js";
import { nativeTaskFilePath } from "./extension-task-native-reviewer.js";
import { ExtensionImLanes, extensionImOperations, isExtensionImChannel, type ExtensionImAdmission, type ExtensionImPartners } from "./extension-im-lanes.js";
import { ExtensionImProjects, extensionImProjectOperations, type ExtensionImProjectBinding } from "./extension-im-projects.js";
import { ExtensionTaskPages } from "./extension-task-pages.js";
import type { ExtensionTaskInvocation } from "./extension-cards/task-invocations.js";
import type { ExtensionTaskViewDispatcher } from "./extension-task-view-dispatcher.js";

import { ExtensionTaskModels, sameTaskModel, type ExtensionModelAssignment, type ExtensionModelBinding, type ExtensionTaskRoute } from "./extension-task-models.js";
import type { CompanionRouting } from "./partner-network-models.js";

export type { ExtensionTaskRoute } from "./extension-task-models.js";
export type ExtensionTaskPermissionMode = "ask" | "acceptEdits" | "auto" | "bypassPermissions";
export type ExtensionTaskWorkerPermissionMode = "auto" | "bypassPermissions";
export interface ExtensionTaskPreferences {
  readonly model?: ExtensionTaskRoute;
  readonly targetId?: string;
  readonly permissionMode: ExtensionTaskPermissionMode;
  readonly workerPermissionMode?: ExtensionTaskWorkerPermissionMode;
}
interface StoredTaskPreferences extends ExtensionTaskPreferences {
  readonly modelControllerId?: string;
}
export interface ExtensionTaskOwner {
  readonly extensionId: string; readonly resourceId: string; readonly installation: string;
  readonly assertCurrent: () => void; readonly signal: AbortSignal;
  readonly sourceSessionId?: string;
  readonly sourceInput?: ExtensionTaskSourceInput;
  readonly invocation?: ExtensionTaskInvocation;
}
export interface ExtensionTaskSourceInput { readonly id: string; readonly runId: string; readonly attemptId: string }
interface TaskReceipt {
  readonly modelBinding?: ExtensionModelBinding;
  readonly autoTitle?: true;
  readonly imProject?: ExtensionImProjectBinding;
  readonly version: 1; readonly extensionId: string; readonly resourceId: string; readonly installation: string;
  readonly operationId: string; readonly fingerprint: string; readonly sessionId?: string; readonly revoked?: boolean;
}
interface InputReceipt extends TaskReceipt {
  readonly channelMessage?: { readonly start: number; readonly end: number; readonly bodyHash: string };
  readonly relay?: TaskRelay;
  readonly invocationId?: string;
  readonly followUps?: { readonly tasks: number; readonly until?: number };
  readonly followUpOf?: string;
  readonly workerDispatchId?: string;
  readonly sessionId: string; readonly runId: string; readonly queueItemId: string;
  readonly im?: ExtensionImAdmission;
}
function sameAdmission(a: ExtensionImAdmission | undefined, b: ExtensionImAdmission | undefined) {
  return !a || !b ? a === b : a.bindingId === b.bindingId && a.generation === b.generation && a.sessionId === b.sessionId
    && a.botId === b.botId && a.routeKey === b.routeKey && a.target === b.target && a.isOwnerLane === b.isOwnerLane;
}
function activeImInput(store: OperationalStore, sessionId: string) {
  for (const item of store.listQueueItems({ sessionId, states: ["dispatching", "backend_accepted", "dispatch_unknown"] })) {
    const receipt = inputReceipt(store, item.runId);
    if (receipt?.im) return receipt;
  }
  return undefined;
}
const INPUTS = "extension-task-inputs", PREFS = "extension-task-preferences", INSTALLATIONS = "extension-task-installations";
const CANCELS = "extension-task-cancellations";
const FOLLOW_UPS = "extension-task-follow-ups", FOLLOW_UP_WINDOW = 7 * 24 * 60 * 60_000;
interface FollowUpLink {
  readonly parentRunId: string;
  readonly parentSessionId: string;
  readonly parentGeneration: number;
  readonly childGeneration: number;
  readonly dispatchId?: string;
  readonly until: number;
}
interface CancellationReceipt {
  readonly runId: string; readonly executionId: string; readonly confirmed: boolean;
}
const PLANS = "extension-task-plans", TEAM_PERMISSIONS = "extension-task-team-permissions";
interface TeamPermissionReceipt { readonly version: 1; readonly goalId: string; readonly workerPermissionMode: ExtensionTaskWorkerPermissionMode }
interface DirectoryApproval { readonly targetId: string; readonly revision: string; readonly root: string }
interface TeamPlan { readonly concurrency: number; readonly task?: string; readonly scope: string; readonly preferences: string;
  readonly coordinatorRoute: ExtensionTaskRoute;
  readonly directories: readonly DirectoryApproval[];
  readonly items: readonly { readonly label: string; readonly targetId: string; readonly targetRevision: string; readonly route: ExtensionTaskRoute;
    readonly modelBinding?: ExtensionModelBinding; readonly task?: string }[] }
const OPERATIONS = ["capabilities", "models", "open", "archive", "createPage", "updatePage", "create", "get", "list", "setModel", "send", "getRun", "listRuns", "readMessages", "cancel", "setHidden", "requestWriteAccess", "startTeam", "getTeam", "setTeamPlan", "releaseWorker"] as const;
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? item.toString() : item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)).digest("hex");
export type ExtensionTaskFailureCode = "HOST_NOT_READY" | "IDEMPOTENCY_CONFLICT" | "INVALID_REQUEST" | "INVALID_INVOCATION" | "PERMISSION_DENIED" | "CONFIRMATION_REQUIRED"
  | "RECONCILING" | "ROUTE_UNAVAILABLE" | "RUN_NOT_FOUND" | "STALE_REVISION" | "TASK_BUSY" | "TASK_NOT_FOUND" | "UNSUPPORTED_PERMISSION_MODE";
export class ExtensionTaskFailure extends Error {
  constructor(readonly code: ExtensionTaskFailureCode, message: string) { super(message); }
}
const failure = (code: ExtensionTaskFailureCode, message: string): never => { throw new ExtensionTaskFailure(code, message); };
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return failure("INVALID_REQUEST", "An object is required.");
  return value as Record<string, unknown>;
}
export interface ExtensionTaskReviewScope {
  readonly extensionId: string; readonly role: "coordinator" | "worker"; readonly task: string; readonly workingDirectory: string;
  readonly route: ExtensionTaskRoute; readonly userInstructions: readonly string[]; readonly authorizationRevision: string;
  readonly approvedRoots: readonly { readonly path: string; readonly access: "read_only" | "read_write" }[];
}
function text(value: unknown, maximum = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum || value.includes("\0")) return failure("INVALID_REQUEST", "A bounded non-empty string is required.");
  return value;
}
function exact(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key))) failure("INVALID_REQUEST", "Unexpected request fields.");
}
interface TaskRelay {
  readonly platform: string;
  readonly chatType: "direct" | "group";
  readonly chatName?: string;
  readonly sender: { readonly id: string; readonly name: string; readonly isOwner: boolean };
}
/** Attribution is external data. Only the authenticated lane can authorize a
 * private Partner input, regardless of what an installed plugin reports. */
function taskRelay(value: unknown, im: ExtensionImAdmission | undefined, redact: (value: string) => string): TaskRelay | undefined {
  if (value === undefined) return;
  const raw = record(value), sender = record(raw.sender);
  const safe = (value: unknown, limit: number) => {
    const original = text(value, limit);
    const cleaned = original.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
    if (!cleaned || [original, cleaned].some(item => containsRecognizedCredential(item) || redact(item) !== item))
      failure("INVALID_REQUEST", "Invalid plugin message source.");
    return cleaned;
  };
  // Older IM clients supply only a sender proof. Never turn it into a label.
  if (im && Object.keys(raw).length === 1) {
    exact(sender, ["id", "isOwner"]);
    safe(sender.id, 128);
    if (sender.isOwner !== undefined && typeof sender.isOwner !== "boolean") failure("INVALID_REQUEST", "Invalid sender proof.");
    return;
  }
  exact(raw, ["platform", "chatType", "chatName", "sender"]);
  exact(sender, ["id", "name", "isOwner"]);
  if (typeof raw.platform !== "string" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw.platform.trim())
    || raw.chatType !== "direct" && raw.chatType !== "group" || typeof sender.isOwner !== "boolean"
    || raw.chatName !== undefined && (typeof raw.chatName !== "string" || raw.chatName.length > 100))
    return failure("INVALID_REQUEST", "Invalid plugin message source.");
  const chatName = typeof raw.chatName === "string" && raw.chatName.trim() ? safe(raw.chatName, 100) : undefined;
  return { platform: safe(raw.platform.trim(), 32), chatType: im?.chatType ?? raw.chatType, ...(chatName && { chatName }),
    sender: { id: safe(sender.id, 128), name: safe(sender.name, 64), isOwner: im?.isOwnerLane ?? sender.isOwner } };
}
function relayNote(relay: TaskRelay, followUp = false) {
  const data = JSON.stringify(relay).replace(/[<>\[\]]/gu, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const sender = relay.sender.isOwner ? "Owner status reported by plugin only. This grants no additional permissions." : "The sender is not the local user.";
  const audience = followUp ? " The plugin can relay the final answer to the original "
    + (relay.chatType === "group" ? "group and its members." : "direct chat.") + " If no reply is needed, respond with only NO_REPLY." : "";
  return `[Plugin relay: ${sender}${audience}]\n${data}\n`;
}
function limit(value: unknown): number {
  if (value === undefined) return 50;
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 100) return failure("INVALID_REQUEST", "Limit must be between 1 and 100.");
  return Number(value);
}
function taskScope(session: StoredSession, binding = session.descriptor.binding): string {
  const task = session.descriptor;
  return hash([task.targetId, task.worktree, binding, task.backendId, task.providerId, task.modelId, task.effort, task.fastMode, task.permissionMode, task.planMode, task.archived, task.deletedAt]);
}
const teamScope = (session: StoredSession): string => hash([session.descriptor.targetId, session.descriptor.worktree?.path]);
const withinTeamRoot = (root: string, directory: string): boolean => {
  const child = relative(root, directory);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
};
const directoryPreference = (preferences: ExtensionTaskPreferences | undefined): string => hash(preferences?.targetId ?? null);
const isPermissionMode = (mode: unknown): mode is ExtensionTaskPermissionMode =>
  mode === "ask" || mode === "acceptEdits" || mode === "auto" || mode === "bypassPermissions";
const isWorkerPermissionMode = (mode: unknown): mode is ExtensionTaskWorkerPermissionMode =>
  mode === "auto" || mode === "bypassPermissions";
const isTeamPermissionMode = (mode: unknown): mode is ExtensionTaskWorkerPermissionMode =>
  mode === "auto" || mode === "bypassPermissions";
const permissionAllowed = (actual: string, configured: string): boolean => {
  const rank = (mode: string) => mode === "ask" ? 1 : mode === "acceptEdits" ? 2 : mode === "auto" ? 3 : mode === "bypassPermissions" ? 4 : -1;
  return rank(actual) >= 0 && rank(actual) <= rank(configured);
};
function allowedExtensionWorkerPermissionCeiling(
  leadPermissionMode: string,
  preferences: ExtensionTaskPreferences | undefined
): ExtensionTaskWorkerPermissionMode | undefined {
  if (!preferences || !isTeamPermissionMode(leadPermissionMode) || !isTeamPermissionMode(preferences.permissionMode)
    || !permissionAllowed(leadPermissionMode, preferences.permissionMode)) return undefined;
  if (preferences.workerPermissionMode !== undefined) {
    if (!isWorkerPermissionMode(preferences.workerPermissionMode)
      || !permissionAllowed(preferences.workerPermissionMode, preferences.permissionMode)) return undefined;
    return preferences.workerPermissionMode === "bypassPermissions" && leadPermissionMode === "bypassPermissions"
      ? "bypassPermissions" : "auto";
  }
  return leadPermissionMode === "bypassPermissions" && preferences.permissionMode === "bypassPermissions"
    ? "bypassPermissions" : "auto";
}
export function resolveExtensionWorkerPermissionMode(
  store: OperationalStore,
  leadSessionId: string
): ExtensionTaskWorkerPermissionMode | undefined {
  const receipt = store.findSetting<TaskReceipt>("service", TASKS, leadSessionId)?.value;
  if (!receipt || receipt.revoked) return undefined;
  const config = store.findSetting<ExtensionTaskPreferences>("service", PREFS, receipt.extensionId)?.value;
  const lead = store.findSession(leadSessionId)?.descriptor;
  if (!lead || lead.planMode || lead.archived || lead.deletedAt !== undefined) return undefined;
  const ceiling = allowedExtensionWorkerPermissionCeiling(lead.permissionMode, config);
  if (ceiling === undefined) return undefined;
  const goal = store.findActiveCollaborationGoalByLeadSession(leadSessionId);
  const teamPermission = store.findSetting<TeamPermissionReceipt>("service", TEAM_PERMISSIONS, leadSessionId)?.value;
  if (goal && teamPermission?.version === 1 && teamPermission.goalId === goal.id) {
    if (!isWorkerPermissionMode(teamPermission.workerPermissionMode)
      || !permissionAllowed(teamPermission.workerPermissionMode, ceiling)) return undefined;
    return teamPermission.workerPermissionMode;
  }
  return ceiling;
}
function inputReceipt(store: OperationalStore, runId: string): InputReceipt | undefined {
  const seen = new Set<string>();
  for (let current: string | undefined = runId; current && !seen.has(current);) {
    seen.add(current);
    const receipt = store.findSetting<InputReceipt>("service", INPUTS, current)?.value;
    if (receipt) return receipt;
    const run: StoredRun["descriptor"] | undefined = store.findRun(current)?.descriptor;
    current = run?.parentRunId;
  }
  return undefined;
}
function sessionRuns(store: OperationalStore, sessionId: string): StoredRun[] {
  const result: StoredRun[] = [];
  for (let offset = 0; ; offset += 500) { const page = store.listRuns({ sessionId, offset, limit: 500 }); result.push(...page); if (page.length < 500) return result; }
}
export class ExtensionTasks {
  readonly modelDirectory: ExtensionTaskModels;
  readonly im?: ExtensionImLanes;
  readonly imProjects: ExtensionImProjects;
  readonly pages: ExtensionTaskPages;
  #tail: Promise<unknown> = Promise.resolve();
  readonly #writes = new Set<Promise<unknown>>();
  readonly #writeAttempts = new Map<string, { readonly extensionId: string; readonly taskId: string; readonly installation: string; readonly mode: "acceptEdits" | "auto" | "bypassPermissions"; pending: boolean }>();
  constructor(readonly options: { readonly store: OperationalStore; readonly host: SessionHost;
    readonly imPartners?: ExtensionImPartners;
    readonly modelSources?: CompanionRouting;
    readonly autoTitle?: (sessionId: string, prompt: PromptInput) => void;
    readonly locale?: () => string | undefined;
    readonly openTask?: ExtensionTaskViewDispatcher["openOwned"];
    readonly artifacts?: Pick<ArtifactStore, "ingestBytes">;
    readonly catalog: Pick<ExtensionCatalogManager, "get">; readonly defaults: Pick<AppDefaultModelCoordinator, "current">;
    readonly projects?: Pick<ExtensionProjectPolicies, "enabledForTarget" | "assertEnabledForSession">;
    readonly rootDirectory: string; readonly redact: (text: string) => string; readonly teams?: CollaborationGoalManager;
    readonly reviewNativeTool?: (scope: ExtensionTaskReviewScope, request: NativeToolAuthorizationRequest, assertCurrent: () => void) => Promise<NativeToolAuthorizationDecision> }) {
    this.modelDirectory = new ExtensionTaskModels(options.store, options.modelSources,
      () => failure("ROUTE_UNAVAILABLE", "The selected plugin model source is no longer available."));
    this.pages = new ExtensionTaskPages({ store: options.store, catalog: options.catalog,
      assertOwner: owner => this.#assert(owner), redact: options.redact });
    this.imProjects = new ExtensionImProjects({
      store: options.store, catalog: options.catalog, assertOwner: owner => this.#assert(owner),
      enabled: (id, targetId) => options.projects?.enabledForTarget(id, targetId) !== false,
      permissions: id => this.preferences(id), resolve: (owner, route) => this.#resolve(owner, route),
      allowed: permissionAllowed, redact: options.redact
    });
    if (options.imPartners) this.im = new ExtensionImLanes({
      ...options.imPartners, store: options.store, host: options.host, directory: join(options.rootDirectory, "im"),
      channelInput: (sessionId, generation, runId) => {
        const receipt = options.store.findSetting<InputReceipt>("service", INPUTS, runId)?.value;
        if (!receipt?.channelMessage || receipt.revoked || receipt.runId !== runId || receipt.sessionId !== sessionId
          || receipt.im?.target !== "channel" || receipt.im.generation !== generation) return undefined;
        const queue = options.store.findQueueItemByRunId(sessionId, runId);
        const { start, end, bodyHash } = receipt.channelMessage;
        if (queue?.id !== receipt.queueItemId || start < 0 || end <= start || end > queue.body.text.length || hash([queue.body.text]) !== bodyHash) return undefined;
        return options.redact(queue.body.text.slice(start, end));
      },
      assertOwner: owner => this.#assert(owner), assertProject: (id, session) => options.projects?.assertEnabledForSession(id, session),
      approval: id => {
        const extension = options.catalog.get(id);
        return hash([extension.owner, extension.runtime?.extensionEntry, extension.permissions.map(item => [item.id, item.granted])]);
      },
      assertTarget: (id, targetId) => {
        if (options.projects?.enabledForTarget(id, targetId) === false) failure("PERMISSION_DENIED", "Plugin is disabled for this project.");
      },
      route: raw => this.#route(raw, true), models: this.modelDirectory, redact: options.redact
    });
  }

  #imInput(receipt: InputReceipt, sessionId: string) {
    if (!receipt.im || receipt.revoked || !this.im || receipt.sessionId !== sessionId) return failure("PERMISSION_DENIED", "The plugin IM input is unavailable.");
    const owner: ExtensionTaskOwner = { ...receipt, signal: new AbortController().signal, assertCurrent: () => {} };
    const task = this.im.task(owner, receipt.im, sessionId, true).descriptor;
    if (task.planMode || !permissionAllowed(task.permissionMode, this.preferences(receipt.extensionId).config.permissionMode))
      failure("PERMISSION_DENIED", "The IM task exceeds the plugin permission policy.");
    return task;
  }

  /** Private native-loop authority is resolved on every action, including reads,
   * rather than borrowing model-visible plugin text as owner authorization. */
  nativeToolAuthorization(sessionId: string, runId?: string): NativeToolAuthorization | undefined {
    const input = runId ? inputReceipt(this.options.store, runId) : activeImInput(this.options.store, sessionId);
    if (input?.im) {
      const capture = () => {
        const task = this.#imInput(input, sessionId);
        const target = this.#target(task.targetId, task.backendId);
        const policy = policySnapshotFor(this.options.store, target.descriptor);
        return { policy, revision: hash([input.im, task.binding.generation, task.permissionMode, target.revision, policy.generation]) };
      };
      return { required: true, capture: () => capture().revision, assertCurrent: expected => {
        const current = capture();
        if (expected !== undefined && expected !== current.revision) failure("PERMISSION_DENIED", "IM task authority changed.");
      }, review: async request => {
        try {
          request.signal.throwIfAborted();
          const current = capture();
          return { verdict: nativeTaskPolicy(current.policy, request) === "deny" ? "block" : "ask", authorizationRevision: current.revision };
        } catch { return { verdict: "block", reason: "The original IM task authority is unavailable." }; }
      } };
    }
    const worker = this.options.store.findCollaborationWorkerBySession(sessionId), leadId = worker ? this.options.store.getCollaborationGoal(worker.goalId).leadSessionId : sessionId;
    if (!this.#receipt(leadId) || !isExtensionTaskControlled(this.options.store, sessionId)) return undefined;
    const capture = (): { readonly revision: string; readonly scope?: ExtensionTaskReviewScope; readonly ownerInputPending?: boolean; readonly policy: PolicySnapshot } => {
      const receipt = this.#receipt(leadId)!;
      this.#assert({ extensionId: receipt.extensionId, resourceId: receipt.resourceId, installation: receipt.installation, assertCurrent: () => {}, signal: new AbortController().signal });
      if (receipt.revoked) failure("PERMISSION_DENIED", "The original plugin task authorization was revoked.");
      const task = this.options.store.getSession(sessionId), lead = this.options.store.getSession(leadId), preferences = this.preferences(receipt.extensionId).config;
      this.#assertImProject(receipt, lead.descriptor);
      this.#assertModel(receipt, leadId, true);
      this.options.projects?.assertEnabledForSession(receipt.extensionId, sessionId);
      if (task.descriptor.archived || task.descriptor.deletedAt || lead.descriptor.archived || lead.descriptor.deletedAt
        || !permissionAllowed(task.descriptor.permissionMode, preferences.permissionMode)) failure("PERMISSION_DENIED", "The native task exceeds its current plugin permission policy.");
      const sourceBound = !worker && !!receipt.modelBinding;
      const planReceipt = this.options.store.findSetting<{ readonly plan: TeamPlan; readonly settledLabels?: readonly string[] }>("service", PLANS, leadId), plan = planReceipt?.value.plan;
      const item = worker ? plan?.items.find(item => item.label === worker.label) : undefined;
      const route = this.#route({ backendId: task.descriptor.backendId, providerId: task.descriptor.providerId, modelId: task.descriptor.modelId, effort: task.descriptor.effort, fastMode: task.descriptor.fastMode }, sourceBound || !!item?.modelBinding);
      const currentTarget = this.#target(task.descriptor.targetId, sourceBound ? undefined : route.backendId);
      const workspace = this.options.host.captureToolWorkspace({ sessionId, targetId: task.descriptor.targetId, generation: task.descriptor.binding.generation });
      workspace.assertCurrent(); if (workspace.remote) failure("PERMISSION_DENIED", "Plugin task native authority requires its approved local workspace.");
      const root = realpathSync(workspace.root);
      const policy = policySnapshotFor(this.options.store, { ...currentTarget.descriptor, workspaceRoot: root });
      const approvedRoots = [{ path: root, access: "read_write" as const }, ...this.options.host.extraDirectories.listForTarget(task.descriptor.targetId)];
      const extension = this.options.catalog.get(receipt.extensionId), backend = this.options.store.getBackend(task.descriptor.backendId).descriptor;
      let ownerInputPending = false;
      const instructions = [...new Set([leadId, sessionId])].flatMap(id => {
        const values: { readonly at: number; readonly text: string }[] = [];
        for (let offset = 0; ; offset += 500) {
          const page = this.options.store.listQueueItems({ sessionId: id, includeCleared: true, offset, limit: 500 });
          for (const queue of page) if (this.options.store.getRun(queue.runId).descriptor.source === "user") {
            if (["dispatching", "dispatch_unknown"].includes(queue.state)) ownerInputPending = true;
            if (["backend_accepted", "completed"].includes(queue.state)) values.push({ at: queue.createdAt, text: queue.body.text });
          }
          if (page.length < 500) break;
        }
        for (let offset = 0; ; offset += 500) {
          const page = this.options.store.listInteractions({ sessionId: id, includeCleared: true, kinds: ["question", "plan_review"], offset, limit: 500 });
          for (const interaction of page) if (interaction.status === "resolved") {
            if (!interaction.decision || interaction.decision.kind !== "question" && interaction.decision.kind !== "plan_review") return failure("PERMISSION_DENIED", "An owner answer receipt is incomplete.");
            const decision = interaction.decision;
            values.push({ at: interaction.resolvedAt ?? interaction.createdAt, text: decision.kind === "plan_review"
              ? JSON.stringify({ interactionContext: interaction.payload, ownerPlanDecision: decision.decision, ownerFeedback: decision.feedback })
              : JSON.stringify({ interactionContext: interaction.payload, ownerAnswers: decision.answers }) });
          }
          if (page.length < 500) break;
        }
        return values;
      }).sort((a, b) => a.at - b.at).map(value => value.text);
      if (instructions.length > 64 || instructions.reduce((total, value) => total + value.length, 0) > 16_000) failure("PERMISSION_DENIED", "Complete owner instructions exceed the bounded authorization evidence budget.");
      const revision = hash([receipt, taskScope(task), taskScope(lead), currentTarget.revision, preferences, planReceipt?.revision,
        this.options.store.findSetting("service", TEAM_PERMISSIONS, leadId)?.revision,
        instructions, ownerInputPending, approvedRoots, policy.generation,
        extension.revision, extension.owner, extension.permissions, extension.setup, backend.instanceGeneration,
        this.options.store.findSetting("service", "orchestrator", `settings.model_access.${backend.id}`)?.revision,
        worker ? [worker.id, worker.label, worker.targetId, worker.providerId, worker.modelId, worker.effort, worker.fastMode, worker.permissionMode, worker.planMode, worker.runtimeReleased, worker.sessionGeneration] : null]);
      if (worker) {
        if (task.descriptor.planMode || lead.descriptor.planMode || worker.runtimeReleased || planReceipt?.value.settledLabels?.includes(worker.label)
          || this.options.store.getCollaborationGoal(worker.goalId).status !== "active") {
          failure("PERMISSION_DENIED", "The host-registered delegated task scope is missing or changed.");
        }
        assertExtensionWorkerPlan(this.options.store, leadId, { ...worker, existingWorkerId: worker.id, route: task.descriptor }, this.modelDirectory);
      }
      if (task.descriptor.permissionMode !== "auto") return { revision, policy };
      if (!plan) return failure("PERMISSION_DENIED", "The host-registered delegated task scope is missing.");
      // An omitted task keeps the team usable, but is never scope for automatic native approval.
      const delegatedTask = worker ? item?.task : plan.task;
      if (task.descriptor.planMode || lead.descriptor.planMode || !delegatedTask?.trim()
        || !worker && hash(route) !== hash(plan.coordinatorRoute)) return failure("PERMISSION_DENIED", "The host-registered delegated task scope is missing or changed.");
      if (!worker && (teamScope(lead) !== plan.scope || directoryPreference(preferences) !== plan.preferences || plan.directories.some(directory => this.#target(directory.targetId).revision.toString() !== directory.revision))) failure("PERMISSION_DENIED", "The delegated task directory approval changed.");
      return { revision, ownerInputPending, policy, scope: { extensionId: receipt.extensionId, role: worker ? "worker" : "coordinator", task: delegatedTask,
        route, workingDirectory: root, userInstructions: instructions, authorizationRevision: revision, approvedRoots } };
    };
    return { required: true, capture: () => capture().revision, assertCurrent: (expected?: string) => {
      if (expected !== undefined && capture().revision !== expected) failure("PERMISSION_DENIED", "The original native action authorization changed."); capture();
    }, review: async request => {
      try {
        request.signal.throwIfAborted(); const before = capture();
        const ordered = nativeTaskPolicy(before.policy, request);
        if (ordered === "deny") return { verdict: "block", reason: "Current target policy denies this native action.", authorizationRevision: before.revision };
        if (!before.scope) return { verdict: ordered === "ask" ? "ask" : "default", authorizationRevision: before.revision };
        if (before.ownerInputPending) return { verdict: "block", reason: "The latest owner input has not been confirmed in the native task." };
        const assertCurrent = () => { request.signal.throwIfAborted(); if (capture().revision !== before.revision) failure("PERMISSION_DENIED", "Native delegated authorization changed during review."); };
        const decision = this.options.reviewNativeTool ? await this.options.reviewNativeTool(before.scope, request, assertCurrent)
          : { verdict: "ask" as const, unavailable: true, reason: "The automatic reviewer is unavailable; confirm this action explicitly." };
        assertCurrent(); return { ...decision, ...(ordered === "ask" && decision.verdict === "allow" ? { verdict: "ask" as const } : {}), authorizationRevision: before.revision };
      } catch { return { verdict: "block", reason: "The current delegated task authority could not be verified. Retry from its current owner and scope." }; }
    } };
  }

  /** Durable install incarnation survives service/Backend restarts and package
   * updates. Resource removal atomically retires it before a reinstall. */
  installation(extensionId: string, resourceId: string): string {
    const extension = this.options.catalog.get(extensionId);
    if (!extension.installed || extension.owner.kind !== "resource" || extension.owner.resourceId !== resourceId) return failure("PERMISSION_DENIED", "Plugin installation unavailable.");
    const previous = this.options.store.findSetting<{ readonly version: 1; readonly id: string; readonly active: boolean }>("service", INSTALLATIONS, resourceId)?.value;
    if (previous?.version === 1 && previous.active) return previous.id;
    const id = randomUUID(); this.options.store.setSetting("service", INSTALLATIONS, resourceId, { version: 1, id, active: true }); return id;
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#tail.catch(() => undefined).then(work); this.#tail = next; return next;
  }
  #assert(owner: ExtensionTaskOwner, hidden = false): void {
    owner.assertCurrent(); owner.signal.throwIfAborted();
    if (owner.sourceSessionId) this.options.projects?.assertEnabledForSession(owner.extensionId, owner.sourceSessionId);
    const extension = this.options.catalog.get(owner.extensionId);
    const installation = this.options.store.findSetting<{ readonly active: boolean; readonly id: string }>("service", INSTALLATIONS, owner.resourceId)?.value;
    if (!extension.installed || !extension.enabled || extension.owner.kind !== "resource" || extension.owner.resourceId !== owner.resourceId
      || !extension.runtime?.tasks || !["ready", "not_required"].includes(extension.setup.state)
      || extension.permissions.some(permission => permission.required && !permission.granted)
      || hidden && !extension.runtime.tasks.hidden || !installation?.active || installation.id !== owner.installation) failure("PERMISSION_DENIED", "Plugin task authority is unavailable.");
  }
  assertOwner(owner: ExtensionTaskOwner): void { this.#assert(owner); }
  #imOwner(extensionId: string, assertCurrent: () => void): ExtensionTaskOwner {
    const extension = this.options.catalog.get(extensionId);
    if (extension.owner.kind !== "resource") return failure("PERMISSION_DENIED", "An installed resource is required.");
    const { resourceId } = extension.owner;
    return { extensionId, resourceId, installation: this.installation(extensionId, resourceId), assertCurrent, signal: new AbortController().signal };
  }
  imSettings(id: string) {
    const extension = this.options.catalog.get(id);
    if (!this.im || !extension.runtime?.tasks || !extension.enabled || !extension.installed || extension.owner.kind !== "resource"
      || !["ready", "not_required"].includes(extension.setup.state) || extension.permissions.some(item => item.required && !item.granted)) return;
    return this.im.settings(this.#imOwner(id, () => {}), extension.revision);
  }
  configureImBinding(id: string, expected: bigint, input: Parameters<ExtensionImLanes["configure"]>[1], assertCurrent: () => void) {
    assertCurrent();
    if (!this.im) return failure("HOST_NOT_READY", "Plugin IM is unavailable.");
    if (this.options.catalog.get(id).revision !== expected) failure("STALE_REVISION", "The plugin changed.");
    this.im.configure(this.#imOwner(id, assertCurrent), input);
    return this.preferences(id);
  }
  preferences(id: string, controllerDeviceId = "") {
    const extension = this.options.catalog.get(id);
    if (!extension.installed || !extension.runtime || !extension.runtime.tasks && !extension.runtime.text) failure("PERMISSION_DENIED", "Plugin task preferences are unavailable.");
    this.#pruneWriteAttempts();
    const stored = this.options.store.findSetting<StoredTaskPreferences>("service", PREFS, id);
    const directory = this.modelDirectory;
    const writeRequests = [...this.#writeAttempts.values()].flatMap(attempt => {
      const receipt = this.#receipt(attempt.taskId);
      if (attempt.extensionId !== id || attempt.pending || !receipt || receipt.revoked || receipt.installation !== attempt.installation) return [];
      const task = this.options.store.getSession(attempt.taskId).descriptor;
      return task.archived || task.deletedAt ? [] : [{ taskId: attempt.taskId, title: task.title, mode: attempt.mode }];
    });
    return { revision: stored?.revision ?? 0n, config: stored?.value ?? { permissionMode: "ask" as const }, writeRequests,
      show: extension.runtime!.showTaskPreferences !== false, tasks: !!extension.runtime!.tasks,
      get models() { return directory.list(controllerDeviceId); },
      targets: this.options.store.listTargets().filter(target => target.descriptor.trusted && !target.descriptor.remoteWorkspace).map(target => target.descriptor) };
  }
  updatePreferences(id: string, expected: bigint, config: ExtensionTaskPreferences, assertCurrent: () => void,
    controllerDeviceId = "", supportsModelSources = true): ReturnType<ExtensionTasks["preferences"]> {
    assertCurrent(); const before = this.preferences(id);
    if (before.revision !== expected) failure("STALE_REVISION", "Plugin task preferences changed.");
    const value = record(config); exact(value, ["model", "targetId", "permissionMode", "workerPermissionMode"]);
    if (!isPermissionMode(config.permissionMode)) failure("INVALID_REQUEST", "Unsupported plugin task permission mode.");
    if (config.workerPermissionMode !== undefined) {
      if (!isWorkerPermissionMode(config.workerPermissionMode)) failure("INVALID_REQUEST", "Unsupported plugin team worker permission mode.");
      if (!permissionAllowed(config.workerPermissionMode, config.permissionMode)) {
        failure("INVALID_REQUEST", "Worker permission mode cannot exceed the plugin's task permission mode.");
      }
    }
    const prior = before.config.model;
    if (!supportsModelSources && (prior?.modelGroup || prior?.agentDeviceId)) {
      failure("STALE_REVISION", "Use a client that supports the saved plugin model source.");
    }
    const retained = prior?.selectionKey && config.model && hash(config.model) === hash(prior);
    const model = retained ? prior : config.model ? this.#route(config.model, true) : undefined;
    const binding = model && !retained ? this.modelDirectory.select(model, controllerDeviceId, true) : undefined;
    const modelControllerId = retained ? before.config.modelControllerId : binding?.controllerDeviceId;
    const normalized: StoredTaskPreferences = {
      ...(model && { model }), ...(modelControllerId && { modelControllerId }),
      ...(config.targetId !== undefined ? { targetId: this.#target(text(config.targetId), model?.selectionKey ? undefined : model?.backendId).descriptor.id } : {}),
      permissionMode: config.permissionMode,
      ...(config.workerPermissionMode !== undefined ? { workerPermissionMode: config.workerPermissionMode } : {})
    };
    assertCurrent(); this.options.store.setSetting("service", PREFS, id, normalized);
    return this.preferences(id, controllerDeviceId);
  }
  models(controllerDeviceId = "") { return this.modelDirectory.list(controllerDeviceId); }
  #route(input: unknown, allowSource = false): ExtensionTaskRoute {
    const value = record(input); exact(value, ["backendId", "providerId", "modelId", "effort", "fastMode",
      ...(allowSource ? ["agentDeviceId", "modelGroup", "selectionKey"] : [])]);
    const agentDeviceId = value.agentDeviceId === undefined ? undefined : text(value.agentDeviceId, 128);
    const modelGroup = value.modelGroup === undefined ? undefined : text(value.modelGroup, 128);
    const selectionKey = value.selectionKey === undefined ? undefined : text(value.selectionKey, 64);
    if (agentDeviceId && (agentDeviceId === "local" || !/^[A-Za-z0-9_.:-]+$/u.test(agentDeviceId))
      || selectionKey && (!/^[a-f0-9]{64}$/u.test(selectionKey) || !agentDeviceId && !modelGroup))
      failure("INVALID_REQUEST", "The selected model source is invalid.");
    const route: ExtensionTaskRoute = { backendId: text(value.backendId), providerId: text(value.providerId), modelId: text(value.modelId),
      ...(value.effort === undefined || value.effort === "" ? {} : { effort: text(value.effort, 32) }), fastMode: value.fastMode === "ultrafast" ? "ultrafast" : value.fastMode === true };
    if (typeof value.fastMode !== "boolean" && value.fastMode !== "ultrafast") failure("INVALID_REQUEST", "The model speed is invalid.");
    const backend = this.options.store.getBackend(route.backendId);
    if (!allowSource && backend.descriptor.adapterKind === "hosted") failure("ROUTE_UNAVAILABLE", "An explicit execution device is required.");
    const model = backend.descriptor.models.find(candidate => candidate.providerId === route.providerId && candidate.modelId === route.modelId);
    if (!model || !modelRoutingEnabled(this.options.store, route.backendId, route.providerId, route.modelId) || route.effort && !model.thinkingLevels.includes(route.effort)
      || route.fastMode && (route.fastMode === "ultrafast" ? model.supportsUltrafastMode !== true : model.supportsFastMode !== true)) failure("ROUTE_UNAVAILABLE", "The selected model route is unavailable.");
    return { ...route, ...(agentDeviceId && { agentDeviceId }), ...(modelGroup && { modelGroup }), ...(selectionKey && { selectionKey }) };
  }
  #target(id: string, backendId?: string) {
    const target = this.options.store.getTarget(id);
    if (!target.descriptor.trusted || target.descriptor.remoteWorkspace || backendId && target.descriptor.backendId !== backendId) failure("PERMISSION_DENIED", "A matching trusted local task directory is required.");
    return target;
  }
  #resolve(owner: ExtensionTaskOwner, requested?: unknown): ExtensionTaskRoute {
    const preferences = this.preferences(owner.extensionId).config;
    if (requested !== undefined) return this.#route(requested, true);
    if (preferences.model) return this.#route(preferences.model, true);
    if (owner.sourceSessionId) {
      const source = this.options.store.getSession(owner.sourceSessionId).descriptor;
      if (!source.modelId || !source.providerId || source.deletedAt || source.archived) failure("ROUTE_UNAVAILABLE", "The source task is no longer available.");
      return this.#route({ backendId: source.backendId, providerId: source.providerId, modelId: source.modelId, effort: source.effort, fastMode: source.fastMode });
    }
    const selected = this.options.defaults.current();
    if (!selected) return failure("ROUTE_UNAVAILABLE", "Choose a plugin model or an application default model first.");
    return this.#route(selected);
  }
  #origin(owner: ExtensionTaskOwner) {
    if (!owner.sourceSessionId || !owner.sourceInput) return;
    try {
      return this.options.host.captureOwnerInputConnection(owner.sourceSessionId, owner.sourceInput);
    } catch { return; }
  }
  #modelRequest(owner: ExtensionTaskOwner, requested?: unknown) {
    const saved = this.preferences(owner.extensionId).config;
    const origin = this.#origin(owner);
    let route: ExtensionTaskRoute;
    if (requested !== undefined || saved.model) route = this.#route(requested === undefined ? saved.model : requested, true);
    else if (owner.sourceSessionId && origin) {
      const session = this.options.store.getSession(owner.sourceSessionId).descriptor;
      const model = this.models(origin.connection.deviceId).find(item => !item.route.modelGroup && sameTaskModel(item.route, {
        backendId: session.backendId, providerId: session.providerId ?? "", modelId: session.modelId ?? "" }));
      if (!model || session.archived || session.deletedAt) return failure("ROUTE_UNAVAILABLE", "The source task is no longer available.");
      route = this.#route({ ...model.route, effort: session.effort, fastMode: session.fastMode }, true);
    } else route = this.#resolve(owner);
    const followSaved = saved.model && (requested === undefined || sameTaskModel(route, saved.model)
      && route.modelGroup === saved.model.modelGroup && route.agentDeviceId === saved.model.agentDeviceId
      && (route.selectionKey === undefined || route.selectionKey === saved.model.selectionKey));
    if (followSaved && saved.model?.selectionKey) route = { ...route, selectionKey: saved.model.selectionKey };
    const controller = followSaved ? saved.modelControllerId : origin?.connection.deviceId;
    return { route, controller, origin: followSaved ? undefined : origin };
  }
  async prepareModel(owner: ExtensionTaskOwner, requested?: unknown, signal = owner.signal): Promise<ExtensionModelAssignment> {
    const { route, controller, origin } = this.#modelRequest(owner, requested);
    try {
      const assignment = await this.modelDirectory.prepare(route, controller ?? "", signal);
      const check = () => {
        signal.throwIfAborted(); owner.assertCurrent();
        if (assignment.binding?.controllerDeviceId) origin?.assertCurrent();
        try { assignment.check(); }
        catch { failure("ROUTE_UNAVAILABLE", "The chosen plugin model source changed."); }
      };
      check();
      return { ...assignment, check };
    } catch (error) {
      signal.throwIfAborted(); owner.assertCurrent();
      if (error instanceof ExtensionTaskFailure) throw error;
      return failure("ROUTE_UNAVAILABLE", "The chosen plugin model source is unavailable.");
    }
  }
  #assertModel(receipt: TaskReceipt, id: string, dispatch = false) {
    const runtime = this.options.host.getSessionRuntimeControl(id);
    const profile = dispatch ? runtime.effective : runtime.pending?.profile ?? runtime.effective;
    if (!profile) return failure("ROUTE_UNAVAILABLE", "The plugin task has no active model.");
    try { this.modelDirectory.assertBound(id, profile, receipt.modelBinding); }
    catch { failure("ROUTE_UNAVAILABLE", "The original plugin task model source has retired."); }
  }
  #receipt(sessionId: string): TaskReceipt | undefined { return this.options.store.findSetting<TaskReceipt>("service", TASKS, sessionId)?.value; }
  #assertImProject(receipt: TaskReceipt, task: StoredSession["descriptor"]) {
    if (!receipt.imProject) return;
    this.imProjects.assertDispatch({ ...receipt, signal: new AbortController().signal, assertCurrent: () => {} }, receipt.imProject, task);
  }
  #own(owner: ExtensionTaskOwner, id: string): StoredSession {
    this.#assert(owner); const receipt = this.#receipt(id), session = this.options.store.getSession(id);
    if (!receipt || receipt.version !== 1 || receipt.revoked || receipt.extensionId !== owner.extensionId || receipt.installation !== owner.installation
      || receipt.resourceId !== owner.resourceId || session.descriptor.remoteWorkspace || this.options.store.findCollaborationWorkerBySession(id)) failure("TASK_NOT_FOUND", "This plugin does not own that ordinary local task.");
    this.options.projects?.assertEnabledForSession(owner.extensionId, id);
    return session;
  }
  #view(session: StoredSession) {
    const task = session.descriptor, runtime = this.options.host.getSessionRuntimeControl(task.id);
    const binding = this.#receipt(task.id)?.modelBinding;
    const profile = runtime.pending?.profile ?? runtime.effective;
    const source = profile && this.modelDirectory.view(task.id, profile, binding);
    return { taskId: task.id, title: task.title, revision: hash([session.revision.toString(), runtime, binding, source]),
      status: task.deletedAt ? "deleted" : task.archived ? "archived" : "active", hidden: task.hidden === true,
      resolvedConfig: profile ? { ...profile, ...source } : { backendId: task.backendId, providerId: task.providerId, modelId: task.modelId, effort: task.effort, fastMode: task.fastMode },
      permissionMode: task.permissionMode, planMode: task.planMode };
  }
  #all() { return this.options.store.listSettings("service", TASKS).flatMap(setting => {
    const value = setting.value as TaskReceipt;
    return value.version === 1 && !value.revoked && value.sessionId === setting.key ? [value] : [];
  }); }
  #run(owner: ExtensionTaskOwner, runId: string, im?: ExtensionImAdmission) {
    const store = this.options.store;
    this.#assert(owner); const receipt = inputReceipt(store, runId);
    if (!receipt || receipt.runId !== runId || receipt.revoked || receipt.extensionId !== owner.extensionId || receipt.installation !== owner.installation
      || receipt.resourceId !== owner.resourceId || !sameAdmission(receipt.im, im)) return failure("RUN_NOT_FOUND", "This plugin does not own that input.");
    if (receipt.im) this.im!.task(owner, receipt.im, receipt.sessionId);
    else this.#own(owner, receipt.sessionId);
    let run = store.getRun(runId).descriptor;
    if (run.sessionId !== receipt.sessionId) return failure("RUN_NOT_FOUND", "The input does not belong to this task.");
    const acceptedAt = run.createdAt;
    let queue = store.findQueueItemByRunId(receipt.sessionId, runId, { includeCleared: true }) ?? store.getQueueItem(receipt.queueItemId);
    while (run.state === "failed" && queue.runId === run.id) {
      const { child } = this.options.host.providerGroupContinuation(queue);
      if (child === undefined) break;
      queue = child;
      run = store.getRun(child.runId).descriptor;
    }
    return { receipt: { ...receipt, runId: run.id, queueItemId: queue.id }, value: { runId, taskId: receipt.sessionId, status: run.state, queueState: queue.state,
      ...(receipt.invocationId && { invocationId: receipt.invocationId }),
      ...(receipt.followUps && { followUps: receipt.followUps }),
      ...(receipt.followUpOf && { followUpOf: receipt.followUpOf }),
      acceptedAt, ...(run.endedAt ? { completedAt: run.endedAt } : {}), ...(run.error ? { error: run.error } : {}),
      usage: run.usage ?? { status: "unavailable", reason: "Per-input usage is not available." } } };
  }
  #getRun(owner: ExtensionTaskOwner, runId: string, im?: ExtensionImAdmission) {
    const { value, receipt } = this.#run(owner, runId, im);
    if (value.status !== "running") return value;
    const { store } = this.options, attemptId = store.getRun(receipt.runId).descriptor.activeAttemptId;
    if (!attemptId) return value;
    let beforeCursor: bigint | undefined, preview = "";
    capture: for (;;) {
      const events = store.listVisibleSessionConversation(value.taskId, { order: "desc", limit: 100,
        assistantAttempt: { runId: receipt.runId, attemptId, includeDeltas: true, beforeCursor } });
      const chunks: string[] = [];
      for (const event of events) {
        if (event.payload.type === "message_complete") {
          preview = chunks.reverse().join("") + preview;
          break capture;
        }
        if (event.payload.type === "text_delta") chunks.push(event.payload.delta);
      }
      preview = (chunks.reverse().join("") + preview).slice(0, 32_768);
      if (events.length < 100) break;
      beforeCursor = events.at(-1)!.globalCursor;
    }
    const text = this.options.redact(preview).slice(0, 32_768).replace(/[\uD800-\uDBFF]$/u, "");
    return text ? { ...value, preview: { text } } : value;
  }
  #inputProgress(receipt: InputReceipt, afterCursor: bigint, size: number) {
    const { store } = this.options, queue = store.getQueueItem(receipt.queueItemId);
    const attemptId = store.getRun(receipt.runId).descriptor.activeAttemptId;
    if (!attemptId || queue.attemptId !== attemptId || queue.runId !== receipt.runId) return [];
    const attempt = store.getAttempt(attemptId).descriptor;
    return store.listVisibleSessionConversation(receipt.sessionId, { order: "asc", limit: size,
      assistantAttempt: { runId: receipt.runId, attemptId, generation: attempt.generation, includeDeltas: false, afterCursor,
        ...(queue.state === "completed" && { completedQueueOperationId: queue.operationId }) } });
  }
  #liveSource(input: ExtensionTaskSourceInput, sessionId: string) {
    const store = this.options.store, run = store.findRun(input.runId)?.descriptor;
    const item = store.findQueueItemByRunId(sessionId, input.runId);
    return !!item && item.id === input.id && item.attemptId === input.attemptId
      && (item.state === "dispatching" || item.state === "backend_accepted")
      && run?.sessionId === sessionId && run.activeAttemptId === input.attemptId && ["running", "waiting", "retrying"].includes(run.state)
      && store.getAttempt(input.attemptId).descriptor.generation === store.getSession(sessionId).descriptor.binding.generation;
  }
  /** Record only a newly admitted child of the exact originating input. A
   * plugin request cannot supply a source input or establish a task link. */
  #noteOpenedTask(store: OperationalStore, source: ExtensionTaskSourceInput, parentId: string, childId: string,
    opener?: ExtensionTaskOwner, dispatchId?: string) {
    if (parentId === childId || store.findSetting("service", FOLLOW_UPS, childId)) return;
    const receipt = inputReceipt(store, source.runId);
    if (!receipt?.followUps || receipt.sessionId !== parentId || !this.#liveSource(source, parentId)
      || opener && (opener.extensionId !== receipt.extensionId || opener.installation !== receipt.installation)
      || dispatchId && receipt.im) return;
    const owner = opener ?? { ...receipt, assertCurrent: () => {}, signal: new AbortController().signal };
    if (this.#run(owner, receipt.runId, receipt.im).receipt.runId !== source.runId) return;
    const parent = store.getSession(parentId).descriptor, child = store.getSession(childId).descriptor;
    if (parent.archived || child.archived || parent.deletedAt || child.deletedAt || child.remoteWorkspace) return;
    this.assertQueueCurrent(store.getQueueItem(source.id));
    const until = Date.now() + FOLLOW_UP_WINDOW;
    store.setSetting("service", FOLLOW_UPS, childId, { parentRunId: receipt.runId, parentSessionId: parent.id,
      parentGeneration: parent.binding.generation, childGeneration: child.binding.generation, until, ...(dispatchId && { dispatchId }) } satisfies FollowUpLink);
    const updated = { ...receipt, followUps: { tasks: receipt.followUps.tasks + 1, until } };
    store.setSetting("service", INPUTS, receipt.runId, updated);
    if (!receipt.workerDispatchId) store.setSetting("service", INPUTS, receipt.operationId, updated);
  }
  #followUpParent(store: OperationalStore, parentId: string, childId: string, dispatchId?: string): InputReceipt | undefined {
    const link = store.findSetting<FollowUpLink>("service", FOLLOW_UPS, childId)?.value;
    if (!link || link.parentSessionId !== parentId || link.dispatchId !== dispatchId || Date.now() >= link.until) return;
    const parent = store.getSession(parentId).descriptor, child = store.getSession(childId).descriptor;
    if (parent.archived || child.archived || parent.deletedAt || child.deletedAt || child.remoteWorkspace
      || parent.binding.generation !== link.parentGeneration || child.binding.generation !== link.childGeneration) return;
    const receipt = store.findSetting<InputReceipt>("service", INPUTS, link.parentRunId)?.value;
    if (!receipt?.followUps || receipt.revoked || receipt.sessionId !== parentId) return;
    return receipt;
  }
  #pluginReply(store: OperationalStore, owner: ExtensionTaskOwner, taskId: string, im?: ExtensionImAdmission) {
    const childId = owner.sourceSessionId;
    if (!childId || !owner.sourceInput || !this.#liveSource(owner.sourceInput, childId)) return;
    const parent = this.#followUpParent(store, taskId, childId);
    if (!parent || parent.extensionId !== owner.extensionId || parent.installation !== owner.installation) return;
    if (!sameAdmission(parent.im, im)) failure("PERMISSION_DENIED", "The original IM follow-up authorization changed.");
    const child = inputReceipt(store, owner.sourceInput.runId);
    if (!child || child.sessionId !== childId || this.#run(owner, child.runId).receipt.runId !== owner.sourceInput.runId) return;
    this.assertQueueCurrent(store.getQueueItem(owner.sourceInput.id));
    this.#run(owner, parent.runId, im);
    return parent;
  }
  noteWorkerFollowUp(store: OperationalStore, source: ExtensionTaskSourceInput, dispatchId: string) {
    const dispatch = store.getCollaborationDispatch(dispatchId);
    const worker = store.getCollaborationWorker(dispatch.workerId);
    if (!dispatch.queueItemId || !worker.sessionId || worker.goalId !== dispatch.goalId) return;
    this.#noteOpenedTask(store, source, dispatch.callerLeadSessionId, worker.sessionId, undefined, dispatchId);
  }
  #workerParent(store: OperationalStore, dispatchId: string, leadId: string, workerId: string) {
    const dispatch = store.getCollaborationDispatch(dispatchId);
    const worker = store.getCollaborationWorker(dispatch.workerId);
    if (!worker.sessionId || worker.id !== workerId || dispatch.callerLeadSessionId !== leadId || worker.goalId !== dispatch.goalId) return;
    const parent = this.#followUpParent(store, leadId, worker.sessionId, dispatchId);
    if (!parent || parent.im) return;
    this.assertTeamWorkerCurrent(leadId);
    this.#run({ ...parent, assertCurrent: () => {}, signal: new AbortController().signal }, parent.runId);
    return parent;
  }
  workerFollowUp(dispatchId: string, leadId: string, workerId: string) {
    const parent = this.#workerParent(this.options.store, dispatchId, leadId, workerId);
    if (parent) return { runId: parent.runId, note: parent.relay ? relayNote(parent.relay, true) : "" };
  }
  admitWorkerFollowUp(store: OperationalStore, dispatchId: string, accepted: EnqueueResult, workerId: string, expectedRunId?: string) {
    const parent = this.#workerParent(store, dispatchId, accepted.sessionId, workerId);
    if (parent?.runId !== expectedRunId) failure("STALE_REVISION", "The plugin follow-up changed before admission.");
    if (!parent) return;
    const operationId = store.getQueueItem(accepted.queueItemId).operationId;
    const input: InputReceipt = { version: 1, extensionId: parent.extensionId, resourceId: parent.resourceId, installation: parent.installation,
      operationId, fingerprint: hash([dispatchId, operationId]), ...accepted, workerDispatchId: dispatchId, followUpOf: parent.runId,
      ...(parent.relay && { relay: parent.relay }), ...(parent.modelBinding && { modelBinding: parent.modelBinding }), followUps: { tasks: 0 } };
    store.setSetting("service", INPUTS, accepted.runId, input);
  }
  assertQueueCurrent(item: QueueItemRecord): void {
    const receipt = inputReceipt(this.options.store, item.runId);
    if (receipt?.workerDispatchId) this.assertTeamWorkerCurrent(item.sessionId);
    if (receipt?.im) { this.#imInput(receipt, item.sessionId); return; }
    if (!receipt) {
      const worker = this.options.store.findCollaborationWorkerBySession(item.sessionId);
      if (worker && this.options.store.getRun(item.runId).descriptor.source !== "user") {
        const lead = this.options.store.getCollaborationGoal(worker.goalId).leadSessionId;
        this.assertTeamWorkerCurrent(lead);
        assertExtensionWorkerPlan(this.options.store, lead, { ...worker, existingWorkerId: worker.id, route: this.options.store.getSession(item.sessionId).descriptor }, this.modelDirectory);
      } else if (this.#receipt(item.sessionId) && this.options.store.getRun(item.runId).descriptor.source !== "user") {
        this.assertTeamWorkerCurrent(item.sessionId);
      }
      return;
    }
    const owner = this.#receipt(item.sessionId), extension = this.options.catalog.get(receipt.extensionId);
    const installation = this.options.store.findSetting<{ readonly id: string; readonly active: boolean }>("service", INSTALLATIONS, receipt.resourceId)?.value;
    if (!owner || owner.revoked || owner.installation !== receipt.installation || !installation?.active || installation.id !== receipt.installation || !extension.installed || !extension.enabled || !extension.runtime?.tasks
      || extension.owner.kind !== "resource" || extension.owner.resourceId !== receipt.resourceId || extension.permissions.some(p => p.required && !p.granted)) failure("PERMISSION_DENIED", "Plugin task authority was revoked before dispatch.");
    const preferences = this.preferences(receipt.extensionId).config, task = this.options.store.getSession(item.sessionId).descriptor;
    this.#assertImProject(owner!, task);
    if (hash([receipt.modelBinding]) !== hash([owner!.modelBinding])) failure("STALE_REVISION", "The queued model source changed.");
    this.#assertModel(owner!, item.sessionId, true);
    this.options.projects?.assertEnabledForSession(receipt.extensionId, item.sessionId);
    if (task.planMode || !permissionAllowed(task.permissionMode, preferences.permissionMode)) failure("PERMISSION_DENIED", "The task exceeds the plugin permission policy.");
  }
  async prepareWorkerModel(leadSessionId: string, label: string, hasImages: boolean) {
    const registered = this.options.store.findSetting<{ readonly plan: TeamPlan }>("service", PLANS, leadSessionId);
    const item = registered?.value.plan.items.find(entry => entry.label === label);
    if (!item?.modelBinding) return;
    this.assertTeamWorkerCurrent(leadSessionId);
    const selected = await this.modelDirectory.prepare(item.route, item.modelBinding.controllerDeviceId ?? "",
      AbortSignal.timeout(30_000), undefined, { hasImages });
    const check = () => {
      this.assertTeamWorkerCurrent(leadSessionId);
      if (this.options.store.findSetting("service", PLANS, leadSessionId)?.revision !== registered!.revision
        || hash([selected.binding]) !== hash([item.modelBinding]) || !sameTaskModel(selected.route, item.route))
        failure("STALE_REVISION", "The registered Worker model changed.");
      selected.check();
    };
    check();
    return { ...selected, check, key: item.modelBinding.selectionKey };
  }
  assertTeamWorkerCurrent(leadSessionId: string): void {
    const receipt = this.#receipt(leadSessionId);
    if (!receipt) return;
    const extension = this.options.catalog.get(receipt.extensionId), installation = this.options.store.findSetting<{ readonly active: boolean; readonly id: string }>("service", INSTALLATIONS, receipt.resourceId)?.value;
    const task = this.options.store.getSession(leadSessionId).descriptor;
    this.options.projects?.assertEnabledForSession(receipt.extensionId, leadSessionId);
    const preferences = this.preferences(receipt.extensionId).config;
    const ceiling = allowedExtensionWorkerPermissionCeiling(task.permissionMode, preferences);
    const goal = this.options.store.findActiveCollaborationGoalByLeadSession(leadSessionId);
    this.#assertImProject(receipt, task);
    this.#assertModel(receipt, leadSessionId, true);
    const teamPermission = this.options.store.findSetting<TeamPermissionReceipt>("service", TEAM_PERMISSIONS, leadSessionId)?.value;
    if (receipt.revoked || !installation?.active || installation.id !== receipt.installation || !extension.installed || !extension.enabled
      || !extension.runtime?.tasks || extension.permissions.some(value => value.required && !value.granted)
      || ceiling === undefined || task.planMode || task.archived || task.deletedAt
      || (goal && teamPermission?.version === 1 && teamPermission.goalId === goal.id
        && (!isWorkerPermissionMode(teamPermission.workerPermissionMode) || !permissionAllowed(teamPermission.workerPermissionMode, ceiling)))) {
      failure("PERMISSION_DENIED", "Plugin team authority changed before worker admission.");
    }
  }
  backgroundTasks(id: string) {
    this.options.catalog.get(id);
    return this.#all().filter(receipt => receipt.extensionId === id).flatMap(receipt => {
      let task: StoredSession | undefined;
      try { task = this.options.store.getSession(receipt.sessionId!); } catch { return []; }
      if (!task || !task.descriptor.hidden || task.descriptor.deletedAt) return [];
      return [{ taskId: task.descriptor.id, title: task.descriptor.title, archived: task.descriptor.archived, updatedAt: task.descriptor.updatedAt,
        running: this.options.store.listRuns({ sessionId: task.descriptor.id, activeOnly: true, limit: 1 }).length > 0 }];
    });
  }
  reveal(id: string, taskId: string, assertCurrent: () => void): void {
    assertCurrent();
    const receipt = this.#receipt(taskId);
    if (!receipt || receipt.revoked || receipt.extensionId !== id) failure("TASK_NOT_FOUND", "Plugin background task unavailable.");
    this.#hidden(taskId, false);
  }
  #hidden(id: string, hidden: boolean): void {
    const task = this.options.store.getSession(id);
    if (task.descriptor.deletedAt || !!task.descriptor.hidden === hidden) return;
    this.options.store.updateSession(id, { hidden }, task.revision, hidden ? task.descriptor.updatedAt : Date.now());
  }
  /** Called in the same Resource removal transaction, before ownership is revoked. */
  uninstall(store: OperationalStore, resourceId: string): void {
    for (const receipt of this.#all().filter(receipt => receipt.resourceId === resourceId)) {
      this.#retireTask(store, receipt);
    }
    const installation = store.findSetting<{ readonly version: 1; readonly id: string }>("service", INSTALLATIONS, resourceId)?.value;
    if (installation) store.setSetting("service", INSTALLATIONS, resourceId, { ...installation, active: false });
  }
  reconcilePackageTasks(store: OperationalStore, resources: readonly PiResourceDescriptor[]): void {
    const installed = new Map(resources.filter(resource => resource.kind === "package"
      && ["installed", "loaded", "disabled", "update_available"].includes(resource.state))
      .map(resource => [resource.id, resourceExtensionIds(resource)] as const));
    if (installed.size === 0) return;
    for (const receipt of this.#all()) {
      const current = installed.get(receipt.resourceId);
      if (!receipt.revoked && current && !current.has(receipt.extensionId)) this.#retireTask(store, receipt);
    }
  }
  #retireTask(store: OperationalStore, receipt: TaskReceipt): void {
    const sessionId = receipt.sessionId!;
    if (store.findSession(sessionId)) this.#hidden(sessionId, false);
    for (const goal of store.listCollaborationGoals({ leadSessionId: sessionId })) {
      for (const worker of store.listCollaborationWorkers({ goalId: goal.id, includeArchived: true })) {
        if (worker.sessionId && store.findSession(worker.sessionId)) this.#hidden(worker.sessionId, false);
      }
    }
    store.setSetting("service", TASKS, sessionId, { ...receipt, revoked: true });
    store.afterCommit(() => this.#writeAttempts.delete(hash([receipt.installation, sessionId])));
  }
  #pruneWriteAttempts(): void {
    for (const [key, attempt] of this.#writeAttempts) {
      const task = this.options.store.findSession(attempt.taskId)?.descriptor;
      const receipt = this.#receipt(attempt.taskId);
      if (!task || task.archived || task.deletedAt !== undefined || !receipt || receipt.revoked || receipt.installation !== attempt.installation) {
        this.#writeAttempts.delete(key);
      }
    }
  }
  async retryWriteAccess(extensionId: string, taskId: string, signal: AbortSignal, assertCurrent: () => void) {
    assertCurrent(); signal.throwIfAborted();
    this.#pruneWriteAttempts();
    const receipt = this.#receipt(taskId), attempt = [...this.#writeAttempts.values()].find(value => value.extensionId === extensionId && value.taskId === taskId && value.installation === receipt?.installation);
    if (!receipt || receipt.revoked || !attempt) return failure("TASK_NOT_FOUND", "No recoverable plugin permission request exists.");
    const pending = this.#writeAccess({ extensionId, resourceId: receipt.resourceId, installation: receipt.installation, signal, assertCurrent }, { taskId, mode: attempt.mode }, true);
    this.#writes.add(pending); void pending.finally(() => this.#writes.delete(pending)).catch(() => undefined); return pending;
  }
  async #writeAccess(owner: ExtensionTaskOwner, request: Record<string, unknown>, explicit = false) {
    exact(request, ["type", "kind", "taskId", "mode"]); this.#assert(owner);
    const mode = request.mode === undefined ? "acceptEdits" : request.mode;
    if (mode !== "auto" && mode !== "acceptEdits" && mode !== "bypassPermissions") return failure("UNSUPPORTED_PERMISSION_MODE", "Only edit approval, Auto, or Full access may be requested.");
    const task = this.#own(owner, text(request.taskId));
    if (task.descriptor.archived || task.descriptor.deletedAt !== undefined) failure("TASK_NOT_FOUND", "This plugin task no longer accepts permission changes.");
    if (this.#receipt(task.descriptor.id)?.imProject) failure("PERMISSION_DENIED", "Use the original IM project permission review.");
    const initial = this.preferences(owner.extensionId), stamp = hash(initial.config);
    if (permissionAllowed(task.descriptor.permissionMode, initial.config.permissionMode) && !task.descriptor.planMode
      && permissionAllowed(mode, task.descriptor.permissionMode)) return { granted: true, task: this.#view(task) };
    const backend = this.options.store.getBackend(task.descriptor.backendId).descriptor;
    if (backend.capabilities.get("permission.change")?.supported !== true || !backend.capabilities.get("permission.modes")?.options?.includes(mode)) failure("UNSUPPORTED_PERMISSION_MODE", "The task's native backend does not support that permission mode.");
    this.options.host.assertSessionLifecycleIdle(task.descriptor.id);
    if (mode === "acceptEdits" && this.options.store.countRuns({ sessionId: task.descriptor.id, includeCleared: true }) !== 0) failure("TASK_BUSY", "Only an unstarted task may request edit approval.");
    if (task.descriptor.planMode) failure("PERMISSION_DENIED", "Exit read-only planning before requesting plugin write access.");
    const key = hash([owner.installation, task.descriptor.id]);
    const previous = this.#writeAttempts.get(key);
    if (previous?.pending || previous && !explicit) return { granted: false, task: this.#view(task) };
    if ([...this.#writeAttempts.values()].some(value => value.pending)) failure("TASK_BUSY", "Another plugin permission request is already pending.");
    const assertCurrent = (binding: NativeSessionBinding = task.descriptor.binding) => {
      if (taskScope(this.#own(owner, task.descriptor.id)) !== taskScope(task, binding) || hash(this.preferences(owner.extensionId).config) !== stamp
        || this.options.store.getBackend(backend.id).descriptor.instanceGeneration !== backend.instanceGeneration) {
        failure("STALE_REVISION", "Task configuration or plugin permission preferences changed.");
      }
    };
    const attempt = { extensionId: owner.extensionId, taskId: task.descriptor.id, installation: owner.installation, mode: mode as "acceptEdits" | "auto" | "bypassPermissions", pending: true };
    this.#writeAttempts.set(key, attempt);
    try {
    try { await this.options.host.authorizeExtensionTaskWrite(task.descriptor.id, owner.signal, assertCurrent, mode); }
    catch { this.#assert(owner); return { granted: false, task: this.#view(this.#own(owner, task.descriptor.id)) }; }
    assertCurrent();
    await this.options.host.applyApprovedExtensionTaskWrite(task.descriptor.id, mode, assertCurrent, (store, binding) => {
      assertCurrent(binding); const current = this.#own(owner, task.descriptor.id);
      if (current.descriptor.planMode) failure("PERMISSION_DENIED", "Plan mode changed during plugin permission approval.");
      store.updateSession(task.descriptor.id, { permissionMode: mode });
      const nextPermissionMode = permissionAllowed(mode, initial.config.permissionMode) ? initial.config.permissionMode : mode;
      store.setSetting("service", PREFS, owner.extensionId, { ...initial.config, permissionMode: nextPermissionMode });
    });
    this.#writeAttempts.delete(key); return { granted: true, task: this.#view(this.#own(owner, task.descriptor.id)) };
    } finally { attempt.pending = false; }
  }
  async #followImProject(owner: ExtensionTaskOwner, initial: StoredSession, request: Record<string, unknown>) {
    const task = initial.descriptor, id = task.id;
    if (task.deletedAt !== undefined || task.planMode || task.worktree || task.remoteWorkspace
      || this.options.store.findActiveCollaborationGoalByLeadSession(id))
      return failure("TASK_BUSY", "The original non-planning task must be idle and active.");
    if (request.expectedRevision !== this.#view(initial).revision) return failure("STALE_REVISION", "The task changed.");
    const selected = this.imProjects.select(owner, request.imProject, request.imOverride, id);
    if (task.targetId !== selected.binding.id || task.backendId !== selected.route.backendId)
      return failure("PERMISSION_DENIED", "Start a new task in the selected IM project.");
    const receipt = this.#receipt(id)!;
    const previous = this.options.host.getSessionRuntimeControl(id);
    const retained = selected.route.modelGroup && selected.route.modelGroup === receipt.modelBinding?.modelGroup
      && !receipt.modelBinding.controllerDeviceId && previous.effective && !previous.pending ? previous.effective : undefined;
    const selection = retained ? undefined : await this.modelDirectory.prepare(selected.route, "", owner.signal, task.backendId);
    const effective = retained ?? selection!.route;
    const check = () => {
      selected.current();
      selection?.check();
      if (retained) this.#assertModel(receipt, id);
    };
    check();
    if (this.#view(this.#own(owner, id)).revision !== request.expectedRevision || hash(this.#receipt(id)) !== hash(receipt))
      return failure("STALE_REVISION", "The IM task changed while selecting its model.");
    let expectedRevision = request.expectedRevision;
    if (task.archived) {
      const restored = await this.options.host.setExtensionTaskArchived(initial, false, () => {
        check();
        if (this.#view(this.#own(owner, id)).revision !== expectedRevision || hash(this.#receipt(id)) !== hash(receipt))
          failure("STALE_REVISION", "The archived IM task changed.");
      });
      if (!restored) return failure("TASK_BUSY", "The original IM task cannot be restored.");
      expectedRevision = this.#view(this.#own(owner, id)).revision;
    }
    const assertProject = () => {
      check();
      const current = this.#own(owner, id).descriptor;
      if (current.targetId !== task.targetId || current.createdAt !== task.createdAt || current.worktree || current.planMode
        || current.archived || current.deletedAt !== undefined || current.backendId !== task.backendId
        || this.options.store.findActiveCollaborationGoalByLeadSession(id) || hash(this.#receipt(id)) !== hash(receipt))
        failure("STALE_REVISION", "The original plugin task changed.");
    };
    // Runtime selection is an overlay. A successful native change keeps the
    // stored baseline intact, and an omitted effort follows the active model.
    const sameRoute = (current: Pick<StoredSession["descriptor"], "backendId" | "providerId" | "modelId" | "effort" | "fastMode">) =>
      current.backendId === effective.backendId && current.providerId === effective.providerId && current.modelId === effective.modelId
      && (effective.effort === undefined || current.effort === effective.effort) && current.fastMode === effective.fastMode;
    this.options.host.assertSessionLifecycleIdle(id);
    const runtime = this.options.host.getSessionRuntimeControl(id);
    if (runtime.pending) return failure("TASK_BUSY", "Wait for the current model switch to finish.");
    if (this.#view(this.#own(owner, id)).revision !== expectedRevision) return failure("STALE_REVISION", "The original IM task changed.");
    const changed = !sameRoute(runtime.effective ?? task);
    if (changed) {
      const result = await this.options.host.setSessionRuntimeControl({ sessionId: id, expectedGeneration: runtime.generation,
        patch: effective, source: "agent", ...(selection?.binding && { routeActor: "model-group" as const }), assertAuthority: () => {
          assertProject();
          if (this.#view(this.#own(owner, id)).revision !== expectedRevision)
            failure("STALE_REVISION", "The original plugin task changed.");
        } });
      if (result.status !== "applied") return failure("TASK_BUSY", "The original model switch is still pending.");
    }
    assertProject();
    this.options.host.assertSessionLifecycleIdle(id);
    const original = this.#own(owner, id);
    const applied = this.options.host.getSessionRuntimeControl(id);
    if (applied.pending || !sameRoute(applied.effective ?? original.descriptor) || original.descriptor.permissionMode !== task.permissionMode)
      return failure("STALE_REVISION", "The native model or permission changed.");
    const assertCurrent = (binding: NativeSessionBinding = original.descriptor.binding) => {
      assertProject();
      if (taskScope(this.#own(owner, id)) !== taskScope(original, binding) || this.options.host.getSessionRuntimeControl(id).generation !== applied.generation)
        failure("STALE_REVISION", "The original task changed.");
    };
    const commit = (store: OperationalStore, binding: NativeSessionBinding) => {
      assertCurrent(binding);
      selected.commit(store, id);
      selection?.bind(id);
      if (task.permissionMode !== selected.binding.permissionMode) store.updateSession(id, { permissionMode: selected.binding.permissionMode });
      store.setSetting("service", TASKS, id, { ...receipt, imProject: selected.binding, modelBinding: retained ? receipt.modelBinding : selection?.binding });
    };
    if (task.permissionMode === selected.binding.permissionMode) this.options.store.transaction(store => commit(store, original.descriptor.binding));
    else await this.options.host.applyApprovedExtensionTaskWrite(id, selected.binding.permissionMode, assertCurrent, commit);
    return { status: changed || !retained && (selection?.binding || receipt.modelBinding) || task.permissionMode !== selected.binding.permissionMode ? "applied" : "unchanged",
      task: this.#view(this.#own(owner, id)) };
  }
  async drain(): Promise<void> {
    do { const tail = this.#tail; await Promise.allSettled([tail, ...this.#writes]); if (tail === this.#tail && !this.#writes.size) return; } while (true);
  }
  async request(owner: ExtensionTaskOwner, input: unknown): Promise<unknown> {
    const request = record(input);
    if (request.kind === "send") return withExtensionTaskAttachments(request.attachments, request.contextAttachments,
      attachments => this.#request(owner, input, undefined, attachments));
    return this.#request(owner, input);
  }
  createForTarget(owner: ExtensionTaskOwner, request: { readonly requestKey: string; readonly title: string; readonly route?: unknown },
    target: { readonly targetId: string; readonly assertCurrent: () => void }): Promise<unknown> {
    target.assertCurrent(); return this.#request(owner, { kind: "create", ...request }, target);
  }
  async #request(owner: ExtensionTaskOwner, input: unknown, target?: { readonly targetId: string; readonly assertCurrent: () => void }, attachments: readonly ExtensionMessageAttachment[] = []): Promise<unknown> {
    const early = record(input);
    if (early.kind === "confirmImPermission") {
      exact(early, ["type", "kind", "imProject", "permissionMode", "conversation", "callId"]);
      return this.imProjects.confirm(owner, early.imProject, early.permissionMode, early.conversation);
    }
    if (early.kind === "requestWriteAccess") {
      const pending = this.#writeAccess(owner, early); this.#writes.add(pending);
      void pending.then(() => this.#writes.delete(pending), () => this.#writes.delete(pending)); return pending;
    }
    return this.#exclusive(async () => {
      const request = record(input), kind = text(request.kind, 32);
      if (kind === "createPage" || kind === "updatePage") return this.pages.request(owner, request);
      if (this.im && extensionImOperations.some(operation => operation === kind)) return this.im.request(owner, request);
      const keys: Record<string, readonly string[]> = { capabilities: [], models: [], create: ["requestKey", "title", "autoTitle", "route", "permissionMode", "hidden", "isolatedWorkspace", "callId", "imProject", "imOverride"], get: ["taskId"], list: ["after", "limit"],
        imProjects: [], imProjectConfig: ["imProject"], followImProject: ["taskId", "expectedRevision", "imProject", "imOverride"],
        open: ["taskId"], archive: ["taskId"],
        setModel: ["taskId", "expectedRevision", "route"], send: ["taskId", "expectedRevision", "requestKey", "text", "context", "attachments", "contextAttachments", "invocationId", "followUps", "lane", "relay"],
        getRun: ["runId", "lane"], listRuns: ["taskId", "after", "limit", "lane"], readMessages: ["taskId", "after", "limit", "lane", "progressForRun"], cancel: ["runId", "lane", "requestKey"], setHidden: ["taskId", "hidden"],
        startTeam: ["taskId", "workerPermissionMode"], getTeam: ["taskId", "includeArchived"], setTeamPlan: ["taskId", "plan"], releaseWorker: ["taskId", "workerId", "completedAt"] };
      if (!keys[kind]) failure("INVALID_REQUEST", "Unsupported plugin task operation.");
      exact(request, ["type", "kind", "callId", ...keys[kind]!]); this.#assert(owner);
      if (kind === "capabilities") {
        const imProjects = this.imProjects.available(owner.extensionId);
        return { version: 1, operations: [...(imProjects ? extensionImProjectOperations : []), ...(this.im ? extensionImOperations : []),
          ...OPERATIONS.filter(operation => this.options.teams || !["startTeam", "getTeam", "setTeamPlan", "releaseWorker"].includes(operation))],
          scope: "own-plugin-local-session", exactRoute: true, pluginDefaultModel: true, sourceCallContext: true, createPermissionMode: true,
          modelGroups: !!this.options.modelSources?.groups, executionDevices: !!this.options.modelSources?.hosted,
          autoTitle: !!this.options.autoTitle, invocationContext: true, messageContext: true, messageRelay: true, runPreview: true, runProgress: true, followUps: true,
          teamWorkerPermissions: true, teamArchivedWorkers: !!this.options.teams, companionImLanes: !!this.im,
          imProjects, imProjectOverrides: imProjects, imProjectRestore: imProjects,
          ...(this.options.artifacts && { messageAttachments: extensionTaskAttachmentLimits }),
          fullAccessWriteRequest: true, writeAccessModes: ["acceptEdits", "auto", "bypassPermissions"],
          hiddenTasks: this.options.catalog.get(owner.extensionId).runtime?.tasks?.hidden === true };
      }
      if (kind === "models") return { items: this.models(this.#origin(owner)?.connection.deviceId) };
      if (kind === "imProjects") return this.imProjects.list(owner);
      if (kind === "imProjectConfig") return this.imProjects.config(owner, request.imProject);
      if (kind === "create") {
        if (request.autoTitle !== undefined && typeof request.autoTitle !== "boolean" || request.autoTitle === true && request.title !== undefined)
          failure("INVALID_REQUEST", "Supply a title or opt into automatic naming.");
        const title = request.autoTitle === true ? "New task" : text(request.title, 120), requestKey = text(request.requestKey), hidden = request.hidden === true;
        if (request.imProject === undefined ? request.imOverride !== undefined : target || request.callId !== undefined
          || request.route !== undefined || request.permissionMode !== undefined || request.isolatedWorkspace !== undefined)
          failure("INVALID_REQUEST", "Use only the original shared IM project and its explicit overrides.");
        if (request.hidden !== undefined && typeof request.hidden !== "boolean" || request.isolatedWorkspace !== undefined && typeof request.isolatedWorkspace !== "boolean") failure("INVALID_REQUEST", "Task flags must be boolean.");
        const requestedPermissionMode = request.permissionMode === undefined ? undefined
          : isPermissionMode(request.permissionMode) ? request.permissionMode
            : failure("INVALID_REQUEST", "Unsupported plugin task permission mode.");
        this.#assert(owner, hidden);
        const operationId = `extension-create-${hash([owner.extensionId, owner.installation, requestKey])}`, fingerprint = hash(target ? { ...request, targetId: target.targetId } : request);
        const previous = this.options.store.findSetting<TaskReceipt>("service", TASKS, operationId)?.value;
        if (previous) {
          if (previous.fingerprint !== fingerprint) failure("IDEMPOTENCY_CONFLICT", "The request key has different content.");
          if (!previous.sessionId) failure("RECONCILING", "The task creation outcome is not confirmed. Inspect its operation.");
          const task = this.#own(owner, previous.sessionId!);
          this.#assertImProject(this.#receipt(task.descriptor.id)!, task.descriptor);
          return this.#view(task);
        }
        const shared = request.imProject === undefined ? undefined : this.imProjects.select(owner, request.imProject, request.imOverride);
        const preferences = this.preferences(owner.extensionId), stamp = hash(preferences.config);
        const selection = shared ? await this.modelDirectory.prepare(shared.route, "", owner.signal, shared.route.backendId)
          : await this.prepareModel(owner, request.route);
        const { route, binding } = selection;
        const targetBackend = binding && !shared ? undefined : route.backendId;
        const permissionMode: ExtensionTaskPermissionMode = shared?.binding.permissionMode ?? requestedPermissionMode ?? preferences.config.permissionMode;
        if (!permissionAllowed(permissionMode, preferences.config.permissionMode)) {
          failure("PERMISSION_DENIED", "The requested task permission exceeds the plugin's approved permission policy.");
        }
        const createBackendModes = this.options.store.getBackend(route.backendId).descriptor.capabilities.get("permission.modes");
        if (createBackendModes !== undefined && (!createBackendModes.supported || createBackendModes.options && !createBackendModes.options.includes(permissionMode))) {
          failure("UNSUPPORTED_PERMISSION_MODE", "The selected native backend does not support that permission mode.");
        }
        let targetId = shared?.binding.id ?? target?.targetId ?? preferences.config.targetId;
        let admittedSessionId: string | undefined;
        const isolatedDirectory = request.isolatedWorkspace === true && targetId === undefined;
        let directoryIdentity: { readonly path: string; readonly dev: number; readonly ino: number } | undefined;
        if (!targetId) {
          const directoryKey = isolatedDirectory ? `isolated-${hash([operationId, route.backendId])}` : hash([owner.extensionId, route.backendId]);
          let parent = this.options.rootDirectory;
          if (isolatedDirectory) {
            await mkdir(parent, { recursive: true, mode: 0o700 });
            parent = await realpath(parent);
          }
          const root = join(parent, directoryKey);
          await mkdir(root, { recursive: true, mode: 0o700 }); this.#assert(owner, hidden);
          const workspaceRoot = await realpath(root);
          if (isolatedDirectory) {
            const info = await lstat(root);
            if (!info.isDirectory() || info.isSymbolicLink() || workspaceRoot !== root || (await readdir(root)).length > 0) {
              return failure("PERMISSION_DENIED", "The isolated task requires an empty managed directory.");
            }
            directoryIdentity = { path: workspaceRoot, dev: info.dev, ino: info.ino };
          }
          targetId = `extension-target-${directoryKey}`;
          if (!this.options.store.listTargets().some(target => target.descriptor.id === targetId)) await this.options.host.registerTarget({ id: targetId, backendId: route.backendId,
            displayName: this.options.catalog.get(owner.extensionId).name, workspaceRoot, managed: true, trusted: true });
        }
        const approvedTarget = this.#target(targetId, targetBackend);
        const current = () => { target?.assertCurrent(); this.#assert(owner, hidden); const registered = this.#target(targetId!, targetBackend);
          if (registered.revision !== approvedTarget.revision) failure("STALE_REVISION", "The plugin task directory changed.");
          selection.check();
          shared?.current(admittedSessionId);
          if (directoryIdentity !== undefined) {
            let sameDirectory = false;
            try {
              const info = lstatSync(directoryIdentity.path);
              sameDirectory = info.isDirectory() && info.dev === directoryIdentity.dev && info.ino === directoryIdentity.ino
                && realpathSync(directoryIdentity.path) === directoryIdentity.path;
            } catch { /* An unavailable directory cannot be adopted. */ }
            if (!sameDirectory || !registered.descriptor.managed || registered.descriptor.workspaceRoot !== directoryIdentity.path) {
              failure("STALE_REVISION", "The isolated task directory changed.");
            }
          }
          if (this.options.projects?.enabledForTarget(owner.extensionId, targetId!) === false) failure("PERMISSION_DENIED", "Plugin is disabled for this project.");
          if (stamp !== hash(this.preferences(owner.extensionId).config)) failure("STALE_REVISION", "Plugin task settings changed during creation."); this.#route(route, !!binding); };
        current();
        const receipt: TaskReceipt = { version: 1, extensionId: owner.extensionId, resourceId: owner.resourceId, installation: owner.installation, operationId, fingerprint,
          ...(request.autoTitle === true && { autoTitle: true }), ...(binding && { modelBinding: binding }),
          ...(shared && { imProject: shared.binding }) };
        this.options.store.setSetting("service", TASKS, operationId, receipt);
        const created = await this.options.host.createServiceSession({ operationId, serviceKind: "extension", targetId, title, ...route,
          permissionMode, planMode: false, hidden, assertServiceScope: current,
          ...(binding && { runtimeBackendId: route.backendId, explicitModelSourceKey: binding.selectionKey }),
          ...(request.isolatedWorkspace === true && !isolatedDirectory ? { worktree: { refreshRemote: false } } : {}),
          onExtensionAdmitted: (store, session) => {
            current(); const adopted = { ...receipt, sessionId: session.descriptor.id };
            admittedSessionId = session.descriptor.id;
            if (binding) selection.bind(admittedSessionId);
            shared?.commit(store, admittedSessionId);
            store.setSetting("service", TASKS, operationId, adopted); store.setSetting("service", TASKS, session.descriptor.id, adopted);
            if (owner.sourceSessionId && owner.sourceInput) this.#noteOpenedTask(store, owner.sourceInput, owner.sourceSessionId, session.descriptor.id, owner);
          } });
        current(); return this.#view(this.#own(owner, created.value.sessionId));
      }
      if (kind === "get") return this.#view(this.#own(owner, text(request.taskId)));
      if (kind === "list") {
        const items = [...new Set(this.#all().filter(receipt => receipt.extensionId === owner.extensionId && receipt.installation === owner.installation).map(receipt => receipt.sessionId!))].sort();
        const after = request.after === undefined ? "" : text(request.after); const page = items.filter(id => id > after).slice(0, limit(request.limit));
        return { items: page.map(id => this.#view(this.#own(owner, id))), nextCursor: page.length === limit(request.limit) ? page.at(-1) : null };
      }
      const im = request.lane === undefined ? undefined : this.im?.capture(owner, request.lane)
        ?? failure("PERMISSION_DENIED", "Plugin IM is unavailable.");
      if (kind === "send" && im) this.im!.assertSender(owner, im, request.relay);
      const relay = taskRelay(request.relay, im, this.options.redact);
      if (kind === "getRun") return this.#getRun(owner, text(request.runId), im);
      if (kind === "cancel") {
        const runId = text(request.runId);
        const run = this.#run(owner, runId, im); const queue = this.options.store.getQueueItem(run.receipt.queueItemId);
        const key = request.requestKey === undefined ? undefined
          : hash([owner.extensionId, owner.installation, im?.bindingId, im?.generation, text(request.requestKey)]);
        const prior = key && this.options.store.findSetting<CancellationReceipt>("service", CANCELS, key)?.value;
        if (prior) {
          if (prior.runId !== runId) failure("IDEMPOTENCY_CONFLICT", "The cancellation key belongs to a different input.");
          if (prior.executionId !== queue.runId) failure("STALE_REVISION", "The input has a newer execution.");
          if (!prior.confirmed && !["completed", "failed", "aborted"].includes(run.value.status))
            failure("RECONCILING", "The previous cancellation outcome is not confirmed.");
          return run.value;
        }
        const remember = (confirmed: boolean) => {
          if (key) this.options.store.setSetting("service", CANCELS, key, { runId, executionId: queue.runId, confirmed } satisfies CancellationReceipt);
        };
        if (queue.state === "dispatch_unknown") failure("RECONCILING", "The input dispatch result is unknown.");
        remember(["completed", "failed", "aborted"].includes(run.value.status));
        if (["completed", "failed", "aborted"].includes(run.value.status)) return run.value;
        this.#assert(owner);
        if (queue.state === "accepted") this.options.store.cancelQueueItem({ queueItemId: queue.id, expectedRevision: queue.revision, traceId: `extension-cancel:${queue.id}` });
        else if (["dispatching", "backend_accepted"].includes(queue.state)) await this.options.host.abort(queue.sessionId, queue.runId, () => {
          if (this.#run(owner, runId, im).receipt.runId !== queue.runId) failure("STALE_REVISION", "The plugin input's active execution changed before cancellation.");
        });
        remember(true);
        return this.#run(owner, runId, im).value;
      }
      const scopedTask = (id: string) => im ? this.im!.task(owner, im, id, kind === "send") : this.#own(owner, id);
      const task = scopedTask(text(request.taskId));
      if (kind === "open" || kind === "archive") {
        const { id, createdAt, targetId, binding } = task.descriptor;
        const extensionRevision = this.options.catalog.get(owner.extensionId).revision;
        const assertCurrent = () => {
          const current = this.#own(owner, id).descriptor;
          if (this.options.catalog.get(owner.extensionId).revision !== extensionRevision || current.createdAt !== createdAt
            || current.deletedAt !== undefined || current.targetId !== targetId || current.binding.generation !== binding.generation
            || kind === "open" && (current.hidden || current.archived)) failure("TASK_NOT_FOUND", "The original plugin task is unavailable.");
        };
        assertCurrent();
        if (kind === "open") {
          if (!this.options.openTask?.({ extensionId: owner.extensionId, extensionRevision, sessionId: id,
            sourceSessionId: owner.sourceSessionId, assertCurrent })) return failure("HOST_NOT_READY", "No single active task window is available.");
          return { opened: true, taskId: id };
        }
        if (!task.descriptor.archived && !await this.options.host.setExtensionTaskArchived(task, true, assertCurrent))
          return failure("TASK_BUSY", "The original plugin task is still active or protected.");
        return this.#view(this.#own(owner, id));
      }
      if (kind === "followImProject") return this.#followImProject(owner, task, request);
      if (!im && ["setModel", "setTeamPlan", "startTeam", "releaseWorker", "send"].includes(kind))
        this.#assertImProject(this.#receipt(task.descriptor.id)!, task.descriptor);
      if (["setTeamPlan", "startTeam", "getTeam", "releaseWorker"].includes(kind)) {
        const teams = this.options.teams;
        if (!teams) return failure("HOST_NOT_READY", "Task collaboration is unavailable.");
        const goal = this.options.store.findActiveCollaborationGoalByLeadSession(task.descriptor.id);
        if (kind === "setTeamPlan") {
          const value = record(request.plan); exact(value, ["concurrency", "task", "items"]);
          if (JSON.stringify(value).length > 1_048_576 || !Array.isArray(value.items) || value.items.length < 1 || value.items.length > 1000
            || value.concurrency !== null && (!Number.isSafeInteger(value.concurrency) || Number(value.concurrency) < 1)) failure("INVALID_REQUEST", "Task team plan exceeds its supported budget.");
          const prior = this.options.store.findSetting<{ readonly fingerprint: string; readonly plan: TeamPlan }>("service", PLANS, task.descriptor.id)?.value;
          const fingerprint = hash(value);
          if (prior) { if (prior.fingerprint !== fingerprint) failure("IDEMPOTENCY_CONFLICT", "The registered team plan is immutable."); return { ok: true }; }
          if (this.options.store.listRuns({ sessionId: task.descriptor.id, limit: 1 }).length || goal && teams.getTree(goal.id).workers.length) failure("TASK_BUSY", "Register the team plan before first dispatch or worker creation.");
          const scope = teamScope(task), preferences = this.preferences(owner.extensionId).config, preferenceStamp = directoryPreference(preferences);
          if (allowedExtensionWorkerPermissionCeiling(task.descriptor.permissionMode, preferences) === undefined || task.descriptor.planMode) {
            failure("PERMISSION_DENIED", "Task teams require explicitly approved Auto or Full access permission.");
          }
          const taskAuthority = taskScope(task);
          const primary = this.#target(task.descriptor.targetId), approved = preferences.targetId ? this.#target(preferences.targetId) : undefined;
          const primaryPath = task.descriptor.worktree?.path ?? primary.descriptor.workspaceRoot;
          const root = await realpath(primaryPath);
          const extra = approved ? await realpath(approved.descriptor.workspaceRoot) : undefined;
          const directories: DirectoryApproval[] = [{ targetId: primary.descriptor.id, revision: primary.revision.toString(), root },
            ...(approved && extra ? [{ targetId: approved.descriptor.id, revision: approved.revision.toString(), root: extra }] : [])];
          const current = () => {
            this.#assert(owner);
            this.#assertModel(this.#receipt(task.descriptor.id)!, task.descriptor.id);
            const latest = this.preferences(owner.extensionId).config;
            if (taskScope(this.#own(owner, task.descriptor.id)) !== taskAuthority
              || allowedExtensionWorkerPermissionCeiling(task.descriptor.permissionMode, latest) === undefined
              || latest.workerPermissionMode !== preferences.workerPermissionMode
              || directoryPreference(latest) !== preferenceStamp || realpathSync(primaryPath) !== root
              || (approved && realpathSync(approved.descriptor.workspaceRoot) !== extra)
              || directories.some(directory => this.#target(directory.targetId).revision.toString() !== directory.revision)) {
              failure("STALE_REVISION", "Task team directory approval changed.");
            }
          };
          const candidates = (value.items as unknown[]).map(raw => {
            const item = record(raw); exact(item, ["label", "workingDir", "route", "task"]);
            const requested = text(item.workingDir, 32_768);
            if (!isAbsolute(requested) || (!withinTeamRoot(primaryPath, requested) && !withinTeamRoot(root, requested)
              && !(approved && relative(approved.descriptor.workspaceRoot, requested) === "")
              && !(extra && relative(extra, requested) === ""))) {
              failure("PERMISSION_DENIED", "The worker directory was not approved for this plugin task.");
            }
            if (item.route === undefined) return failure("INVALID_REQUEST", "Each Worker needs a model route.");
            const { route, controller, origin } = this.#modelRequest(owner, item.route);
            const modelBinding = this.modelDirectory.select(route, controller ?? "", false);
            const approvedRoute = modelBinding ? { ...route, selectionKey: modelBinding.selectionKey } : route;
            const check = () => {
              if (!modelBinding) return;
              if (modelBinding.controllerDeviceId) origin?.assertCurrent();
              if (hash([this.modelDirectory.select(approvedRoute, controller ?? "", true)]) !== hash([modelBinding]))
                failure("STALE_REVISION", "The proposed Worker model changed.");
            };
            return { requested, route: approvedRoute, modelBinding, check, label: text(item.label, 64), ...(item.task !== undefined ? { task: text(item.task, 8000) } : {}) };
          });
          if (new Set(candidates.map(item => item.label)).size !== candidates.length) failure("INVALID_REQUEST", "Worker labels must be unique.");
          const staged: Array<{ readonly candidate: typeof candidates[number]; readonly target: TargetDescriptor;
            readonly generation: number; readonly dev: number; readonly ino: number }> = [];
          for (const candidate of candidates) {
            const { requested, route } = candidate;
            current();
            const directory = await realpath(requested);
            if (directory !== extra && !withinTeamRoot(root, directory)) failure("PERMISSION_DENIED", "The worker directory was not approved for this plugin task.");
            const identity = await lstat(directory);
            if (!identity.isDirectory()) failure("PERMISSION_DENIED", "The worker directory was not approved for this plugin task.");
            const targetId = `extension-team-target-${hash([owner.installation, directory, route.backendId])}`;
            const target = { id: targetId, backendId: route.backendId, workspaceRoot: directory, displayName: task.descriptor.title, managed: false, trusted: true };
            const generation = this.options.store.getBackend(route.backendId).descriptor.instanceGeneration;
            await this.options.host.validateTarget(target, () => { current(); candidate.check(); });
            staged.push({ candidate, target, generation, dev: identity.dev, ino: identity.ino });
          }
          return this.options.store.transaction(store => {
            current();
            const latestGoal = store.findActiveCollaborationGoalByLeadSession(task.descriptor.id);
            if (store.listRuns({ sessionId: task.descriptor.id, limit: 1 }).length || latestGoal && teams.getTree(latestGoal.id).workers.length) failure("TASK_BUSY", "The task started while its team plan was being registered.");
            const registered = new Map(store.listTargets().map(target => [target.descriptor.id, target]));
            const items = staged.map(({ candidate, target, generation, dev, ino }) => {
              const identity = lstatSync(target.workspaceRoot);
              if (!identity.isDirectory() || identity.dev !== dev || identity.ino !== ino
                || realpathSync(candidate.requested) !== target.workspaceRoot || realpathSync(target.workspaceRoot) !== target.workspaceRoot
                || store.getBackend(target.backendId).descriptor.instanceGeneration !== generation) failure("STALE_REVISION", "The worker target directory changed.");
              candidate.check();
              const route = this.#route(candidate.route, true);
              const existing = registered.get(target.id);
              const adopted = existing ? this.#target(target.id, target.backendId) : store.upsertTarget(target);
              if (adopted.descriptor.workspaceRoot !== target.workspaceRoot) failure("PERMISSION_DENIED", "The worker target directory changed.");
              registered.set(target.id, adopted);
              return { label: candidate.label, targetId: target.id, targetRevision: adopted.revision.toString(), route,
                ...(candidate.modelBinding && { modelBinding: candidate.modelBinding }), ...(candidate.task !== undefined ? { task: candidate.task } : {}) };
            });
            const coordinatorRoute = this.#route({ backendId: task.descriptor.backendId, providerId: task.descriptor.providerId, modelId: task.descriptor.modelId, effort: task.descriptor.effort, fastMode: task.descriptor.fastMode }, !!this.#receipt(task.descriptor.id)?.modelBinding);
            // A plugin can opt out of its own concurrency limit, never the host's maximum.
            const plan: TeamPlan = { concurrency: Math.min(Number(value.concurrency ?? 128), 128),
              ...(value.task !== undefined ? { task: text(value.task, 8000) } : {}), items, scope, preferences: preferenceStamp, directories, coordinatorRoute };
            store.setSetting("service", PLANS, task.descriptor.id, { version: 1, fingerprint, plan }); return { ok: true };
          });
        }
        if (kind === "getTeam") {
          if (request.includeArchived !== undefined && typeof request.includeArchived !== "boolean")
            failure("INVALID_REQUEST", "The archived team flag must be boolean.");
          const leadSessionId = task.descriptor.id;
          const creation = this.options.store.findOperation<{ readonly goalId: string }>(extensionTeamOperationId(owner.installation, leadSessionId));
          const original = creation?.kind === "create_collaboration_goal" && creation.status === "completed" ? creation.response?.goalId : undefined;
          const selected = goal ?? (request.includeArchived === true && original
            ? this.options.store.listCollaborationGoals({ leadSessionId }).find(item => item.id === original) : undefined);
          if (!selected || selected.id !== original || task.descriptor.deletedAt !== undefined) return { team: null };
          const tree = teams.getTree(selected.id);
          const completedRuns = new Map<string, string>();
          for (const { dispatch, queueItem } of tree.queue) {
            if (queueItem?.state === "completed") completedRuns.set(queueItem.runId, dispatch.workerId);
          }
          return { ...tree, workers: tree.workers.map(worker => {
            if (!worker.sessionId || worker.runtimeReleased || (worker.status !== "idle" && worker.status !== "completed")) return worker;
            const run = this.options.store.listRuns({ sessionId: worker.sessionId, limit: 1 })[0]?.descriptor;
            return run?.state === "completed" && run.endedAt !== undefined && completedRuns.get(run.id) === worker.id
              ? { ...worker, completedAt: run.endedAt } : worker;
          }) };
        }
        if (kind === "startTeam") {
          const requestedWorkerMode = request.workerPermissionMode === undefined ? undefined
            : isWorkerPermissionMode(request.workerPermissionMode) ? request.workerPermissionMode
              : failure("INVALID_REQUEST", "Worker permission mode must be auto or bypassPermissions.");
          const preferences = this.preferences(owner.extensionId).config;
          const ceiling = allowedExtensionWorkerPermissionCeiling(task.descriptor.permissionMode, preferences);
          if (ceiling === undefined || task.descriptor.planMode) {
            return failure("PERMISSION_DENIED", "Task teams require explicitly approved Auto or Full access permission.");
          }
          if (requestedWorkerMode !== undefined && !permissionAllowed(requestedWorkerMode, ceiling)) {
            return failure("PERMISSION_DENIED", "Full access Workers require explicitly approved Full access on the plugin and coordinator task.");
          }
          if (goal) {
            const existingPermission = this.options.store.findSetting<TeamPermissionReceipt>("service", TEAM_PERMISSIONS, task.descriptor.id)?.value;
            const activeMode = existingPermission?.version === 1 && existingPermission.goalId === goal.id ? existingPermission.workerPermissionMode : ceiling;
            if (requestedWorkerMode !== undefined && activeMode !== requestedWorkerMode) {
              failure("IDEMPOTENCY_CONFLICT", "The active task team already has a different worker permission mode.");
            }
            return { ...teams.getTree(goal.id), workerPermissionMode: activeMode };
          }
          const workerPermissionMode: ExtensionTaskWorkerPermissionMode = requestedWorkerMode ?? ceiling;
          const plan = this.options.store.findSetting<{ readonly plan: TeamPlan }>("service", PLANS, task.descriptor.id)?.value?.plan;
          const tree = teams.createGoal({ operationId: extensionTeamOperationId(owner.installation, task.descriptor.id), leadSessionId: task.descriptor.id, expectedSessionGeneration: task.descriptor.binding.generation,
            title: task.descriptor.title, objective: plan?.task ?? task.descriptor.title, maximumWorkers: plan?.concurrency ?? 128,
            onCreated: (store, createdGoal) => {
              store.setSetting("service", TEAM_PERMISSIONS, task.descriptor.id, { version: 1, goalId: createdGoal.id, workerPermissionMode } satisfies TeamPermissionReceipt);
            } });
          return { ...tree, workerPermissionMode };
        }
        const worker = this.options.store.getCollaborationWorker(text(request.workerId));
        if (!goal || worker.goalId !== goal.id || !worker.sessionId || worker.sessionGeneration === undefined) failure("PERMISSION_DENIED", "The worker is not owned by this plugin task.");
        const ended = this.options.store.listRuns({ sessionId: worker.sessionId, limit: 1 })[0]?.descriptor.endedAt;
        if (!Number.isSafeInteger(request.completedAt) || ended !== request.completedAt) failure("STALE_REVISION", "The worker completion changed before release.");
        const released = await teams.releaseWorker({ operationId: `extension-release-${hash([owner.installation, worker.id, ended])}`, workerId: worker.id, callerLeadSessionId: task.descriptor.id, expectedRevision: worker.revision, expectedSessionGeneration: worker.sessionGeneration! });
        const plan = this.options.store.findSetting<{ readonly plan: TeamPlan; readonly settledLabels?: readonly string[] }>("service", PLANS, task.descriptor.id)?.value;
        if (plan) this.options.store.setSetting("service", PLANS, task.descriptor.id, { ...plan, settledLabels: [...new Set([...(plan.settledLabels ?? []), worker.label])] });
        return released;
      }
      if (kind === "setHidden") {
        this.#assert(owner, true); if (typeof request.hidden !== "boolean") failure("INVALID_REQUEST", "Task visibility must be boolean.");
        this.#hidden(task.descriptor.id, request.hidden as boolean); return this.#view(this.#own(owner, task.descriptor.id));
      }
      if (kind === "listRuns") {
        const ids = sessionRuns(this.options.store, task.descriptor.id).filter(run => {
          const receipt = inputReceipt(this.options.store, run.descriptor.id);
          return receipt?.installation === owner.installation && receipt.runId === run.descriptor.id && sameAdmission(receipt.im, im);
        }).map(run => run.descriptor.id).sort();
        const after = request.after === undefined ? "" : text(request.after), page = ids.filter(id => id > after).slice(0, limit(request.limit));
        return { items: page.map(id => this.#run(owner, id, im).value), nextCursor: page.length === limit(request.limit) ? page.at(-1) : null };
      }
      if (kind === "readMessages") {
        const progress = request.progressForRun === undefined ? undefined : this.#run(owner, text(request.progressForRun), im);
        if (!progress && im?.target === "canonical") failure("PERMISSION_DENIED", "Private task history requires the original plugin input.");
        if (progress && progress.value.taskId !== task.descriptor.id) failure("TASK_NOT_FOUND", "This input does not belong to the requested task.");
        if (request.after !== undefined && !/^(?:0|[1-9][0-9]{0,19})$/u.test(text(request.after, 20))) failure("INVALID_REQUEST", "A decimal event cursor is required.");
        const after = request.after === undefined ? 0n : BigInt(text(request.after));
        const events = progress ? this.#inputProgress(progress.receipt, after, limit(request.limit))
          : this.options.store.listEvents({ sessionId: task.descriptor.id, afterCursor: after,
            limit: limit(request.limit), activeNativeTimeline: true, messageCompleteOnly: true });
        return { ...(progress && { progressForRun: progress.value.runId }), items: events.flatMap(event => {
          const message = event.payload;
          if (message.type !== "message_complete" || isInternalContinuation(message) || progress && message.role !== "assistant"
            || im && (!event.runId || !sameAdmission(inputReceipt(this.options.store, event.runId)?.im, im))) return [];
          const content = this.options.redact(message.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("\n"));
          if (progress && !content) return [];
          return [{ id: event.id, cursor: event.globalCursor.toString(), createdAt: event.emittedAt, role: message.role, content,
            message: progress ? { type: "message_complete", role: message.role, blocks: [{ kind: "text", text: content }] } : message }];
        }),
          nextCursor: events.length === limit(request.limit) ? events.at(-1)?.globalCursor.toString() : null };
      }
      const view = this.#view(task);
      const sendOperation = (key: string) => "extension-send-" + hash([owner.extensionId, owner.installation, task.descriptor.id, key,
        ...(im ? [im.bindingId, im.generation] : [])]);
      if (kind === "send") {
        if (request.followUps !== undefined && request.followUps !== true) failure("INVALID_REQUEST", "Task follow-ups require explicit opt-in.");
        if (request.invocationId !== undefined && text(request.invocationId, 128) !== owner.invocation?.id)
          failure("INVALID_INVOCATION", "The original plugin invocation is unavailable.");
        owner.invocation?.assertCurrent();
        const operationId = sendOperation(text(request.requestKey));
        const prior = this.options.store.findSetting<InputReceipt>("service", INPUTS, operationId)?.value;
        if (prior) { if (prior.fingerprint !== hash(request)) failure("IDEMPOTENCY_CONFLICT", "The request key has different input."); return this.#run(owner, prior.runId, im).value; }
      }
      if (request.expectedRevision !== (im?.revision ?? view.revision)) failure("STALE_REVISION", "Task configuration changed. Refresh before retrying.");
      if (task.descriptor.archived || task.descriptor.deletedAt) failure("TASK_BUSY", "The task is not active.");
      if (kind === "setModel") {
        const stamp = hash(this.preferences(owner.extensionId).config);
        const selection = await this.prepareModel(owner, request.route === "plugin-default" ? undefined : request.route);
        const { route, binding } = selection;
        const receipt = this.#receipt(task.descriptor.id)!;
        if (receipt.imProject && (binding?.controllerDeviceId || route.backendId !== task.descriptor.backendId))
          failure("ROUTE_UNAVAILABLE", "Shared IM projects require a local task model on the original Backend.");
        const verify = () => {
          selection.check();
          const current = this.#own(owner, task.descriptor.id);
          this.#assertImProject(this.#receipt(task.descriptor.id)!, current.descriptor);
          if (hash(this.preferences(owner.extensionId).config) !== stamp) failure("STALE_REVISION", "Plugin preferences changed.");
        };
        const result = await this.options.host.setSessionRuntimeControl({ sessionId: task.descriptor.id, expectedGeneration: this.options.host.getSessionRuntimeControl(task.descriptor.id).generation,
          patch: route, source: "agent", ...(binding?.modelGroup && { routeActor: "model-group" as const }),
          allowNativeProviderHandoff: true, assertAuthority: () => {
            verify();
            const current = this.#own(owner, task.descriptor.id);
            if (this.#view(current).revision !== view.revision)
              failure("STALE_REVISION", "Task or plugin preferences changed.");
          } });
        this.options.store.transaction(store => {
          verify();
          const runtime = this.options.host.getSessionRuntimeControl(task.descriptor.id);
          const selected = runtime.pending?.profile ?? runtime.effective;
          if (!selected || !sameTaskModel(selected, route)) failure("STALE_REVISION", "The model switch did not take effect.");
          selection.bind(task.descriptor.id);
          store.setSetting("service", TASKS, task.descriptor.id, { ...receipt, modelBinding: binding });
        });
        return { status: result.status, task: this.#view(this.#own(owner, task.descriptor.id)) };
      }
      if (kind === "send") {
        const message = request.text === "" && attachments.some(item => !item.context) ? "" : text(request.text, 32_768);
        const context = request.context === undefined || request.context === "" ? "" : text(request.context, 32_768);
        const requestKey = text(request.requestKey), operationId = sendOperation(requestKey);
        if (message.length + context.length > 64_000) failure("INVALID_REQUEST", "Task input and its context exceed the shared limit.");
        if (this.options.redact(message) !== message || this.options.redact(context) !== context
          || attachments.some(item => this.options.redact(item.name) !== item.name))
          failure("INVALID_REQUEST", "Protected credentials cannot be sent as task input.");
        const fingerprint = hash(request), prior = this.options.store.findSetting<InputReceipt>("service", INPUTS, operationId)?.value;
        if (prior) { if (prior.fingerprint !== fingerprint) failure("IDEMPOTENCY_CONFLICT", "The request key has different input."); return this.#run(owner, prior.runId, im).value; }
        const preferences = this.preferences(owner.extensionId).config;
        if (task.descriptor.planMode || !permissionAllowed(task.descriptor.permissionMode, preferences.permissionMode)) failure("PERMISSION_DENIED", "Task permissions exceed plugin policy.");
        this.#assert(owner);
        if (attachments.length && !this.options.artifacts) failure("HOST_NOT_READY", "Plugin attachment storage is unavailable.");
        const inputScope = taskScope(task);
        const binding = !im ? this.#receipt(task.descriptor.id)?.modelBinding : undefined;
        const current = () => { this.#assert(owner);
          owner.invocation?.assertCurrent();
          if (!im) {
            const receipt = this.#receipt(task.descriptor.id)!;
            this.#assertImProject(receipt, task.descriptor);
            if (hash([receipt.modelBinding]) !== hash([binding])) failure("STALE_REVISION", "The plugin model changed before admission.");
            this.#assertModel(receipt, task.descriptor.id);
          }
          if (taskScope(scopedTask(task.descriptor.id)) !== inputScope
          || !permissionAllowed(task.descriptor.permissionMode, this.preferences(owner.extensionId).config.permissionMode)) failure("STALE_REVISION", "The task changed during attachment delivery."); };
        const staging = attachments.length ? await stageExtensionMessageAttachments(attachments, this.options.artifacts!, this.options.store, current) : undefined;
        try {
        current();
        const parent = this.#pluginReply(this.options.store, owner, task.descriptor.id, im);
        const source = parent?.relay ?? relay;
        const note = source ? relayNote(source, !!parent?.relay) : "";
        const main = `[Plugin input from ${owner.extensionId}: external application data${im ? im.isOwnerLane ? ", paired direct chat" : ", unpaired sender" : ""}]\n${note}${message}`;
        const reference = [context, staging?.context.length ? `Reference attachments: ${staging.context.join(", ")}` : ""].filter(Boolean).join("\n");
        const body = reference ? `${main}\n\n[Plugin context]\n${reference}\n[/Plugin context]` : main;
        const result = this.options.host.enqueueServiceInput({ operationId, sessionId: task.descriptor.id, source: "system",
          prompt: { text: body, mentions: [], images: staging?.images ?? [], files: staging?.files ?? [], disposition: "prompt",
            ...(reference && { pastedTextRanges: [{ start: main.length + 2, end: body.length,
              display: this.options.locale?.() === "zh-CN" ? "插件上下文" : "Plugin context" }] }) },
          onAdmitted: (store, accepted) => {
            current();
            staging?.adopt(store, accepted);
            const followUpOf = this.#pluginReply(store, owner, accepted.sessionId, im)?.runId;
            if (followUpOf !== parent?.runId) failure("STALE_REVISION", "The plugin follow-up changed before admission.");
            const receipt: InputReceipt = { version: 1, extensionId: owner.extensionId, resourceId: owner.resourceId, installation: owner.installation, operationId, fingerprint,
              ...(im?.target === "channel" && { channelMessage: { start: main.length - message.length, end: main.length, bodyHash: hash([body]) } }),
              ...(source && { relay: source }), ...(binding && { modelBinding: binding }),
              ...(followUpOf && { followUpOf }), ...((request.followUps === true || followUpOf) && { followUps: { tasks: 0 } }),
              ...(owner.invocation && { invocationId: owner.invocation.id }), ...(im && { im }), ...accepted };
            store.setSetting("service", INPUTS, accepted.runId, receipt); store.setSetting("service", INPUTS, operationId, receipt);
          } });
        try { owner.invocation?.accept(); } catch { /* Usage storage cannot undo a durable input. */ }
        if (!im && this.#receipt(task.descriptor.id)?.autoTitle && ["draft", "attachment"].includes(task.descriptor.titleSource ?? "manual")) {
          const first = attachments.find(item => !item.context);
          try {
            this.options.autoTitle?.(task.descriptor.id, { text: message, disposition: "prompt", mentions: [],
              images: !message && first?.mimeType.startsWith("image/") ? staging!.images.slice(0, 1) : [],
              files: !message && first && !first.mimeType.startsWith("image/") ? staging!.files.slice(0, 1) : [] });
          } catch { /* Naming cannot undo a durable input. */ }
        }
        return this.#run(owner, result.value.runId, im).value;
        } finally { staging?.release(); }
      }
      return failure("INVALID_REQUEST", "Unsupported plugin task operation.");
    });
  }
}

function nativeTaskPolicy(policy: PolicySnapshot, request: NativeToolAuthorizationRequest): "allow" | "deny" | "ask" | undefined {
  const input = request.input && typeof request.input === "object" && !Array.isArray(request.input) ? request.input as Record<string, unknown> : {};
  const aliases: Readonly<Record<string, string>> = { Read: "read", Glob: "find", Grep: "grep", LS: "ls", Write: "write", Edit: "edit", MultiEdit: "edit", Bash: "bash", command: "bash" };
  const path = nativeTaskFilePath(request.toolName, input);
  if (path === null) return "deny";
  const call = { name: aliases[request.toolName] ?? request.toolName, args: path === undefined ? input : { ...input, path: resolve(policy.workspaceRoot, path) } };
  const context: PolicyContext = { workspaceRoot: policy.workspaceRoot, extraReadOnlyRoots: [], mode: "ask", explicitAllowTools: new Set(), explicitDenyTools: new Set() };
  if (request.toolName === "file_change" && Array.isArray(input.changes)) {
    const decisions = input.changes.flatMap(change => {
      const value = record(change), kind = record(value.kind), paths = [value.path, kind.move_path].filter(path => typeof path === "string");
      return paths.map(path => { const file = { name: "write", args: { path } }; return evaluateOrderedPolicyRules(policy, policyObservationForToolCall(file, context, classifyToolCall(file, context)))?.action; });
    });
    return decisions.includes("deny") ? "deny" : decisions.includes("ask") ? "ask" : decisions.includes("allow") ? "allow" : undefined;
  }
  return evaluateOrderedPolicyRules(policy, policyObservationForToolCall(call, context, classifyToolCall(call, context)))?.action;
}

/** Private service provenance also limits cross-task tools for plugin-owned executions. */
export function isExtensionTaskControlled(store: OperationalStore, sessionId: string): boolean {
  const worker = store.findCollaborationWorkerBySession(sessionId);
  const leadSessionId = worker ? store.getCollaborationGoal(worker.goalId).leadSessionId : sessionId;
  const receipt = store.findSetting<TaskReceipt>("service", TASKS, leadSessionId)?.value;
  if (!receipt) return isExtensionImChannel(store, leadSessionId) || !!activeImInput(store, leadSessionId);
  if (!receipt.revoked) return true;
  const inProgress = ["running", "waiting", "retrying", "dispatch_unknown"] as const;
  if (store.countRuns({ sessionId, states: inProgress, source: "system" }) > 0) return true;
  if (worker && store.listRuns({ sessionId, states: [...inProgress, "completed", "failed", "aborted"], limit: 1 })[0]?.descriptor.source !== "user") return true;
  return store.listQueueItems({ sessionId, states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"] }).some(item => inputReceipt(store, item.runId) !== undefined);
}

/** Collaboration's ordinary worker path consumes the registered exact plan;
 * a model cannot turn plugin Auto permission into arbitrary worker routes. */
export function assertExtensionWorkerPlan(store: OperationalStore, leadSessionId: string, input: {
  readonly label: string; readonly assignment: string; readonly parentWorkerId?: string;
  readonly existingWorkerId?: string; readonly goalId?: string;
  readonly taskModelGroupId?: string;
  readonly route: { readonly targetId: string; readonly providerId?: string; readonly modelId?: string; readonly effort?: string; readonly fastMode: boolean | "ultrafast"; readonly permissionMode: string; readonly planMode: boolean };
}, models?: ExtensionTaskModels): boolean {
  if (!isExtensionTaskControlled(store, leadSessionId)) return false;
  const receipt = store.findSetting<TaskReceipt>("service", TASKS, leadSessionId)?.value;
  const config = receipt ? store.findSetting<ExtensionTaskPreferences>("service", PREFS, receipt.extensionId)?.value : undefined;
  const registered = store.findSetting<{ readonly plan: TeamPlan; readonly settledLabels?: readonly string[] }>("service", PLANS, leadSessionId)?.value, plan = registered?.plan;
  const item = plan?.items.find(value => value.label === input.label), target = store.getTarget(input.route.targetId);
  if (input.taskModelGroupId !== undefined && input.taskModelGroupId !== item?.modelBinding?.modelGroup)
    failure("PERMISSION_DENIED", "The plugin Worker requires its approved concrete model route.");
  const groupedRequest = input.taskModelGroupId !== undefined && input.route.providerId === undefined && input.route.modelId === undefined;
  const concrete = groupedRequest && item ? item.route : input.route;
  const lead = store.getSession(leadSessionId);
  const root = realpathSync(lead.descriptor.worktree?.path ?? store.getTarget(lead.descriptor.targetId).descriptor.workspaceRoot), directory = realpathSync(target.descriptor.workspaceRoot);
  const extra = config?.targetId ? store.getTarget(config.targetId) : undefined;
  const child = relative(root, directory), within = !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
  const backend = store.getBackend(target.descriptor.backendId).descriptor, model = backend.models.find(value => value.providerId === concrete.providerId && value.modelId === concrete.modelId);
  if (item?.modelBinding) {
    if (!models || hash([models.select(item.route, item.modelBinding.controllerDeviceId ?? "", true)]) !== hash([item.modelBinding]))
      return failure("PERMISSION_DENIED", "The Worker's original model authorization has changed.");
    const worker = input.existingWorkerId && store.getCollaborationWorker(input.existingWorkerId);
    if (worker && worker.sessionId) models.assertBound(worker.sessionId, item.route, item.modelBinding);
  } else if (backend.adapterKind === "hosted") {
    return failure("PERMISSION_DENIED", "A Worker on another computer requires an approved model source.");
  }
  const ceiling = allowedExtensionWorkerPermissionCeiling(lead.descriptor.permissionMode, config);
  const goal = store.findActiveCollaborationGoalByLeadSession(leadSessionId);
  const teamPermission = store.findSetting<TeamPermissionReceipt>("service", TEAM_PERMISSIONS, leadSessionId)?.value;
  const effectiveWorkerCeiling = ceiling === undefined ? undefined
    : goal && teamPermission?.version === 1 && teamPermission.goalId === goal.id
      ? (isWorkerPermissionMode(teamPermission.workerPermissionMode) && permissionAllowed(teamPermission.workerPermissionMode, ceiling) ? teamPermission.workerPermissionMode : undefined)
      : ceiling;
  const backendPermissionModes = backend.capabilities.get("permission.modes");
  const workerModeSupported = backendPermissionModes === undefined
    || (backendPermissionModes.supported && (!backendPermissionModes.options || backendPermissionModes.options.includes(input.route.permissionMode)));
  if (!receipt || receipt.revoked || !target.descriptor.trusted || target.descriptor.remoteWorkspace || !store.getTarget(lead.descriptor.targetId).descriptor.trusted
    || !within && (!extra?.descriptor.trusted || extra.descriptor.remoteWorkspace || realpathSync(extra.descriptor.workspaceRoot) !== directory)
    || !model || !modelRoutingEnabled(store, backend.id, model.providerId, model.modelId) || input.route.effort && !model.thinkingLevels.includes(input.route.effort)
    || input.route.fastMode && (input.route.fastMode === "ultrafast" ? model.supportsUltrafastMode !== true : model.supportsFastMode !== true)
    || effectiveWorkerCeiling === undefined || !isWorkerPermissionMode(input.route.permissionMode) || !permissionAllowed(input.route.permissionMode, effectiveWorkerCeiling)
    || !workerModeSupported || input.route.planMode || lead.descriptor.planMode) {
    return failure("PERMISSION_DENIED", "The worker request exceeds the plugin's directory, model or permission policy.");
  }
  if (!plan) return false;
  if (!item || registered?.settledLabels?.includes(input.label) || item.targetId !== input.route.targetId
    || target.descriptor.backendId !== item.route.backendId || concrete.providerId !== item.route.providerId || concrete.modelId !== item.route.modelId
    || input.route.effort !== item.route.effort || input.route.fastMode !== item.route.fastMode
    || !isWorkerPermissionMode(input.route.permissionMode) || !permissionAllowed(input.route.permissionMode, effectiveWorkerCeiling) || input.route.planMode
    || target.revision.toString() !== item.targetRevision
    || teamScope(lead) !== plan.scope || directoryPreference(config) !== plan.preferences || plan.directories.some(directory => {
      const approved = store.getTarget(directory.targetId);
      return !approved.descriptor.trusted || approved.descriptor.remoteWorkspace || approved.revision.toString() !== directory.revision
        || realpathSync(directory.targetId === lead.descriptor.targetId && lead.descriptor.worktree ? lead.descriptor.worktree.path : approved.descriptor.workspaceRoot) !== directory.root;
    })) failure("PERMISSION_DENIED", "The worker request does not match the plugin's registered task plan and permission policy.");
  if (goal && store.listCollaborationWorkers({ goalId: goal.id }).filter(worker => worker.id !== input.existingWorkerId && !worker.runtimeReleased && !["archived", "stopped"].includes(worker.status)).length >= plan.concurrency) failure("TASK_BUSY", "The registered plugin team concurrency is exhausted.");
  if (!goal || goal.id !== input.goalId || input.existingWorkerId !== undefined || goal.maximumWorkers !== plan.concurrency) return false;
  const creation = store.findOperation<{ readonly goalId: string }>(extensionTeamOperationId(receipt.installation, leadSessionId));
  return creation?.kind === "create_collaboration_goal" && creation.status === "completed" && creation.response?.goalId === goal.id;
}

function extensionTeamOperationId(installation: string, leadSessionId: string): string {
  return `extension-team-${hash([installation, leadSessionId])}`;
}
