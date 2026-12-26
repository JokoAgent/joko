import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { normalizeSchedulePluginSources, normalizeSchedulePullRequestRule, type SchedulePullRequestRule } from "@joko/contracts";
import { isScheduleScriptPermission, scheduleScriptPermissions } from "@joko/contracts";
import type { SchedulePluginEventQueue } from "./schedule-plugin-event-queue.js";
import { isPartnerRoutineSchedule } from "./partner-routine-schedule.js";
import { isExtensionTaskControlled } from "./extension-tasks.js";
import type { SessionHost } from "./session-host.js";
import type { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import { scheduleProjectAutomationOrigin } from "./project-automation-config.js";
import { parseScheduleCard, ScheduleCardError } from "./schedule-task-card.js";

import { redactSecrets, type PermissionMode, type PromptInput, type SessionDescriptor } from "@joko/core";
import {
  NotFoundError,
  OperationalStore,
  RevisionConflictError,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type UpsertScheduleInput
} from "@joko/store";

import type {
  BridgeToolCallContext,
  BridgeToolProvider,
  McpCallResult,
  McpToolDescriptor
} from "./mcp-router.js";
import {
  boundOneShotScheduleProvider,
  defaultScheduleExtensionSnapshot,
  defaultScheduleWorktreeConfiguration,
  scheduleExtensionSnapshot,
  scheduleNativeSubscriptionKey,
  selectSchedulePluginEvents,
  scheduleWorktreeConfiguration,
  withScheduleExtensionSnapshot,
  type ScheduleExtensionSnapshot,
  type SchedulePreRunHookConfiguration,
  type ScheduleScriptExecutionConfiguration
} from "./schedule-extensions.js";
import {
  ScheduleHookScriptInstaller,
  validateScheduleHookScriptBinding
} from "./schedule-hook-script-installer.js";
import { durableSchedulePreRunHookResult } from "./schedule-pre-run-hook.js";
import type { ScheduleRunNotificationController } from "./schedule-run-notifications.js";
import { nextOccurrence, type ScheduleTiming } from "./scheduler.js";

export const SCHEDULER_TOOL_PROVIDER_ID = "joko-scheduler";

export const SCHEDULER_TOOL_NAMES = [
  "schedule_list",
  "schedule_get",
  "schedule_list_event_sources",
  "schedule_create",
  "schedule_update",
  "schedule_delete",
  "schedule_pause",
  "schedule_resume",
  "schedule_run_now",
  "schedule_list_runs",
  "schedule_set_pre_run_hook",
  "schedule_notify_current_run",
  "schedule_silence_current_run",
  "interactive_card"
] as const;

export interface SchedulerToolCoordinator {
  readonly resultDelivery?: Pick<import("./schedule-result-delivery.js").ScheduleResultDelivery, "authorizeCreation" | "taskCard"> | undefined;
  canFollowPullRequestInTask?(sessionId: string): boolean;
  readonly retryPendingScheduleDeletion?: (operationId: string) => void;
  readonly pluginEvents?: Pick<SchedulePluginEventQueue, "listSources" | "validateSources">;
  runNowWithResult(
    scheduleId: string,
    operationId?: string
  ): Promise<{
    readonly runId: string;
    readonly sessionId?: string;
    readonly status?: "queued" | "success" | "skipped" | "failed" | "aborted";
  }>;
  abortSchedule?(
    scheduleId: string,
    linkedOccurrences?: readonly { readonly runId: string; readonly sessionId?: string }[],
    invokingRunId?: string
  ): Promise<void>;
  prepareScheduleDeletion?(input: Parameters<OperationalStore["prepareScheduleDeletionCleanup"]>[0]): void;
  beginScheduleDeletion?(scheduleId: string, operationId: string,
    linkedOccurrences: readonly { readonly runId: string; readonly sessionId?: string }[], invokingRunId?: string): Promise<readonly string[]>;
  releaseScheduleDeletion?(scheduleId: string, operationId: string): void;
}

export interface SchedulerToolProviderOptions {
  readonly store: OperationalStore;
  /** Late-bound because Pi bridge snapshots are frozen before SessionHost is constructed. */
  readonly coordinator: () => SchedulerToolCoordinator | undefined;
  readonly hookScripts: ScheduleHookScriptInstaller;
  readonly runNotifications: ScheduleRunNotificationController;
  readonly now?: () => number;
  readonly captureScheduleSubscription?: SessionHost["captureScheduleSubscription"];
  readonly dedicatedSessions?: () => { host: Pick<SessionHost, "createServiceSession">; worktrees: Pick<SessionWorktreeCoordinator, "probe">;
    groupSession(id: string): boolean } | undefined;
}

const dedicatedSessionSchema = {
  type: "object", additionalProperties: false, properties: {
    sourceSessionId: { type: "string", description: "Defaults to the calling task and must match its authenticated identity." },
    title: { type: "string", maxLength: 256 }, workingDir: { type: "string", maxLength: 4096,
      description: "The original trusted target directory or the source task's managed checkout." },
    useWorktree: { anyOf: [{ type: "boolean" }, { enum: ["auto"] }] },
    baseRef: { type: "string", maxLength: 256 }
  },
  description: "Create a separate empty task now and bind this schedule to it. Auto creates a managed worktree for a Git project."
} as const;

const ID_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$"
} as const;

const REVISION_SCHEMA = {
  anyOf: [
    { type: "string", pattern: "^[0-9]+$", maxLength: 32 },
    { type: "integer", minimum: 0 }
  ],
  description: "Optional optimistic-concurrency revision returned by schedule_get or schedule_list."
} as const;

const PRE_RUN_HOOK_SCHEMA = {
  type: "object",
  properties: {
    command: { type: "string", minLength: 1, maxLength: 32_768 },
    filePath: { type: "string", minLength: 1, maxLength: 4_096 },
    timeoutMs: { type: "integer", minimum: 1 }
  },
  required: ["command", "filePath"],
  additionalProperties: false
} as const;

const SCRIPT_CONFIG_SCHEMA = {
  type: "object",
  properties: {
    command: { type: "string", minLength: 1, maxLength: 32_768 },
    timeoutMs: { type: "integer", minimum: 1 },
    capabilities: {
      type: "array",
      items: { type: "string", enum: [...scheduleScriptPermissions] },
      uniqueItems: true,
      maxItems: scheduleScriptPermissions.length
    }
  },
  required: ["command", "capabilities"],
  additionalProperties: false
} as const;

const CREATE_PROPERTIES = {
  name: { type: "string", minLength: 1, maxLength: 256, description: "Display name." },
  prompt: { type: "string", minLength: 1, maxLength: 262_144, description: "Prompt sent for each agent run." },
  kind: { type: "string", enum: ["cron", "interval", "one_shot", "manual"], description: "Recurrence kind." },
  cronExpr: { type: "string", minLength: 1, maxLength: 256, description: "Five-field cron expression." },
  intervalMs: { type: "integer", minimum: 1_000, description: "Interval in milliseconds. An automatically triggered script waits this long after completion." },
  runAt: { type: "integer", minimum: 0, description: "One-shot Unix timestamp in milliseconds." },
  timezone: { type: "string", minLength: 1, maxLength: 128, description: "IANA timezone identifier." },
  recurring: { type: "boolean", description: "False turns the next cron occurrence into a one-shot task." },
  manual: { type: "boolean", description: "True disables automatic firing while keeping run-now available." },
  agentKind: {
    type: "string",
    minLength: 1,
    maxLength: 256,
    description: "Backend ID. When supplied, it must match the authenticated calling task."
  },
  providerId: { type: "string", minLength: 1, maxLength: 256 },
  model: { type: "string", minLength: 1, maxLength: 256 },
  modelGroup: { type: "string", minLength: 1, maxLength: 96, description: "Task model group ID resolved when creating fresh or initial persistent tasks." },
  taskModelGroupId: { type: "string", minLength: 1, maxLength: 96, description: "Alias for modelGroup." },
  effort: { type: "string", minLength: 1, maxLength: 64 },
  fastMode: { anyOf: [{ type: "boolean" }, { type: "string", enum: ["ultrafast"] }] },
  permissionMode: { type: "string", enum: ["ask", "acceptEdits", "auto", "bypassPermissions"] },
  planMode: { type: "boolean" },
  targetSessionId: { ...ID_SCHEMA, description: "Explicit existing task binding." },
  bindToCurrentSession: { type: "boolean", description: "Bind to the authenticated calling task." },
  persistentSession: { type: "boolean", description: "Reuse the first generated task on later runs." },
  enabled: { type: "boolean" },
  overlapPolicy: { type: "string", enum: ["queue", "skip"] },
  misfirePolicy: { type: "string", enum: ["run_once", "skip"] },
  silentWhenIdle: { type: "boolean", description: "Suppress successful-run attention unless the run opts back in." },
  notify: {
    type: "object",
    properties: { desktop: { type: "boolean" } },
    required: ["desktop"],
    additionalProperties: false
  },
  expireAt: { type: "integer", minimum: 0, description: "Optional Unix-millisecond expiration." },
  prTrigger: {
    description: "Follow a GitHub PR or GitLab MR in a bound task. GitLab requires a recurrence. Timers only check status except for GitHub any with a pre-run hook. Review excludes ordinary GitHub discussion comments. Pass null to remove.",
    anyOf: [{
      type: "object", additionalProperties: false, required: ["url", "change"],
      properties: {
        url: { type: "string", minLength: 1, maxLength: 2048 },
        change: { type: "string", enum: ["any", "merged", "review", "ci"] }
      }
    }, { type: "null" }]
  },
  pluginEventSources: { type: "array", maxItems: 16, items: {
    type: "object", required: ["sourceId"], additionalProperties: false, properties: {
      sourceId: { type: "string" }, events: { type: "array", maxItems: 32, items: { type: "string" } },
      filters: { type: "array", maxItems: 16, items: { type: "object", additionalProperties: false, required: ["field", "operator", "value"],
        properties: { field: { type: "string" }, operator: { type: "string", enum: ["equals", "contains", "not-equals"] }, value: { type: "string", maxLength: 500 } } } }
    }
  } },
  preRunHook: PRE_RUN_HOOK_SCHEMA,
  executionMode: { type: "string", enum: ["agent", "script"] },
  scriptConfig: SCRIPT_CONFIG_SCHEMA
} as const;

export const SCHEDULER_TOOLS: readonly McpToolDescriptor[] = [
  tool(
    "schedule_list",
    "List every schedule owned by this workspace. GUI and agent tools read the same durable records.",
    objectSchema({}),
    false
  ),
  tool(
    "schedule_get",
    "Read one schedule by ID. A missing or out-of-workspace schedule returns data:null.",
    objectSchema({ id: ID_SCHEMA }, ["id"]),
    false
  ),
  tool("schedule_list_event_sources", "List installed plugin event sources, their declared events and fields on this node.", objectSchema({}), false),
  tool(
    "schedule_create",
    "Create a durable one-shot, cron, interval, or manual schedule. Agent mode requires prompt; script mode requires scriptConfig and executes without model tokens.",
    objectSchema({ ...CREATE_PROPERTIES, dedicatedSession: dedicatedSessionSchema }, ["name"]),
    true
  ),
  tool(
    "schedule_update",
    "Patch only the supplied schedule fields. Recurrence changes recompute the next occurrence.",
    objectSchema({
      id: ID_SCHEMA,
      expectedRevision: REVISION_SCHEMA,
      ...CREATE_PROPERTIES,
      modelGroup: { anyOf: [CREATE_PROPERTIES.modelGroup, { type: "null" }] },
      taskModelGroupId: { anyOf: [CREATE_PROPERTIES.taskModelGroupId, { type: "null" }] },
      intervalMs: {
        anyOf: [CREATE_PROPERTIES.intervalMs, { type: "null" }],
        description: "Set an interval in milliseconds, or pass null with cronExpr to clear the interval. Omit to keep it."
      },
      targetSessionId: {
        anyOf: [CREATE_PROPERTIES.targetSessionId, { type: "null" }],
        description: "Set an existing task binding, or pass null to clear it. Omit to keep it."
      },
      expireAt: { anyOf: [CREATE_PROPERTIES.expireAt, { type: "null" }] },
      preRunHook: { anyOf: [PRE_RUN_HOOK_SCHEMA, { type: "null" }] },
      scriptConfig: { anyOf: [SCRIPT_CONFIG_SCHEMA, { type: "null" }] }
    }, ["id"]),
    true
  ),
  tool(
    "schedule_delete",
    "Delete one schedule owned by this workspace. The currently invoking run can finish if it belongs to this schedule.",
    objectSchema({ id: ID_SCHEMA, expectedRevision: REVISION_SCHEMA }, ["id"]),
    true
  ),
  tool(
    "schedule_pause",
    "Pause automatic firing while retaining the schedule and its recurrence. The currently invoking run can finish if it belongs to this schedule.",
    objectSchema({ id: ID_SCHEMA, expectedRevision: REVISION_SCHEMA }, ["id"]),
    true
  ),
  tool(
    "schedule_resume",
    "Resume a paused schedule and recompute its next occurrence from the durable recurrence.",
    objectSchema({ id: ID_SCHEMA, expectedRevision: REVISION_SCHEMA }, ["id"]),
    true
  ),
  tool(
    "schedule_run_now",
    "Queue a schedule immediately without changing its normal recurrence cadence.",
    objectSchema({ id: ID_SCHEMA }, ["id"]),
    true
  ),
  tool(
    "schedule_list_runs",
    "List recent durable run history for one schedule.",
    objectSchema({
      scheduleId: ID_SCHEMA,
      limit: { type: "integer", minimum: 1, maximum: 500, default: 100 }
    }, ["scheduleId"]),
    false
  ),
  tool(
    "schedule_set_pre_run_hook",
    "Install or modify a managed Node ESM pre-run gate, test it and optionally attach it. Exit 0 to run or 2 to skip. On a healthy skip print JOKO_PRECHECK_OK on its own stdout line, never during backoff. On skip, JOKO_NEXT_CHECK_AT=<unix milliseconds> requests the next check. On exit 0, if stdin.recheckPendingSupported and the next check will re-evaluate the pending work, print JOKO_RECHECK_PENDING=<stdin.runId> once on its own line within the first 8192 stdout bytes.",
    objectSchema({
      scheduleId: ID_SCHEMA,
      script: { type: "string", minLength: 1, maxLength: 262_144 },
      description: { type: "string", minLength: 1, maxLength: 16_384 },
      workingDir: { type: "string", minLength: 1, maxLength: 4_096 },
      scheduleName: { type: "string", minLength: 1, maxLength: 256 },
      timeoutMs: { type: "integer", minimum: 1 }
    }),
    true
  ),
  tool(
    "schedule_notify_current_run",
    "Opt the authenticated task's current schedule run back into successful-completion attention.",
    objectSchema({
      runId: ID_SCHEMA,
      expectedRunId: {
        ...ID_SCHEMA,
        description: "Optional strict run fence. Must match the authenticated host-owned in-flight schedule run ID with zero fallback."
      }
    }),
    true
  ),
  tool(
    "schedule_silence_current_run",
    "Silence successful-completion attention for the authenticated task's current schedule run; failures still alert.",
    objectSchema({ runId: ID_SCHEMA }),
    true
  ),
  { ...tool(
    "interactive_card",
    "Create or update Feishu or Lark cards in the current scheduled run's approved conversation. Use only for requested cards or progress. Use a distinct operationId for each change across all cards and the returned cardId with revision plus one for edits. Only the connected owner may submit a button or form to the original conversation. Reference a form by name on a button. Never request secrets. For streaming, create with streaming=true and send the full text for each stream or close. Add controls only after closing the stream. Never retry an uncertain delivery.",
    objectSchema({
      op: { type: "string", enum: ["create", "update", "stream", "close"] },
      operationId: { type: "string", minLength: 1, maxLength: 128 },
      cardId: { type: "string", pattern: "^[a-f0-9]{48}$" },
      revision: { type: "integer", minimum: 2 },
      streaming: { type: "boolean" },
      expiresAt: { type: "integer", minimum: 1, description: "Expiry as Unix milliseconds, at most fourteen days from creation." },
      card: taskCardSchema(),
      text: { type: "string", maxLength: 16_000 }
    }, ["op", "operationId"]),
    true
  ), requiresNativeRoot: true }
];

/**
 * Workspace-scoped Scheduler tools exposed directly to managed Pi runtimes.
 * Routing is derived from the authenticated bridge context; Backend, Target,
 * and caller task identity are never accepted from tool arguments.
 */
export class SchedulerToolBridgeProvider implements BridgeToolProvider {
  readonly id = SCHEDULER_TOOL_PROVIDER_ID;
  readonly generation = 1;
  readonly available = true;
  readonly tools = SCHEDULER_TOOLS;
  readonly #store: OperationalStore;
  readonly #coordinator: () => SchedulerToolCoordinator | undefined;
  readonly #hookScripts: ScheduleHookScriptInstaller;
  readonly #runNotifications: ScheduleRunNotificationController;
  readonly #deleting = new Set<string>();
  readonly #captureScheduleSubscription: SchedulerToolProviderOptions["captureScheduleSubscription"];
  readonly #dedicatedSessions: SchedulerToolProviderOptions["dedicatedSessions"];
  readonly #now: () => number;

  constructor(options: SchedulerToolProviderOptions) {
    this.#store = options.store;
    this.#coordinator = options.coordinator;
    this.#hookScripts = options.hookScripts;
    this.#runNotifications = options.runNotifications;
    this.#captureScheduleSubscription = options.captureScheduleSubscription;
    this.#dedicatedSessions = options.dedicatedSessions;
    this.#now = options.now ?? Date.now;
  }

  includeForTarget(targetId: string): boolean {
    try {
      return this.#store.getTarget(targetId).descriptor.trusted;
    } catch {
      return false;
    }
  }

  toolsForSession(sessionId: string): readonly McpToolDescriptor[] {
    const conversation = this.#store.listMessagingConversations({ sessionId, statuses: ["active"] }).some(row => {
      const channel = this.#store.findMessagingConnection(row.connectionId)?.channel;
      return !row.partnerId && (channel === "feishu" || channel === "lark");
    });
    if (!conversation && !this.#dedicatedSessions?.()?.groupSession(sessionId)) return this.tools;
    return this.tools.map(tool => tool.name === "schedule_create" ? {
      ...tool, requiresNativeRoot: true as const,
      description: tool.description + " An authenticated owner turn can deliver successful agent results back to this conversation. Check the resultDelivery receipt."
    } : tool);
  }

  async callTool(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: BridgeToolCallContext
  ): Promise<McpCallResult> {
    signal?.throwIfAborted();
    if (!SCHEDULER_TOOL_NAMES.some((candidate) => candidate === name)) {
      throw new Error("Scheduler tool is not part of this runtime snapshot.");
    }
    try {
      const caller = this.#requireCaller(context);
      switch (name) {
        case "schedule_list": {
          assertKeys(arguments_, []);
          return toolResult(this.#store.listSchedules({ targetId: context.targetId }).filter(schedule => !isPartnerRoutineSchedule(schedule)).map(publicSchedule));
        }
        case "schedule_list_event_sources": {
          assertKeys(arguments_, []);
          if (this.#store.getTarget(caller.targetId).descriptor.remoteWorkspace) throw new SchedulerToolError("PATH_NOT_ALLOWED", "Select a project on this node.");
          return toolResult(this.#coordinator()?.pluginEvents?.listSources() ?? []);
        }
        case "schedule_get": {
          assertKeys(arguments_, ["id"]);
          const schedule = this.#findOwnedSchedule(requiredId(arguments_, "id"), context.targetId);
          return toolResult(schedule === undefined ? null : publicSchedule(schedule));
        }
        case "schedule_create":
          return toolResult(await this.#create(arguments_, caller, context, signal));
        case "schedule_update": {
          const updated = await this.#update(arguments_, caller, context, signal);
          return toolResult(this.#savedSchedule(updated));
        }
        case "schedule_delete": {
          assertKeys(arguments_, ["id", "expectedRevision"]);
          const schedule = this.#requireOwnedSchedule(requiredId(arguments_, "id"), context.targetId);
          const expectedRevision = optionalRevision(arguments_["expectedRevision"]) ?? schedule.revision;
          const invokingRunId = this.#invokingScheduleRun(schedule.id, caller, context.inputQueueItem);
          await this.#delete(schedule, expectedRevision, invokingRunId);
          return toolResult({ id: schedule.id, deleted: true });
        }
        case "schedule_pause": {
          assertKeys(arguments_, ["id", "expectedRevision"]);
          const schedule = this.#requireOwnedSchedule(requiredId(arguments_, "id"), context.targetId);
          const expectedRevision = optionalRevision(arguments_["expectedRevision"]) ?? schedule.revision;
          if (!schedule.enabled) return toolResult(publicSchedule(schedule));
          const invokingRunId = this.#invokingScheduleRun(schedule.id, caller, context.inputQueueItem);
          const paused = this.#store.upsertSchedule(copySchedule(schedule, {
            enabled: false,
            nextRunAt: schedule.nextRunAt,
            expectedRevision,
            now: this.#now()
          }));
          await this.#coordinator()?.abortSchedule?.(schedule.id, undefined, invokingRunId);
          return toolResult(publicSchedule(paused));
        }
        case "schedule_resume": {
          assertKeys(arguments_, ["id", "expectedRevision"]);
          const schedule = this.#requireOwnedSchedule(requiredId(arguments_, "id"), context.targetId);
          const expectedRevision = optionalRevision(arguments_["expectedRevision"]) ?? schedule.revision;
          if (schedule.enabled) return toolResult(publicSchedule(schedule));
          const now = this.#now();
          const nextRunAt = resumedOccurrence(schedule, now);
          if (schedule.kind !== "manual" && nextRunAt === undefined) {
            throw new SchedulerToolError("INVALID_STATE", "This one-shot schedule has expired and cannot be resumed.");
          }
          this.#assertScriptWorkspace(safeScheduleExtensions(schedule.executionSnapshot), schedule.targetId);
          const resumed = this.#store.upsertSchedule(copySchedule(schedule, {
            enabled: true,
            nextRunAt,
            expectedRevision,
            now
          }));
          return toolResult(publicSchedule(resumed));
        }
        case "schedule_run_now": {
          assertKeys(arguments_, ["id"]);
          const schedule = this.#requireOwnedSchedule(requiredId(arguments_, "id"), context.targetId);
          const coordinator = this.#coordinator();
          if (coordinator === undefined) {
            throw new SchedulerToolError("UNAVAILABLE", "Scheduler runtime is not ready.");
          }
          const dispatched = await coordinator.runNowWithResult(schedule.id, randomUUID());
          signal?.throwIfAborted();
          return toolResult({
            scheduleId: schedule.id,
            runId: dispatched.runId,
            ...(dispatched.sessionId === undefined ? {} : { sessionId: dispatched.sessionId }),
            ...(dispatched.status === undefined ? {} : { status: dispatched.status }),
            nextFireAt: schedule.nextRunAt
          });
        }
        case "schedule_list_runs": {
          assertKeys(arguments_, ["scheduleId", "limit"]);
          const scheduleId = requiredId(arguments_, "scheduleId");
          this.#requireOwnedSchedule(scheduleId, context.targetId);
          const limit = optionalInteger(arguments_["limit"], "limit", 1, 500) ?? 100;
          return toolResult(this.#store.listScheduleRuns(scheduleId, limit).map(publicScheduleRun));
        }
        case "interactive_card": {
          const input = context.inputQueueItem, delivery = this.#coordinator()?.resultDelivery;
          if (!delivery || !input || !context.assertCurrent || !context.assertNativeRoot ||
            context.nativeRootQueueInput && context.nativeRootQueueInput.queueItemId !== input.id) {
            throw new ScheduleCardError("CARD_SCOPE_UNAVAILABLE", "Only the original scheduled task can post a card.");
          }
          const history = this.#store.findScheduleRunByRunId(input.runId);
          const current = () => {
            signal?.throwIfAborted();
            context.assertCurrent!();
            context.assertNativeRoot!();
            context.nativeRootQueueInput?.assertCurrent();
            if (!history || history.sessionId !== caller.id || this.#invokingScheduleRun(history.scheduleId, this.#requireCaller(context), input) !== input.runId) {
              throw new ScheduleCardError("CARD_SCOPE_UNAVAILABLE", "This scheduled turn is no longer active.");
            }
          };
          current();
          return toolResult(await delivery.taskCard(caller.id, input.runId, parseScheduleCard(arguments_),
            signal ?? new AbortController().signal, current));
        }
        case "schedule_set_pre_run_hook":
          return toolResult(await this.#setPreRunHook(arguments_, caller, context, signal));
        case "schedule_notify_current_run": {
          assertKeys(arguments_, ["runId", "expectedRunId"]);
          const expectedRunId = arguments_["expectedRunId"] === undefined
            ? undefined
            : requiredId({ expectedRunId: arguments_["expectedRunId"] }, "expectedRunId");
          if (expectedRunId !== undefined && arguments_["runId"] !== undefined) {
            const explicitRunId = requiredId({ runId: arguments_["runId"] }, "runId");
            if (explicitRunId !== expectedRunId) {
              throw new SchedulerToolError("INVALID_PARAMS", "expectedRunId must match runId when both are supplied.");
            }
          }
          if (expectedRunId !== undefined && context.inputQueueItem?.runId !== expectedRunId) {
            throw new SchedulerToolError("NOT_FOUND", "An in-flight schedule run matching expectedRunId was not found for the authenticated task.");
          }
          const runId = this.#setRunNotification("notify", context, expectedRunId ?? arguments_["runId"]);
          return toolResult({ notified: true, runId });
        }
        case "schedule_silence_current_run": {
          assertKeys(arguments_, ["runId"]);
          const runId = this.#setRunNotification("silent", context, arguments_["runId"]);
          return toolResult({ silenced: true, runId });
        }
      }
      throw new Error("Scheduler tool is not part of this runtime snapshot.");
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw error;
      return toolFailure(error);
    }
  }

  #requireCaller(context: BridgeToolCallContext): SessionDescriptor {
    const session = this.#store.getSession(context.sessionId).descriptor;
    const target = this.#store.getTarget(context.targetId).descriptor;
    if (!target.trusted) throw new SchedulerToolError("UNTRUSTED_TARGET", "Scheduler tools require a trusted workspace.");
    if (
      session.targetId !== context.targetId ||
      session.backendId !== target.backendId ||
      session.binding.generation !== context.generation ||
      session.deletedAt !== undefined ||
      session.archived
    ) {
      throw new SchedulerToolError("STALE_SCOPE", "Scheduler tool scope is stale or unavailable.");
    }
    return session;
  }

  #findOwnedSchedule(id: string, targetId: string): ScheduleRecord | undefined {
    const schedule = this.#store.findSchedule(id);
    return schedule?.targetId === targetId && !isPartnerRoutineSchedule(schedule) ? schedule : undefined;
  }

  async #delete(schedule: ScheduleRecord, expectedRevision: bigint, invokingRunId?: string): Promise<void> {
    const store = this.#store, coordinator = this.#coordinator();
    if (schedule.revision !== expectedRevision) throw new RevisionConflictError("Schedule", schedule.id, expectedRevision, schedule.revision);
    if (scheduleProjectAutomationOrigin(schedule.executionSnapshot)) {
      throw new SchedulerToolError("INVALID_PARAMS", "Remove this Schedule in the project automation configuration.");
    }
    if (this.#deleting.has(schedule.id)) throw new SchedulerToolError("STALE_SCOPE", "This Schedule deletion is already in progress.");
    const pending = store.findPendingScheduleDeletionCleanupForSchedule(schedule.id);
    const operationId = pending?.operationId ?? `scheduler-tool-delete:${randomUUID()}`;
    const existing = pending && store.findOperation(operationId);
    if (pending && (existing?.kind !== "schedulerToolDelete" || existing.connectionId !== undefined)) {
      throw new SchedulerToolError("STALE_SCOPE", "Another Schedule deletion is already in progress.");
    }
    this.#deleting.add(schedule.id);
    try {
      if (!pending) store.transaction(() => {
        store.claimDeferredEffectOperation({ id: operationId, kind: "schedulerToolDelete",
          body: { scheduleId: schedule.id, expectedRevision, ...(invokingRunId === undefined ? {} : { invokingRunId }) }, createdAt: this.#now() });
        const input = { operationId, scheduleId: schedule.id, disposition: "keep" as const, at: this.#now() };
        if (coordinator?.prepareScheduleDeletion) coordinator.prepareScheduleDeletion(input);
        else store.prepareScheduleDeletionCleanup(input);
      });
      const linkedOccurrences = listAllScheduleRuns(store, schedule.id);
      const originalRun = isRecord(existing?.body) ? optionalRecordText(existing.body, "invokingRunId") : invokingRunId;
      let occurrenceRunIds: readonly string[] | undefined;
      if (coordinator?.beginScheduleDeletion) {
        occurrenceRunIds = await coordinator.beginScheduleDeletion(schedule.id, operationId, linkedOccurrences, originalRun);
      } else await coordinator?.abortSchedule?.(schedule.id, linkedOccurrences, originalRun);
      if (store.findScheduleDeletionCleanup(operationId)?.state === "completed") return;
      store.refreshScheduleDeletionCleanup({ operationId, ...(occurrenceRunIds ? { occurrenceRunIds } : {}), at: this.#now() });
      store.finalizeScheduleDeletionCleanup({ operationId, completedSessionIds: [], failures: [],
        recoveredOperationResponse: { id: schedule.id, deleted: true }, at: this.#now() });
      coordinator?.releaseScheduleDeletion?.(schedule.id, operationId);
    } catch (error) {
      if (store.findScheduleDeletionCleanup(operationId)?.state === "pending") coordinator?.retryPendingScheduleDeletion?.(operationId);
      else coordinator?.releaseScheduleDeletion?.(schedule.id, operationId);
      throw error;
    } finally {
      this.#deleting.delete(schedule.id);
    }
  }

  #invokingScheduleRun(scheduleId: string, caller: SessionDescriptor, input: BridgeToolCallContext["inputQueueItem"]): string | undefined {
    if (input === undefined) return undefined;
    const queue = this.#store.findQueueItemByRunId(caller.id, input.runId);
    const run = this.#store.findRun(input.runId)?.descriptor;
    if (queue?.id !== input.id || queue.attemptId !== input.attemptId
      || !["dispatching", "backend_accepted"].includes(queue.state)
      || run?.source !== "schedule" || run.sessionId !== caller.id || run.activeAttemptId !== input.attemptId
      || run.endedAt !== undefined || ["completed", "failed", "aborted"].includes(run.state)) return undefined;
    const attempt = this.#store.getAttempt(input.attemptId).descriptor;
    if (attempt.runId !== input.runId || attempt.generation !== caller.binding.generation || attempt.endedAt !== undefined
      || attempt.backendInstanceGeneration !== this.#store.getBackend(caller.backendId).descriptor.instanceGeneration) return undefined;
    const history = this.#store.findScheduleRunByRunId(input.runId);
    return history?.scheduleId === scheduleId && history.sessionId === caller.id ? input.runId : undefined;
  }

  #requireOwnedSchedule(id: string, targetId: string): ScheduleRecord {
    const schedule = this.#findOwnedSchedule(id, targetId);
    if (schedule === undefined) throw new SchedulerToolError("NOT_FOUND", "Schedule does not exist.");
    return schedule;
  }

  #validatePullRequest(draft: UpsertScheduleInput, extension: ScheduleExtensionSnapshot): void {
    if (!extension.followPullRequest) return;
    if (draft.sessionMode !== "bound" || draft.sessionId === undefined || draft.kind === "one_shot" || extension.executionMode !== "agent") {
      throw new SchedulerToolError("INVALID_ARGS", "Choose a bound agent task and a recurring or manual schedule to follow a pull request.");
    }
    if (draft.kind === "manual" && extension.followPullRequest.url.includes("/-/merge_requests/")) {
      throw new SchedulerToolError("INVALID_ARGS", "Choose a recurring schedule to check a GitLab merge request.");
    }
    if (!this.#coordinator()?.canFollowPullRequestInTask?.(draft.sessionId)) {
      throw new SchedulerToolError("UNAVAILABLE", "Pull request following requires an ordinary task or active local worker on a node with a code host provider.");
    }
  }

  #savedSchedule(schedule: ScheduleRecord): Readonly<Record<string, unknown>> {
    const result = { ...publicSchedule(schedule), ...pullRequestHookAdvisory(schedule) };
    const { followPullRequest, expireAt } = safeScheduleExtensions(schedule.executionSnapshot);
    if (!schedule.enabled || !schedule.sessionId || !followPullRequest || (expireAt !== undefined && expireAt <= this.#now())) return result;
    const siblings = this.#store.listSchedules({ sessionId: schedule.sessionId, targetId: schedule.targetId, enabledOnly: true })
      .flatMap(other => {
        if (other.id === schedule.id || isPartnerRoutineSchedule(other)) return [];
        // A broken sibling must not turn a successfully saved schedule into a tool failure.
        let extension: ScheduleExtensionSnapshot;
        try { extension = scheduleExtensionSnapshot(other.executionSnapshot); } catch { return []; }
        const url = extension.followPullRequest?.url;
        if (!url || url.toLowerCase() === followPullRequest.url.toLowerCase()
          || (extension.expireAt !== undefined && extension.expireAt <= this.#now())) return [];
        return [{ id: other.id, name: other.name, prUrls: [url] }];
      });
    return siblings.length === 0 ? result : { ...result, multiPrSessionWarning: {
      targetSessionId: schedule.sessionId, siblingSchedules: siblings,
      message: "Other pull requests share this task. Their runs are serialized. Use separate tasks for independent reviews."
    } };
  }

  #validateEventSelection(extension: ScheduleExtensionSnapshot, kind: ScheduleRecord["kind"], targetId: string, previous?: ScheduleExtensionSnapshot): void {
    if (!extension.pluginEvents) return;
    if (kind === "one_shot" || extension.followPullRequest || this.#store.getTarget(targetId).descriptor.remoteWorkspace) {
      throw new SchedulerToolError("INVALID_ARGS", "Choose a local Schedule without a one-shot or pull request trigger.");
    }
    const queue = this.#coordinator()?.pluginEvents;
    if (!queue) throw new SchedulerToolError("UNAVAILABLE", "The event catalog is unavailable.");
    queue.validateSources(extension.pluginEvents.sources, previous?.pluginEvents?.sources);
  }

  #assertScriptWorkspace(extension: ScheduleExtensionSnapshot, targetId: string): void {
    if ((extension.executionMode === "script" || extension.preRunHook) && this.#store.getTarget(targetId).descriptor.remoteWorkspace !== undefined) {
      const owner = extension.executionMode === "script" ? "Script schedules" : "Pre-run hooks";
      throw new SchedulerToolError("INVALID_PARAMS", `${owner} require a project on this node.`);
    }
  }

  async #create(input: Readonly<Record<string, unknown>>, caller: SessionDescriptor, context: BridgeToolCallContext, signal?: AbortSignal): Promise<Readonly<Record<string, unknown>>> {
    assertKeys(input, [...Object.keys(CREATE_PROPERTIES), "dedicatedSession"]);
    validateAgentKind(input["agentKind"], caller.backendId);
    const dedicated = input["dedicatedSession"];
    const requestId = context.requestIdentity;
    const hash = context.requestBodyHash;
    const receipt = () => this.#store.findSetting<{ hash: string; result: Readonly<Record<string, unknown>> }>("session", caller.id, "dedicated-schedule:" + requestId)?.value;
    if (dedicated !== undefined) {
      if (!requestId || !hash || !/^[a-f0-9]{64}$/u.test(requestId) || !/^sha256:[a-f0-9]{64}$/u.test(hash)) {
        throw new SchedulerToolError("STALE_SCOPE", "A dedicated task requires its original native tool call.");
      }
      context.assertCurrent?.();
      const saved = receipt();
      if (saved) {
        if (saved.hash !== hash) throw new SchedulerToolError("INVALID_ARGS", "The original dedicated Schedule request changed.");
        return saved.result;
      }
    }
    const now = this.#now();
    const timing = createTiming(input, now);
    const enabled = optionalBoolean(input["enabled"], "enabled") ?? true;
    if (enabled && timing.kind !== "manual" && timing.nextRunAt === undefined) {
      throw new SchedulerToolError("INVALID_PARAMS", "Enabled schedule recurrence has no future occurrence.");
    }
    const binding = sessionBinding(input, caller, this.#store);
    const executionSnapshot = await scheduleExecutionInput(input, caller, this.#store);
    const extension = safeScheduleExtensions(executionSnapshot);
    this.#validateEventSelection(extension, timing.kind, caller.targetId);
    const prompt = promptInput(input["prompt"] === undefined
      ? ""
      : requiredText(input, "prompt", 262_144));
    assertExecutionCompatibility(extension, scheduleWorktreeConfiguration(executionSnapshot), binding, prompt);
    this.#assertScriptWorkspace(extension, caller.targetId);
    const draft: UpsertScheduleInput = {
      id: dedicated === undefined ? randomUUID() : "schedule-" + requestId,
      backendId: caller.backendId,
      targetId: caller.targetId,
      sessionMode: binding.mode,
      ...(binding.sessionId === undefined ? {} : { sessionId: binding.sessionId }),
      name: requiredText(input, "name", 256),
      kind: timing.kind,
      ...(timing.expression === undefined ? {} : { expression: timing.expression }),
      ...(timing.anchorAt === undefined ? {} : { anchorAt: timing.anchorAt }),
      timezone: timing.timezone,
      enabled,
      prompt,
      executionSnapshot,
      overlapPolicy: overlapPolicy(input["overlapPolicy"]),
      misfirePolicy: misfirePolicy(input["misfirePolicy"]),
      ...(timing.nextRunAt === undefined ? {} : { nextRunAt: timing.nextRunAt }),
      expectedRevision: 0n,
      now
    };
    if (dedicated === undefined) {
      const account = boundOneShotScheduleProvider(draft) === undefined ? undefined : await this.#captureScheduleSubscription?.(draft, signal);
      signal?.throwIfAborted(); context.assertCurrent?.(); this.#requireCaller(context); account?.assertCurrent();
      this.#validatePullRequest(draft, extension);
      return this.#store.transaction(store => {
        const saved = store.upsertSchedule(account === undefined ? draft : {
          ...draft, executionSnapshot: { ...executionSnapshot, nativeSubscriptionAccountKey: account.accountKey }
        });
        const resultDelivery = this.#coordinator()?.resultDelivery?.authorizeCreation(saved, context);
        return { ...this.#savedSchedule(saved), ...(resultDelivery ? { resultDelivery } : {}) };
      });
    }
    if (extension.followPullRequest) {
      throw new SchedulerToolError("INVALID_ARGS", "Bind an ordinary task to follow a pull request.");
    }
    if (!isRecord(dedicated) || binding.mode !== "fresh" || extension.executionMode !== "agent") {
      throw new SchedulerToolError("INVALID_ARGS", "A dedicated agent task cannot be combined with a bound, persistent or script schedule.");
    }
    if (scheduleWorktreeConfiguration(executionSnapshot).useWorktree) {
      throw new SchedulerToolError("INVALID_ARGS", "Choose the dedicated task's worktree inside dedicatedSession.");
    }
    const permissions: readonly PermissionMode[] = ["ask", "acceptEdits", "auto", "bypassPermissions"];
    if (permissions.indexOf(permissionModeValue(executionSnapshot.permissionMode)) > permissions.indexOf(caller.permissionMode)) {
      throw new SchedulerToolError("INVALID_ARGS", "A dedicated schedule inherits the source task's permission limit.");
    }
    if (caller.planMode && executionSnapshot.planMode !== true) {
      throw new SchedulerToolError("INVALID_ARGS", "A dedicated schedule from a task in Plan mode must keep Plan mode enabled.");
    }
    assertKeys(dedicated, Object.keys(dedicatedSessionSchema.properties));
    if (dedicated.sourceSessionId !== undefined && dedicated.sourceSessionId !== caller.id) throw new SchedulerToolError("STALE_SCOPE", "The source must be the calling task.");
    const title = optionalText(dedicated.title, "title", 256) ?? draft.name;
    const useWorktree = dedicated.useWorktree ?? "auto";
    if (typeof useWorktree !== "boolean" && useWorktree !== "auto") throw new SchedulerToolError("INVALID_ARGS", "Choose true, false or auto for useWorktree.");
    const ref = optionalText(dedicated.baseRef, "baseRef", 256);
    if (ref && (!useWorktree || ref.startsWith("-") || /[\p{Cc}]/u.test(ref))) throw new SchedulerToolError("INVALID_ARGS", "Choose a valid base ref for a managed worktree.");
    const port = this.#dedicatedSessions?.();
    if (!port) throw new SchedulerToolError("UNAVAILABLE", "The dedicated task host is unavailable.");
    const originalTarget = this.#store.getTarget(caller.targetId);
    const source = (value: SessionDescriptor) => JSON.stringify([value.binding, value.projectId, value.worktree, value.permissionMode,
      value.planMode, value.providerId, value.modelId, value.effort, value.fastMode]);
    const originalSource = source(caller);
    const assertCurrent = () => {
      signal?.throwIfAborted(); context.assertCurrent?.();
      const live = this.#requireCaller(context);
      if (live.hidden || live.remoteWorkspace || originalTarget.descriptor.remoteWorkspace || source(live) !== originalSource
        || this.#store.getTarget(caller.targetId).revision !== originalTarget.revision || this.#store.findSessionRuntimePolicy(caller.id)
        || isExtensionTaskControlled(this.#store, caller.id) || port.groupSession(caller.id)) {
        throw new SchedulerToolError("STALE_SCOPE", "Select an active local task in its original trusted workspace.");
      }
    };
    assertCurrent();
    const directory = optionalText(dedicated.workingDir, "workingDir", 4096);
    let sourceRef = ref ?? caller.worktree?.branch;
    if (directory) {
      if (!isAbsolute(directory)) throw new SchedulerToolError("PATH_NOT_ALLOWED", "Choose an absolute registered workspace.");
      const path = resolveComparablePath(directory);
      if (path === resolveComparablePath(originalTarget.descriptor.workspaceRoot)) sourceRef = ref;
      else if (!caller.worktree || path !== resolveComparablePath(caller.worktree.path) || useWorktree === false) {
        throw new SchedulerToolError("PATH_NOT_ALLOWED", "Choose the registered workspace or create an independent worktree from the calling task.");
      }
    }
    let worktree: { sourceRef?: string; refreshRemote: false } | undefined;
    if (!caller.projectId && !directory && (useWorktree === true || ref)) throw new SchedulerToolError("INVALID_ARGS", "Choose a project or its working directory for a worktree.");
    if (useWorktree !== false && (caller.projectId || directory)) {
      const probe = await port.worktrees.probe(originalTarget.descriptor); assertCurrent();
      if (probe.eligibility === "eligible") worktree = { sourceRef, refreshRemote: false };
      else if (useWorktree === true || ref || probe.eligibility !== "not_git_repository") {
        throw new SchedulerToolError("WORKTREE_UNAVAILABLE", "The original repository cannot provide this managed worktree: " + probe.eligibility);
      }
    }
    const boundDraft = { ...draft, sessionMode: "bound" as const, sessionId: caller.id };
    const account = boundOneShotScheduleProvider(boundDraft) === undefined ? undefined : await this.#captureScheduleSubscription?.(boundDraft, signal);
    assertCurrent(); account?.assertCurrent();
    await port.host.createServiceSession({
      serviceKind: "dedicated_schedule", operationId: "schedule-task-" + requestId,
      assertServiceScope: () => { assertCurrent(); account?.assertCurrent(); },
      originSessionId: caller.id, originSessionGeneration: caller.binding.generation, targetId: caller.targetId, title,
      ...(typeof executionSnapshot["taskModelGroupId"] === "string" ? { savedModelGroupId: executionSnapshot["taskModelGroupId"] } : {}),
      providerId: optionalRecordText(executionSnapshot, "providerId"), modelId: optionalRecordText(executionSnapshot, "modelId"),
      effort: optionalRecordText(executionSnapshot, "effort"), fastMode: executionSnapshot.fastMode === "ultrafast" ? "ultrafast" : executionSnapshot.fastMode === true,
      permissionMode: permissionModeValue(executionSnapshot.permissionMode), planMode: executionSnapshot.planMode === true, worktree,
      dedicatedSchedule: { requestHash: hash!, adopt: (store, created) => {
        assertCurrent(); account?.assertCurrent();
        if (created.descriptor.projectId !== caller.projectId) store.moveSessionProject({
          sessionId: created.descriptor.id, expectedRevision: created.revision, projectId: caller.projectId, movedAt: this.#now() });
        const row = store.upsertSchedule({ ...boundDraft, sessionId: created.descriptor.id,
          ...(account === undefined ? {} : { executionSnapshot: { ...executionSnapshot, nativeSubscriptionAccountKey: account.accountKey } }) });
        const checkout = created.descriptor.worktree;
        const result = { ...publicSchedule(row), dedicatedSession: { sessionId: created.descriptor.id, title: created.descriptor.title,
          ...(checkout ? { worktreeStatus: "ready", worktreePath: checkout.path } : useWorktree === "auto" ? { worktreeStatus: "skipped-non-git" } : {}) } };
        store.setSetting("session", caller.id, "dedicated-schedule:" + requestId, { hash, result });
      } }
    });
    assertCurrent();
    const saved = receipt();
    if (!saved || saved.hash !== hash) throw new SchedulerToolError("UNAVAILABLE", "The dedicated Schedule receipt is unavailable.");
    return saved.result;
  }

  async #update(input: Readonly<Record<string, unknown>>, caller: SessionDescriptor, context: BridgeToolCallContext, signal?: AbortSignal): Promise<ScheduleRecord> {
    assertKeys(input, ["id", "expectedRevision", ...Object.keys(CREATE_PROPERTIES)]);
    validateAgentKind(input["agentKind"], caller.backendId);
    const id = requiredId(input, "id");
    const current = this.#requireOwnedSchedule(id, caller.targetId);
    if (scheduleProjectAutomationOrigin(current.executionSnapshot)) {
      throw new SchedulerToolError("INVALID_PARAMS", "Edit this Schedule in the project automation configuration.");
    }
    const expectedRevision = optionalRevision(input["expectedRevision"]) ?? current.revision;
    const now = this.#now();
    const timing = updateTiming(input, current, now);
    const enabled = optionalBoolean(input["enabled"], "enabled") ?? current.enabled;
    if (enabled && timing.kind !== "manual" && timing.nextRunAt === undefined) {
      throw new SchedulerToolError("INVALID_PARAMS", "Enabled schedule recurrence has no future occurrence.");
    }
    const binding = hasOwn(input, "targetSessionId") || input["bindToCurrentSession"] === true || hasOwn(input, "persistentSession")
      ? sessionBinding(input, caller, this.#store, current)
      : { mode: current.sessionMode, sessionId: current.sessionId } as const;
    const executionSnapshot = hasAny(input, [
      "providerId", "model", "modelGroup", "taskModelGroupId", "effort", "fastMode", "permissionMode", "planMode",
      "silentWhenIdle", "notify", "expireAt", "preRunHook", "executionMode", "scriptConfig", "pluginEventSources", "prTrigger"
    ])
      ? await scheduleExecutionInput(input, caller, this.#store, current.executionSnapshot)
      : current.executionSnapshot;
    const name = hasOwn(input, "name") ? requiredText(input, "name", 256) : current.name;
    const prompt = hasOwn(input, "prompt")
      ? promptInput(requiredText(input, "prompt", 262_144))
      : current.prompt;
    const extension = safeScheduleExtensions(executionSnapshot);
    if (extension.followPullRequest && !hasOwn(input, "prTrigger") && binding.sessionId !== current.sessionId) {
      throw new SchedulerToolError("INVALID_ARGS", "Review the pull request trigger before changing its task binding or execution mode.");
    }
    if (extension.pluginEvents && !hasOwn(input, "pluginEventSources") && (binding.mode !== current.sessionMode
      || binding.mode === "bound" && binding.sessionId !== current.sessionId)) {
      throw new SchedulerToolError("INVALID_ARGS", "Review the plugin event sources before changing their task binding.");
    }
    this.#validateEventSelection(extension, timing.kind, caller.targetId, safeScheduleExtensions(current.executionSnapshot));
    assertExecutionCompatibility(
      extension,
      scheduleWorktreeConfiguration(executionSnapshot),
      binding,
      prompt
    );
    this.#assertScriptWorkspace(extension, current.targetId);
    const draft: UpsertScheduleInput = {
      id: current.id,
      backendId: current.sessionMode === "bound" && binding.mode !== "bound" && input["agentKind"] === undefined
        ? this.#store.getTarget(current.targetId).descriptor.backendId
        : current.backendId,
      targetId: current.targetId,
      sessionMode: binding.mode,
      ...(binding.sessionId === undefined ? {} : { sessionId: binding.sessionId }),
      name,
      kind: timing.kind,
      ...(timing.expression === undefined ? {} : { expression: timing.expression }),
      ...(timing.anchorAt === undefined ? {} : { anchorAt: timing.anchorAt }),
      timezone: timing.timezone,
      enabled,
      prompt,
      executionSnapshot,
      overlapPolicy: hasOwn(input, "overlapPolicy") ? overlapPolicy(input["overlapPolicy"]) : current.overlapPolicy,
      misfirePolicy: hasOwn(input, "misfirePolicy") ? misfirePolicy(input["misfirePolicy"]) : current.misfirePolicy,
      ...(timing.nextRunAt === undefined ? {} : { nextRunAt: timing.nextRunAt }),
      ...(current.lastRunAt === undefined ? {} : { lastRunAt: current.lastRunAt }),
      expectedRevision,
      now
    };
    const account = boundOneShotScheduleProvider(draft) === undefined
      || scheduleNativeSubscriptionKey(executionSnapshot) !== undefined && !hasAny(input, ["providerId", "model"])
      ? undefined : await this.#captureScheduleSubscription?.(draft, signal);
    signal?.throwIfAborted(); context.assertCurrent?.(); this.#requireCaller(context); account?.assertCurrent();
    this.#validatePullRequest(draft, extension);
    return this.#store.upsertSchedule(account === undefined ? draft : {
      ...draft, executionSnapshot: { ...(isRecord(executionSnapshot) ? executionSnapshot : {}), nativeSubscriptionAccountKey: account.accountKey }
    });
  }

  async #setPreRunHook(
    input: Readonly<Record<string, unknown>>,
    caller: SessionDescriptor,
    context: BridgeToolCallContext,
    signal: AbortSignal | undefined
  ): Promise<Readonly<Record<string, unknown>>> {
    assertKeys(input, ["scheduleId", "script", "description", "workingDir", "scheduleName", "timeoutMs"]);
    const schedule = input["scheduleId"] === undefined
      ? undefined
      : this.#requireOwnedSchedule(requiredId(input, "scheduleId"), caller.targetId);
    const owner = this.#store.getTarget(caller.targetId), target = owner.descriptor;
    if (target.remoteWorkspace || caller.remoteWorkspace) throw new SchedulerToolError("INVALID_PARAMS", "Pre-run hooks require a project on this node.");
    if (schedule && scheduleProjectAutomationOrigin(schedule.executionSnapshot)) {
      throw new SchedulerToolError("INVALID_PARAMS", "Edit this Schedule in the project automation configuration.");
    }
    const assertCurrent = () => {
      signal?.throwIfAborted(); context.assertCurrent?.(); this.#requireCaller(context);
      if (this.#store.getTarget(target.id).revision !== owner.revision
        || schedule && this.#store.findSchedule(schedule.id)?.revision !== schedule.revision) {
        throw new SchedulerToolError("STALE_SCOPE", "The hook's Schedule or workspace changed.");
      }
    };
    assertCurrent();
    if (input["workingDir"] !== undefined) {
      const requested = requiredText(input, "workingDir", 4_096);
      if (resolveComparablePath(requested) !== resolveComparablePath(target.workspaceRoot)) {
        throw new SchedulerToolError("PATH_NOT_ALLOWED", "workingDir must be the authenticated workspace root.");
      }
    }
    const extension = schedule === undefined
      ? undefined
      : safeScheduleExtensions(schedule.executionSnapshot);
    const execution = schedule === undefined || !isRecord(schedule.executionSnapshot)
      ? {}
      : schedule.executionSnapshot;
    const timeoutMs = input["timeoutMs"] === undefined
      ? extension?.preRunHook?.timeoutMs
      : requiredInteger(input["timeoutMs"], "timeoutMs", 1, Number.MAX_SAFE_INTEGER);
    const installed = await this.#hookScripts.install({
      backendId: caller.backendId,
      workspaceRoot: target.workspaceRoot,
      draft: true,
      assertCurrent,
      ...(schedule === undefined ? {} : { scheduleId: schedule.id }),
      scheduleName: schedule?.name ?? optionalText(input["scheduleName"], "scheduleName", 256),
      ...(input["script"] === undefined ? {} : { script: requiredText(input, "script", 262_144) }),
      ...(input["description"] === undefined ? {} : { description: requiredText(input, "description", 16_384) }),
      ...(extension?.preRunHook?.filePath ? { currentFilePath: extension.preRunHook.filePath } : {}),
      ...(typeof execution["providerId"] !== "string" ? {} : { providerId: execution["providerId"] }),
      ...(typeof execution["modelId"] !== "string" ? {} : { modelId: execution["modelId"] }),
      ...(signal === undefined ? {} : { signal })
    });
    let attachedSchedule: ScheduleRecord | undefined;
    try {
      assertCurrent();
      if (schedule !== undefined && extension !== undefined) {
        const nextExtension: ScheduleExtensionSnapshot = {
          ...extension,
          preRunHook: {
            command: installed.command,
            filePath: installed.filePath,
            ...(timeoutMs === undefined ? {} : { timeoutMs })
          }
        };
        attachedSchedule = this.#store.upsertSchedule(copyScheduleExecution(
          schedule,
          withScheduleExtensionSnapshot(schedule.executionSnapshot, nextExtension),
          schedule.revision,
          this.#now()
        ));
      }
    } catch (error) {
      await installed.discardDraft?.();
      throw error;
    }
    return {
      command: installed.command,
      filePath: installed.filePath,
      attached: attachedSchedule !== undefined,
      ...(attachedSchedule === undefined ? {} : { schedule: publicSchedule(attachedSchedule), ...pullRequestHookAdvisory(attachedSchedule) }),
      test: durableSchedulePreRunHookResult(installed.test),
      content: installed.content.length > 4_000
        ? `${installed.content.slice(0, 4_000)}…[truncated]`
        : installed.content
    };
  }

  #setRunNotification(
    mode: "silent" | "notify",
    context: BridgeToolCallContext,
    requestedRunId: unknown
  ): string {
    const runId = requestedRunId === undefined
      ? undefined
      : requiredId({ runId: requestedRunId }, "runId");
    context.assertCurrent?.();
    context.nativeRootQueueInput?.assertCurrent();
    try {
      const resolved = this.#runNotifications[mode === "silent" ? "silence" : "notify"]({
        sessionId: context.sessionId,
        targetId: context.targetId,
        generation: context.generation,
        inputQueueItem: context.inputQueueItem,
        ...(runId === undefined ? {} : { runId })
      });
      return resolved.runId;
    } catch {
      throw new SchedulerToolError(
        "NOT_FOUND",
        "An in-flight schedule run was not found for the authenticated task."
      );
    }
  }
}

interface StoredTiming {
  readonly kind: ScheduleRecord["kind"];
  readonly expression?: string;
  readonly anchorAt?: number;
  readonly timezone: string;
  readonly nextRunAt?: number;
}

function createTiming(input: Readonly<Record<string, unknown>>, now: number): StoredTiming {
  const timezone = optionalText(input["timezone"], "timezone", 128) ?? "UTC";
  validateTimezone(timezone, now);
  const explicitKind = timingKind(input["kind"]);
  const manual = optionalBoolean(input["manual"], "manual");
  const recurring = optionalBoolean(input["recurring"], "recurring");
  if (manual === true || explicitKind === "manual") {
    rejectTimingFields(input, ["manual", "kind", "timezone"]);
    return { kind: "manual", timezone };
  }
  if (hasOwn(input, "intervalMs") || explicitKind === "interval") {
    const everyMs = requiredInteger(input["intervalMs"], "intervalMs", 1_000, Number.MAX_SAFE_INTEGER);
    const anchorAt = now;
    return {
      kind: "interval",
      expression: String(everyMs),
      anchorAt,
      timezone,
      nextRunAt: nextOccurrence({ kind: "interval", everyMs, anchorAt }, now)
    };
  }
  if (hasOwn(input, "runAt") || explicitKind === "one_shot") {
    const runAt = hasOwn(input, "runAt")
      ? requiredInteger(input["runAt"], "runAt", 0, Number.MAX_SAFE_INTEGER)
      : nextCron(input, timezone, now - 1);
    if (runAt <= now) throw new SchedulerToolError("INVALID_PARAMS", "runAt must be in the future.");
    return {
      kind: "one_shot",
      ...(hasOwn(input, "cronExpr") ? { expression: requiredText(input, "cronExpr", 256) } : {}),
      timezone,
      nextRunAt: runAt
    };
  }
  if (recurring === false) {
    const expression = requiredText(input, "cronExpr", 256);
    return {
      kind: "one_shot",
      expression,
      timezone,
      nextRunAt: nextCron(input, timezone, now - 1)
    };
  }
  const expression = requiredText(input, "cronExpr", 256);
  return {
    kind: "cron",
    expression,
    timezone,
    nextRunAt: nextCron(input, timezone, now - 1)
  };
}

function updateTiming(
  input: Readonly<Record<string, unknown>>,
  current: ScheduleRecord,
  now: number
): StoredTiming {
  const timingKeys = ["kind", "cronExpr", "intervalMs", "runAt", "timezone", "recurring", "manual"];
  if (!hasAny(input, timingKeys)) return storedTiming(current);
  const timezone = optionalText(input["timezone"], "timezone", 128) ?? current.timezone;
  validateTimezone(timezone, now);
  const explicitKind = timingKind(input["kind"]);
  const manual = optionalBoolean(input["manual"], "manual");
  const recurring = optionalBoolean(input["recurring"], "recurring");
  if (manual === true || explicitKind === "manual") return { kind: "manual", timezone };

  if (hasOwn(input, "intervalMs")) {
    if (input["intervalMs"] === null) {
      const expression = optionalText(input["cronExpr"], "cronExpr", 256)
        ?? (current.kind === "cron" || current.kind === "one_shot" ? current.expression : undefined);
      if (expression === undefined) {
        throw new SchedulerToolError("INVALID_PARAMS", "cronExpr is required when clearing intervalMs.");
      }
      if (recurring === false || explicitKind === "one_shot") {
        return { kind: "one_shot", expression, timezone, nextRunAt: cronOccurrence(expression, timezone, now - 1) };
      }
      return { kind: "cron", expression, timezone, nextRunAt: cronOccurrence(expression, timezone, now - 1) };
    }
    const everyMs = requiredInteger(input["intervalMs"], "intervalMs", 1_000, Number.MAX_SAFE_INTEGER);
    return {
      kind: "interval",
      expression: String(everyMs),
      anchorAt: now,
      timezone,
      nextRunAt: nextOccurrence({ kind: "interval", everyMs, anchorAt: now }, now)
    };
  }
  if (
    current.kind === "interval" &&
    (hasOwn(input, "cronExpr") || explicitKind === "cron" || explicitKind === "one_shot" || recurring !== undefined)
  ) {
    throw new SchedulerToolError(
      "INVALID_PARAMS",
      "Clear intervalMs with null when switching an interval schedule to cron or one-shot recurrence."
    );
  }
  if (explicitKind === "interval") {
    if (current.kind !== "interval") {
      throw new SchedulerToolError("INVALID_PARAMS", "intervalMs is required when switching to interval recurrence.");
    }
    return storedTiming(current, timezone);
  }

  if (hasOwn(input, "runAt") || explicitKind === "one_shot") {
    let runAt: number;
    if (hasOwn(input, "runAt")) {
      runAt = requiredInteger(input["runAt"], "runAt", 0, Number.MAX_SAFE_INTEGER);
    } else {
      const expression = optionalText(input["cronExpr"], "cronExpr", 256) ?? current.expression;
      if (expression === undefined) {
        throw new SchedulerToolError("INVALID_PARAMS", "runAt or cronExpr is required for one-shot recurrence.");
      }
      runAt = cronOccurrence(expression, timezone, now - 1);
    }
    if (runAt <= now) throw new SchedulerToolError("INVALID_PARAMS", "runAt must be in the future.");
    return {
      kind: "one_shot",
      ...(optionalText(input["cronExpr"], "cronExpr", 256) ?? current.expression) === undefined
        ? {}
        : { expression: optionalText(input["cronExpr"], "cronExpr", 256) ?? current.expression },
      timezone,
      nextRunAt: runAt
    };
  }

  const desiredCron = explicitKind === "cron" || recurring !== undefined || hasOwn(input, "cronExpr") || current.kind === "cron";
  if (desiredCron) {
    const expression = optionalText(input["cronExpr"], "cronExpr", 256)
      ?? (current.kind === "cron" || current.kind === "one_shot" ? current.expression : undefined);
    if (expression === undefined) {
      throw new SchedulerToolError("INVALID_PARAMS", "cronExpr is required for cron recurrence.");
    }
    const nextRunAt = cronOccurrence(expression, timezone, now - 1);
    return recurring === false
      ? { kind: "one_shot", expression, timezone, nextRunAt }
      : { kind: "cron", expression, timezone, nextRunAt };
  }
  if (manual === false && current.kind === "manual") {
    throw new SchedulerToolError("INVALID_PARAMS", "A recurrence is required when leaving manual mode.");
  }
  return storedTiming(current, timezone);
}

function storedTiming(schedule: ScheduleRecord, timezone = schedule.timezone): StoredTiming {
  return {
    kind: schedule.kind,
    ...(schedule.expression === undefined ? {} : { expression: schedule.expression }),
    ...(schedule.anchorAt === undefined ? {} : { anchorAt: schedule.anchorAt }),
    timezone,
    ...(schedule.nextRunAt === undefined ? {} : { nextRunAt: schedule.nextRunAt })
  };
}

function resumedOccurrence(schedule: ScheduleRecord, now: number): number | undefined {
  switch (schedule.kind) {
    case "manual": return undefined;
    case "one_shot": {
      if (schedule.nextRunAt !== undefined && schedule.nextRunAt > now) return schedule.nextRunAt;
      return schedule.expression === undefined
        ? undefined
        : cronOccurrence(schedule.expression, schedule.timezone, now);
    }
    case "interval": {
      const everyMs = Number(schedule.expression);
      if (!Number.isSafeInteger(everyMs) || everyMs < 1_000 || schedule.anchorAt === undefined) {
        throw new SchedulerToolError("INVALID_STATE", "Stored interval recurrence is invalid.");
      }
      return nextOccurrence({ kind: "interval", everyMs, anchorAt: schedule.anchorAt }, now);
    }
    case "cron": {
      if (schedule.expression === undefined) {
        throw new SchedulerToolError("INVALID_STATE", "Stored cron recurrence is invalid.");
      }
      return cronOccurrence(schedule.expression, schedule.timezone, now);
    }
  }
}

function nextCron(input: Readonly<Record<string, unknown>>, timezone: string, after: number): number {
  return cronOccurrence(requiredText(input, "cronExpr", 256), timezone, after);
}

function cronOccurrence(expression: string, timezone: string, after: number): number {
  try {
    const next = nextOccurrence({ kind: "cron", expression, timezone }, after);
    if (next === undefined) throw new Error("No future occurrence.");
    return next;
  } catch {
    throw new SchedulerToolError("INVALID_PARAMS", "cronExpr or timezone is invalid.");
  }
}

function rejectTimingFields(input: Readonly<Record<string, unknown>>, allowed: readonly string[]): void {
  for (const key of ["cronExpr", "intervalMs", "runAt", "recurring"]) {
    if (hasOwn(input, key) && !allowed.includes(key)) {
      throw new SchedulerToolError("INVALID_PARAMS", `Manual schedules cannot use ${key}.`);
    }
  }
}

function sessionBinding(
  input: Readonly<Record<string, unknown>>,
  caller: SessionDescriptor,
  store: OperationalStore,
  current?: ScheduleRecord
): { readonly mode: ScheduleRecord["sessionMode"]; readonly sessionId?: string } {
  const bindCurrent = optionalBoolean(input["bindToCurrentSession"], "bindToCurrentSession") ?? false;
  if (
    current !== undefined && !bindCurrent &&
    !hasOwn(input, "targetSessionId") && !hasOwn(input, "persistentSession")
  ) {
    return {
      mode: current.sessionMode,
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId })
    };
  }
  if (bindCurrent && hasOwn(input, "targetSessionId")) {
    throw new SchedulerToolError("INVALID_PARAMS", "bindToCurrentSession and targetSessionId cannot be combined.");
  }
  const explicitSession = hasOwn(input, "targetSessionId")
    ? nullableId(input["targetSessionId"], "targetSessionId")
    : undefined;
  const persistent = optionalBoolean(input["persistentSession"], "persistentSession")
    ?? (current?.sessionMode === "persistent");
  const sessionId = bindCurrent ? caller.id : explicitSession;
  if (sessionId !== undefined) {
    const bound = store.getSession(sessionId).descriptor;
    if (
      bound.targetId !== caller.targetId ||
      bound.backendId !== caller.backendId ||
      bound.deletedAt !== undefined ||
      bound.archived
    ) {
      throw new SchedulerToolError("INVALID_PARAMS", "Bound task is unavailable or outside this workspace.");
    }
    return { mode: "bound", sessionId };
  }
  return persistent ? { mode: "persistent" } : { mode: "fresh" };
}

function resolveRequestedTaskModelGroupId(input: Readonly<Record<string, unknown>>): string | null | undefined {
  const hasAlias = hasOwn(input, "modelGroup");
  const hasCanonical = hasOwn(input, "taskModelGroupId");
  if (!hasAlias && !hasCanonical) return undefined;
  const parseField = (raw: unknown, field: string): string | null | undefined => {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (typeof raw !== "string" || !raw.trim() || raw.trim() !== raw || raw.length > 96 || raw.includes("\0")) {
      throw new SchedulerToolError("INVALID_PARAMS", `${field} must be a trimmed non-empty group ID of at most 96 characters.`);
    }
    return raw;
  };
  const alias = hasAlias ? parseField(input["modelGroup"], "modelGroup") : undefined;
  const canonical = hasCanonical ? parseField(input["taskModelGroupId"], "taskModelGroupId") : undefined;
  if (hasAlias && hasCanonical && alias !== undefined && canonical !== undefined && alias !== canonical) {
    throw new SchedulerToolError("INVALID_PARAMS", "modelGroup and taskModelGroupId must match when both are supplied.");
  }
  return alias !== undefined ? alias : canonical;
}

function executionInput(
  input: Readonly<Record<string, unknown>>,
  caller: SessionDescriptor,
  store: OperationalStore,
  previous?: unknown
): Readonly<Record<string, unknown>> {
  const prior = isRecord(previous) ? previous : {};
  const requestedModelGroup = resolveRequestedTaskModelGroupId(input);
  if (typeof requestedModelGroup === "string" && store.getTarget(caller.targetId).descriptor.remoteWorkspace !== undefined) {
    throw new SchedulerToolError("INVALID_PARAMS", "Model groups require a local trusted project on this node.");
  }
  const explicitModel = hasAny(input, ["providerId", "model"]);
  const groupOnlyCreate = previous === undefined && typeof requestedModelGroup === "string" && !explicitModel;
  const providerId = hasOwn(input, "providerId")
    ? optionalText(input["providerId"], "providerId", 256)
    : groupOnlyCreate ? undefined : optionalRecordText(prior, "providerId") ?? (typeof prior["taskModelGroupId"] === "string" ? undefined : caller.providerId);
  const modelId = hasOwn(input, "model")
    ? optionalText(input["model"], "model", 256)
    : groupOnlyCreate ? undefined : optionalRecordText(prior, "modelId") ?? (typeof prior["taskModelGroupId"] === "string" ? undefined : caller.modelId);
  if ((providerId === undefined) !== (modelId === undefined)) {
    throw new SchedulerToolError("INVALID_PARAMS", "providerId and model must be supplied together.");
  }
  const effort = hasOwn(input, "effort")
    ? optionalText(input["effort"], "effort", 64)
    : optionalRecordText(prior, "effort") ?? caller.effort;
  const fastMode = hasOwn(input, "fastMode")
    ? input["fastMode"] === "ultrafast" ? "ultrafast" : optionalBoolean(input["fastMode"], "fastMode") ?? false
    : typeof prior["fastMode"] === "boolean" || prior["fastMode"] === "ultrafast" ? prior["fastMode"] : caller.fastMode;
  const permissionMode = hasOwn(input, "permissionMode")
    ? permissionModeValue(input["permissionMode"])
    : permissionModeValue(prior["permissionMode"] ?? caller.permissionMode);
  const planMode = hasOwn(input, "planMode")
    ? optionalBoolean(input["planMode"], "planMode") ?? false
    : typeof prior["planMode"] === "boolean" ? prior["planMode"] : caller.planMode;
  const worktree = previous === undefined
    ? defaultScheduleWorktreeConfiguration()
    : scheduleWorktreeConfiguration(previous);
  const retained = { ...prior };
  if (requestedModelGroup === null) {
    delete retained["taskModelGroupId"];
  } else if (typeof requestedModelGroup === "string") {
    retained["taskModelGroupId"] = requestedModelGroup;
  } else if (explicitModel || input["executionMode"] === "script") {
    delete retained["taskModelGroupId"];
  }
  if (input["executionMode"] === "script" || explicitModel && providerId !== prior["providerId"]) delete retained["nativeSubscriptionAccountKey"];
  return {
    ...retained,
    ...(providerId === undefined ? {} : { providerId, modelId }),
    ...(effort === undefined ? {} : { effort }),
    fastMode,
    permissionMode,
    planMode,
    useWorktree: worktree.useWorktree,
    ...(worktree.sourceRef === undefined ? {} : { worktreeSourceRef: worktree.sourceRef }),
    refreshWorktreeRemote: worktree.refreshRemote
  };
}

async function scheduleExecutionInput(
  input: Readonly<Record<string, unknown>>,
  caller: SessionDescriptor,
  store: OperationalStore,
  previous?: unknown
): Promise<Readonly<Record<string, unknown>>> {
  const requestedModelGroup = resolveRequestedTaskModelGroupId(input);
  const base = executionInput(input, caller, store, previous);
  const current = previous === undefined
    ? defaultScheduleExtensionSnapshot()
    : safeScheduleExtensions(previous);
  const executionMode = hasOwn(input, "executionMode")
    ? scheduleExecutionMode(input["executionMode"])
    : current.executionMode;
  if (executionMode === "script" && typeof requestedModelGroup === "string") {
    throw new SchedulerToolError("INVALID_PARAMS", "A Schedule model group requires agent execution.");
  }
  const cleanedBase = executionMode === "script" && "taskModelGroupId" in base
    ? (() => {
        const copy = { ...base };
        delete copy["taskModelGroupId"];
        return copy;
      })()
    : base;
  const silentWhenIdle = hasOwn(input, "silentWhenIdle")
    ? optionalBoolean(input["silentWhenIdle"], "silentWhenIdle") ?? false
    : current.silentWhenIdle;
  const notify = hasOwn(input, "notify")
    ? notificationInput(input["notify"])
    : current.notify;
  const pluginEvents = hasOwn(input, "pluginEventSources")
    ? selectSchedulePluginEvents(normalizeSchedulePluginSources(input["pluginEventSources"]), current.pluginEvents) : current.pluginEvents;
  const followPullRequest = hasOwn(input, "prTrigger") ? pullRequestTriggerInput(input["prTrigger"]) : current.followPullRequest;
  const expireAt = hasOwn(input, "expireAt")
    ? input["expireAt"] === null
      ? undefined
      : requiredInteger(input["expireAt"], "expireAt", 0, Number.MAX_SAFE_INTEGER)
    : current.expireAt;
  let preRunHook = current.preRunHook;
  if (hasOwn(input, "preRunHook")) {
    if (input["preRunHook"] === null) {
      preRunHook = undefined;
    } else {
      const requested = preRunHookInput(input["preRunHook"]);
      const target = store.getTarget(caller.targetId).descriptor;
      try {
        const filePath = await validateScheduleHookScriptBinding({
          workspaceRoot: target.workspaceRoot,
          filePath: requested.filePath,
          command: requested.command
        });
        preRunHook = { ...requested, filePath };
      } catch {
        throw new SchedulerToolError(
          "PATH_NOT_ALLOWED",
          "preRunHook must reference a managed script in the authenticated workspace."
        );
      }
    }
  }
  let scriptConfig = current.scriptConfig;
  if (hasOwn(input, "scriptConfig")) {
    scriptConfig = input["scriptConfig"] === null
      ? undefined
      : scriptExecutionConfiguration(input["scriptConfig"]);
  } else if (hasOwn(input, "executionMode") && executionMode === "agent") {
    scriptConfig = undefined;
  }
  return withScheduleExtensionSnapshot(cleanedBase, {
    format: 1,
    silentWhenIdle,
    notify,
    executionMode,
    ...(scriptConfig === undefined ? {} : { scriptConfig }),
    ...(expireAt === undefined ? {} : { expireAt }),
    ...(preRunHook === undefined ? {} : { preRunHook }),
    ...(followPullRequest === undefined ? {} : { followPullRequest }),
    ...(pluginEvents === undefined ? {} : { pluginEvents })
  });
}

function notificationInput(value: unknown): ScheduleExtensionSnapshot["notify"] {
  if (!isRecord(value)) throw new SchedulerToolError("INVALID_ARGS", "notify must be an object.");
  assertKeys(value, ["desktop"]);
  return { desktop: optionalBoolean(value["desktop"], "notify.desktop") ?? true };
}

function pullRequestTriggerInput(value: unknown): SchedulePullRequestRule | undefined {
  if (value === null) return undefined;
  if (!isRecord(value)) throw new SchedulerToolError("INVALID_ARGS", "prTrigger must be an object or null.");
  assertKeys(value, ["url", "change"]);
  const change = value["change"];
  const rule = normalizeSchedulePullRequestRule({ url: value["url"], change: change === "ci" ? "checks" : change });
  if (!rule || change === "checks") throw new SchedulerToolError("INVALID_ARGS", "Choose a valid pull request URL and any, merged, review or ci.");
  return rule;
}

function preRunHookInput(value: unknown): SchedulePreRunHookConfiguration {
  if (!isRecord(value)) throw new SchedulerToolError("INVALID_ARGS", "preRunHook must be an object or null.");
  assertKeys(value, ["command", "filePath", "timeoutMs"]);
  return {
    command: requiredText(value, "command", 32_768),
    filePath: requiredText(value, "filePath", 4_096),
    ...(value["timeoutMs"] === undefined
      ? {}
      : { timeoutMs: requiredInteger(value["timeoutMs"], "preRunHook.timeoutMs", 1, Number.MAX_SAFE_INTEGER) })
  };
}

function scheduleExecutionMode(value: unknown): ScheduleExtensionSnapshot["executionMode"] {
  if (value === "agent" || value === "script") return value;
  throw new SchedulerToolError("INVALID_ARGS", "executionMode must be agent or script.");
}

function scriptExecutionConfiguration(value: unknown): ScheduleScriptExecutionConfiguration {
  if (!isRecord(value)) throw new SchedulerToolError("INVALID_ARGS", "scriptConfig must be an object or null.");
  assertKeys(value, ["command", "timeoutMs", "capabilities"]);
  const command = requiredText(value, "command", 32_768);
  if (redactSecrets(command) !== command) {
    throw new SchedulerToolError("INVALID_ARGS", "scriptConfig.command cannot contain credential material.");
  }
  const capabilities = value["capabilities"];
  if (!Array.isArray(capabilities) || !capabilities.every(isScheduleScriptPermission)) {
    throw new SchedulerToolError("INVALID_ARGS", "scriptConfig.capabilities contains an unsupported capability.");
  }
  if (new Set(capabilities).size !== capabilities.length) {
    throw new SchedulerToolError("INVALID_ARGS", "scriptConfig.capabilities cannot contain duplicates.");
  }
  return {
    command,
    capabilities,
    ...(value["timeoutMs"] === undefined
      ? {}
      : { timeoutMs: requiredInteger(value["timeoutMs"], "scriptConfig.timeoutMs", 1, Number.MAX_SAFE_INTEGER) })
  };
}

function assertExecutionCompatibility(
  extension: ScheduleExtensionSnapshot,
  worktree: ReturnType<typeof scheduleWorktreeConfiguration>,
  binding: { readonly mode: ScheduleRecord["sessionMode"]; readonly sessionId?: string },
  prompt: PromptInput
): void {
  if (worktree.useWorktree && (
    extension.executionMode !== "agent" || binding.mode !== "fresh" || binding.sessionId !== undefined
  )) {
    throw new SchedulerToolError(
      "INVALID_PARAMS",
      "Isolated workspace schedules require agent execution with a fresh task for every run."
    );
  }
  if (extension.executionMode === "agent") {
    if (prompt.text.trim() === "") {
      throw new SchedulerToolError("INVALID_PARAMS", "Agent schedules require a non-empty prompt.");
    }
    return;
  }
  if (binding.mode === "persistent") {
    throw new SchedulerToolError("INVALID_PARAMS", "Script schedules require fresh or bound task mode.");
  }
  if (binding.mode !== "bound" && extension.scriptConfig?.capabilities.includes("feishu.read")) {
    throw new SchedulerToolError("INVALID_PARAMS", "Feishu history requires a bound task.");
  }
  if (extension.silentWhenIdle) {
    throw new SchedulerToolError("INVALID_PARAMS", "Script schedules cannot use silentWhenIdle.");
  }
}

function safeScheduleExtensions(value: unknown): ScheduleExtensionSnapshot {
  try {
    return scheduleExtensionSnapshot(value);
  } catch {
    throw new SchedulerToolError("INVALID_STATE", "Stored schedule extensions are invalid.");
  }
}

function resolveComparablePath(value: string): string {
  const normalized = resolve(value);
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en") : normalized;
}

function copySchedule(
  schedule: ScheduleRecord,
  patch: {
    readonly enabled: boolean;
    readonly nextRunAt?: number;
    readonly expectedRevision: bigint;
    readonly now: number;
  }
): UpsertScheduleInput {
  return {
    id: schedule.id,
    backendId: schedule.backendId,
    targetId: schedule.targetId,
    sessionMode: schedule.sessionMode,
    ...(schedule.sessionId === undefined ? {} : { sessionId: schedule.sessionId }),
    name: schedule.name,
    kind: schedule.kind,
    ...(schedule.expression === undefined ? {} : { expression: schedule.expression }),
    ...(schedule.anchorAt === undefined ? {} : { anchorAt: schedule.anchorAt }),
    timezone: schedule.timezone,
    enabled: patch.enabled,
    prompt: schedule.prompt,
    executionSnapshot: schedule.executionSnapshot,
    overlapPolicy: schedule.overlapPolicy,
    misfirePolicy: schedule.misfirePolicy,
    ...(patch.nextRunAt === undefined ? {} : { nextRunAt: patch.nextRunAt }),
    ...(schedule.lastRunAt === undefined ? {} : { lastRunAt: schedule.lastRunAt }),
    expectedRevision: patch.expectedRevision,
    now: patch.now
  };
}

function copyScheduleExecution(
  schedule: ScheduleRecord,
  executionSnapshot: unknown,
  expectedRevision: bigint,
  now: number
): UpsertScheduleInput {
  return {
    ...copySchedule(schedule, {
      enabled: schedule.enabled,
      ...(schedule.nextRunAt === undefined ? {} : { nextRunAt: schedule.nextRunAt }),
      expectedRevision,
      now
    }),
    executionSnapshot
  };
}

function pullRequestHookAdvisory(schedule: ScheduleRecord): { prTriggerPreRunHookWarning?: { message: string } } {
  const { followPullRequest: rule, preRunHook } = safeScheduleExtensions(schedule.executionSnapshot);
  if (!preRunHook || !rule?.url.startsWith("https://github.com/") || rule.change === "any") return {};
  const manual = schedule.kind === "manual";
  const timing = manual ? "There are no timed checks." : "Scheduled rounds check PR status only and skip the pre-run hook.";
  const review = rule.change === "review" ? " Ordinary PR discussion comments do not count as reviews." : "";
  const action = manual ? 'choose "any" and enable a recurrence' : 'choose "any"';
  return { prTriggerPreRunHookWarning: {
    message: `${timing} Only matching PR changes (${rule.change}) trigger the hook automatically.${review} To run it every scheduled round, ${action} in the schedule editor.`
  } };
}

function publicSchedule(schedule: ScheduleRecord): Readonly<Record<string, unknown>> {
  const execution = isRecord(schedule.executionSnapshot) ? schedule.executionSnapshot : {};
  const extension = safeScheduleExtensions(schedule.executionSnapshot);
  const worktree = scheduleWorktreeConfiguration(schedule.executionSnapshot);
  return {
    id: schedule.id,
    name: schedule.name,
    prompt: schedule.prompt.text,
    kind: schedule.kind,
    status: schedule.enabled
      ? "active"
      : schedule.kind === "one_shot" && schedule.nextRunAt === undefined
        ? "expired"
        : "paused",
    ...(schedule.kind === "cron" || (schedule.kind === "one_shot" && schedule.expression !== undefined)
      ? { cronExpr: schedule.expression }
      : {}),
    ...(schedule.kind === "interval" ? { intervalMs: Number(schedule.expression) } : {}),
    ...(schedule.kind === "one_shot" ? { runAt: schedule.nextRunAt } : {}),
    timezone: schedule.timezone,
    recurring: schedule.kind === "cron" || schedule.kind === "interval",
    manual: schedule.kind === "manual",
    agentKind: schedule.backendId,
    ...(typeof execution["providerId"] === "string" ? { providerId: execution["providerId"] } : {}),
    ...(typeof execution["modelId"] === "string" ? { model: execution["modelId"] } : {}),
    ...(typeof execution["taskModelGroupId"] === "string"
      ? { modelGroup: execution["taskModelGroupId"], taskModelGroupId: execution["taskModelGroupId"] }
      : {}),
    ...(typeof execution["effort"] === "string" ? { effort: execution["effort"] } : {}),
    fastMode: execution["fastMode"] === "ultrafast" ? "ultrafast" : execution["fastMode"] === true,
    permissionMode: publicPermissionMode(execution["permissionMode"]),
    planMode: execution["planMode"] === true,
    useWorktree: worktree.useWorktree,
    ...(worktree.sourceRef === undefined ? {} : { worktreeSourceRef: worktree.sourceRef }),
    refreshWorktreeRemote: worktree.refreshRemote,
    executionMode: extension.executionMode,
    ...(extension.scriptConfig === undefined ? {} : {
      scriptConfig: {
        command: extension.scriptConfig.command,
        capabilities: [...extension.scriptConfig.capabilities],
        ...(extension.scriptConfig.timeoutMs === undefined ? {} : { timeoutMs: extension.scriptConfig.timeoutMs })
      }
    }),
    ...(schedule.sessionId === undefined ? {} : { targetSessionId: schedule.sessionId }),
    persistentSession: schedule.sessionMode === "persistent",
    enabled: schedule.enabled,
    overlapPolicy: schedule.overlapPolicy,
    misfirePolicy: schedule.misfirePolicy,
    silentWhenIdle: extension.silentWhenIdle,
    ...(extension.pluginEvents === undefined ? {} : { pluginEventSources: extension.pluginEvents.sources }),
    ...(extension.followPullRequest === undefined ? {} : { prTrigger: {
      url: extension.followPullRequest.url,
      change: extension.followPullRequest.change === "checks" ? "ci" : extension.followPullRequest.change
    } }),
    notify: { desktop: extension.notify.desktop },
    ...(extension.expireAt === undefined ? {} : { expireAt: extension.expireAt }),
    ...(extension.preRunHook === undefined ? {} : {
      preRunHook: {
        command: extension.preRunHook.command,
        filePath: extension.preRunHook.filePath,
        ...(extension.preRunHook.timeoutMs === undefined ? {} : { timeoutMs: extension.preRunHook.timeoutMs })
      }
    }),
    ...(schedule.nextRunAt === undefined ? {} : { nextFireAt: schedule.nextRunAt }),
    ...(schedule.lastRunAt === undefined ? {} : { lastFiredAt: schedule.lastRunAt }),
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
    revision: schedule.revision.toString(10)
  };
}

function publicScheduleRun(run: ScheduleRunRecord): Readonly<Record<string, unknown>> {
  const detail = isRecord(run.detail) ? run.detail : {};
  return {
    id: run.id.toString(10),
    scheduleId: run.scheduleId,
    runId: run.runId,
    ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
    firedAt: run.firedAt,
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    status: run.status,
    ...(isRecord(detail["preRunHook"]) ? { preRunHookResult: { ...detail["preRunHook"] } } : {}),
    ...(isRecord(detail["script"]) ? { scriptResult: { ...detail["script"] } } : {}),
    ...(typeof detail["costAttribution"] === "string" ? { costAttribution: detail["costAttribution"] } : {}),
    revision: run.revision.toString(10)
  };
}

function promptInput(text: string): PromptInput {
  return { text, images: [], files: [], mentions: [], disposition: "prompt" };
}

function overlapPolicy(value: unknown): ScheduleRecord["overlapPolicy"] {
  if (value === undefined || value === "queue") return "queue";
  if (value === "skip") return "skip";
  throw new SchedulerToolError("INVALID_ARGS", "overlapPolicy must be queue or skip.");
}

function misfirePolicy(value: unknown): ScheduleRecord["misfirePolicy"] {
  if (value === undefined || value === "run_once") return "run_once";
  if (value === "skip") return "skip";
  throw new SchedulerToolError("INVALID_ARGS", "misfirePolicy must be run_once or skip.");
}

function permissionModeValue(value: unknown): PermissionMode {
  if (value === "auto" || value === "acceptEdits" || value === "bypassPermissions") return value;
  if (value === undefined || value === "ask") return "ask";
  throw new SchedulerToolError("INVALID_ARGS", "permissionMode is invalid.");
}

function publicPermissionMode(value: unknown): PermissionMode {
  return value === "auto" || value === "acceptEdits" || value === "bypassPermissions" ? value : "ask";
}

function validateAgentKind(value: unknown, backendId: string): void {
  if (value === undefined) return;
  if (typeof value !== "string" || value.trim() === "" || value.length > 256 || value.includes("\0")) {
    throw new SchedulerToolError("INVALID_ARGS", "agentKind is invalid.");
  }
  if (value !== backendId) {
    throw new SchedulerToolError("INVALID_ARGS", "agentKind must match the authenticated calling task Backend.");
  }
}

function timingKind(value: unknown): ScheduleRecord["kind"] | undefined {
  if (value === undefined) return undefined;
  if (value === "cron" || value === "interval" || value === "one_shot" || value === "manual") return value;
  throw new SchedulerToolError("INVALID_ARGS", "kind is invalid.");
}

function validateTimezone(value: string, at: number): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(at));
  } catch {
    throw new SchedulerToolError("INVALID_PARAMS", "timezone must be a valid IANA identifier.");
  }
}

function requiredId(input: Readonly<Record<string, unknown>>, key: string): string {
  const value = requiredText(input, key, 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)) {
    throw new SchedulerToolError("INVALID_ARGS", `${key} is invalid.`);
  }
  return value;
}

function nullableId(value: unknown, key: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  return requiredId({ [key]: value }, key);
}

function requiredText(input: Readonly<Record<string, unknown>>, key: string, maximum: number): string {
  const value = input[key];
  if (typeof value !== "string" || value.trim() === "" || value.length > maximum || value.includes("\0")) {
    throw new SchedulerToolError("INVALID_ARGS", `${key} is required and must be at most ${maximum} characters.`);
  }
  return value;
}

function optionalText(value: unknown, key: string, maximum: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "" || value.length > maximum || value.includes("\0")) {
    throw new SchedulerToolError("INVALID_ARGS", `${key} is invalid.`);
  }
  return value;
}

function optionalRecordText(value: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const candidate = value[key];
  return typeof candidate === "string" && candidate.trim() !== "" ? candidate : undefined;
}

function optionalBoolean(value: unknown, key: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new SchedulerToolError("INVALID_ARGS", `${key} must be a boolean.`);
  return value;
}

function requiredInteger(value: unknown, key: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new SchedulerToolError("INVALID_ARGS", `${key} must be an integer from ${minimum} through ${maximum}.`);
  }
  return value as number;
}

function optionalInteger(value: unknown, key: string, minimum: number, maximum: number): number | undefined {
  return value === undefined ? undefined : requiredInteger(value, key, minimum, maximum);
}

function optionalRevision(value: unknown): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d{1,32}$/u.test(value)) return BigInt(value);
  throw new SchedulerToolError("INVALID_ARGS", "expectedRevision is invalid.");
}

function assertKeys(input: Readonly<Record<string, unknown>>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  const unexpected = Object.keys(input).find((key) => !allowedSet.has(key));
  if (unexpected !== undefined) throw new SchedulerToolError("INVALID_ARGS", `Unexpected argument: ${unexpected}.`);
}

function hasOwn(value: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function hasAny(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  return keys.some((key) => hasOwn(value, key));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function tool(
  name: typeof SCHEDULER_TOOL_NAMES[number],
  description: string,
  inputSchema: Readonly<Record<string, unknown>>,
  requiresPermission: boolean
): McpToolDescriptor {
  return {
    serverId: SCHEDULER_TOOL_PROVIDER_ID,
    name,
    runtimeName: name,
    description,
    inputSchema,
    requiresPermission
  };
}

function taskCardSchema() {
  const label = { type: "string", minLength: 1, maxLength: 256 };
  const name = { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" };
  const field = objectSchema({
    name, label, required: { type: "boolean" },
    type: { type: "string", enum: ["input", "select", "multiSelect", "person", "people", "date", "time", "datetime", "checkbox"] },
    options: { type: "array", minItems: 1, maxItems: 50, items: objectSchema({ value: label, label }, ["value", "label"]) }
  }, ["name", "type", "label"]);
  return objectSchema({
    title: label, markdown: { type: "string", maxLength: 16_000 },
    links: { type: "array", maxItems: 20, items: objectSchema({ label, url: { type: "string", maxLength: 2048 } }, ["label", "url"]) },
    forms: { type: "array", maxItems: 12, items: objectSchema({
      name, fields: { type: "array", minItems: 1, maxItems: 30, items: field }
    }, ["name", "fields"]) },
    actions: { type: "array", maxItems: 30, items: objectSchema({
      name, label, mode: { type: "string", enum: ["once", "repeat"] }, form: name
    }, ["name", "label", "mode"]) }
  });
}

function objectSchema(
  properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  required: readonly string[] = []
): Readonly<Record<string, unknown>> {
  return { type: "object", properties, required, additionalProperties: false };
}

function toolResult(data: unknown): McpCallResult {
  const envelope = { ok: true, data };
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
    isError: false
  };
}

function toolFailure(error: unknown): McpCallResult {
  const classified = classifyToolError(error);
  const envelope = { ok: false, errorCode: classified.code, message: classified.message };
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
    isError: true
  };
}

function classifyToolError(error: unknown): { readonly code: string; readonly message: string } {
  if (error instanceof SchedulerToolError || error instanceof ScheduleCardError) return { code: error.code, message: error.message };
  if (error instanceof NotFoundError) return { code: "NOT_FOUND", message: "Referenced task or schedule does not exist." };
  if (error instanceof RevisionConflictError) return { code: "CONFLICT", message: "Schedule changed concurrently; read it again and retry." };
  return { code: "INTERNAL", message: "Scheduler operation failed." };
}

function listAllScheduleRuns(
  store: OperationalStore,
  scheduleId: string
): ReturnType<OperationalStore["listScheduleRuns"]> {
  const runs: ReturnType<OperationalStore["listScheduleRuns"]> = [];
  for (;;) {
    const page = store.listScheduleRuns(scheduleId, 10_000, runs.length);
    runs.push(...page);
    if (page.length < 10_000) return runs;
  }
}

class SchedulerToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "SchedulerToolError";
  }
}
