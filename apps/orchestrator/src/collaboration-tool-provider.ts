import { MODEL_REASONING_EFFORTS } from "@joko/contracts";
import { redactSecrets, type PermissionMode, type RunDescriptor, type SessionDescriptor } from "@joko/core";
import { isExtensionTaskControlled } from "./extension-tasks.js";
import { incomingPairedWorker, type IncomingPairedWorker, type PairedWorkerExecution } from "./paired-worker-execution.js";
import { pairedLeadTools, type PairedWorkerLeadTools } from "./paired-worker-lead-tools.js";
import { pairedWorkers } from "./paired-worker-controller.js";
import { recordWorkerDispatch } from "./worker-dispatch-receipts.js";
import type { createCollaborationImageHandoff } from "./collaboration-image-handoff.js";
import { sessionReferenceMessage } from "./session-reference-text.js";
import { serviceSessionIdForOperation, type SessionHost } from "./session-host.js";
import {
  AuthorizationError,
  StoreError,
  collaborationWorkerSessionOperationId,
  type CollaborationDispatchRecord,
  type CollaborationWorkerRecord,
  type OperationalStore
} from "@joko/store";

import {
  CollaborationGoalManagerError,
  type CollaborationGoalManager,
  type CollaborationGoalTreeView,
  type CollaborationWorkerProjection
} from "./collaboration-goal-manager.js";
import type {
  BridgeToolCallContext,
  BridgeToolProvider,
  McpCallResult,
  McpToolDescriptor
} from "./mcp-router.js";

export const COLLABORATION_GOAL_TOOL_PROVIDER_ID = "joko_collaboration";
const nativeLeadTools = pairedLeadTools(COLLABORATION_GOAL_TOOL_PROVIDER_ID);

const LIST_TOOLS = "list_tools";
const CALL_TOOL = "call_tool";
const ID_SCHEMA = Object.freeze({
  type: "string",
  minLength: 1,
  maxLength: 256,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$"
});
const REVISION_SCHEMA = Object.freeze({
  type: "string",
  minLength: 1,
  maxLength: 20,
  pattern: "^(0|[1-9][0-9]{0,19})$"
});
const GENERATION_SCHEMA = Object.freeze({ type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const MESSAGE_SCHEMA = Object.freeze({ type: "string", minLength: 1, maxLength: 32_000 });
const WORKER_MESSAGE_PROPERTIES = Object.freeze({ worker_id: ID_SCHEMA, message: MESSAGE_SCHEMA,
  delivery: { type: "string", enum: ["queue", "steer"] } });
const IMAGE_REFERENCES = Object.freeze({ type: "array", minItems: 1, maxItems: 8,
  items: { type: "string", minLength: 1, maxLength: 4096 },
  description: "Use input:1 for the first image attached to the original Lead input, an exact image Artifact ID, or an absolute image path in the current trusted checkout." });

type CollaborationToolRole = "any" | "lead" | "worker";

interface CollaborationNestedTool {
  readonly name: string;
  readonly description: string;
  readonly role: CollaborationToolRole;
  readonly readOnly: boolean;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

const WORKER_ROUTE_PROPERTIES = Object.freeze({
  target_id: ID_SCHEMA,
  model_group: { type: "string", minLength: 1, maxLength: 96,
    description: "Task model group ID. Selects an eligible local model on the target Backend. Omit provider_id and model_id when using a group." },
  provider_id: ID_SCHEMA,
  model_id: ID_SCHEMA,
  effort: { type: "string", minLength: 1, maxLength: 64 },
  fast_mode: { anyOf: [{ type: "boolean" }, { const: "ultrafast" }] },
  permission_mode: { type: "string", enum: ["ask", "acceptEdits", "auto", "bypassPermissions"],
    description: "Omit to use the owner's Worker preference. Use ask for approval. Other modes require the owner's matching approval." },
  plan_mode: { type: "boolean" }
});

const WORKER_SPEC_PROPERTIES = Object.freeze({
  partner: objectSchema({
    id: ID_SCHEMA,
    profile_version: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
  }, ["id", "profile_version"]),
  label: { type: "string", minLength: 1, maxLength: 64 },
  role: { type: "string", minLength: 1, maxLength: 128 },
  assignment: MESSAGE_SCHEMA,
  parent_worker_id: ID_SCHEMA,
  working_directory: { type: "string", minLength: 1, maxLength: 32768, description: "Existing directory in the selected trusted project; omission inherits the lead's actual current checkout." },
  worktree: { type: "object", additionalProperties: false, properties: {
    source_ref: { type: "string", minLength: 1, maxLength: 1024, description: "Existing branch or commit. Omit to use the current checkout in the Lead repository. In another repository, use its remembered source branch when available, otherwise the current checkout." }
  } },
  ...WORKER_ROUTE_PROPERTIES
});

export const COLLABORATION_GOAL_NESTED_TOOLS: readonly CollaborationNestedTool[] = Object.freeze([
  nestedTool(
    "get_goal",
    "Read the caller's active durable Goal. Leads receive the worker tree and owned pending Queue; workers receive only their own assignment and Goal summary.",
    "any",
    true,
    objectSchema({})
  ),
  nestedTool(
    "start_goal",
    "Start one durable collaboration Goal led by the current task. This creates no worker by itself.",
    "any",
    false,
    objectSchema({
      title: { type: "string", minLength: 1, maxLength: 256 },
      objective: MESSAGE_SCHEMA,
      maximum_workers: { type: "integer", minimum: 1, maximum: 128 }
    }, ["title", "objective"])
  ),
  nestedTool("list_worker_partners", "List local Partners available for this Goal. Use the returned id and profile_version in the Worker's partner selection.",
    "lead", true, objectSchema({})),
  nestedTool(
    "create_worker",
    "Create one visible, durable worker task when the user asks for a new worker. Omit assignment to leave it ready. The receipt reports the initial task's delivery state.",
    "lead",
    false,
    objectSchema(WORKER_SPEC_PROPERTIES, ["label", "role"])
  ),
  nestedTool(
    "create_workers",
    "Create two or more visible durable worker tasks for an explicitly requested multi-role collaboration, returning every per-worker result or failure.",
    "lead",
    false,
    objectSchema({
      workers: {
        type: "array",
        minItems: 2,
        maxItems: 20,
        items: objectSchema(WORKER_SPEC_PROPERTIES, ["label", "role"])
      }
    }, ["workers"])
  ),
  nestedTool(
    "update_worker",
    "Revision-fenced update of a worker label, role, or durable assignment metadata.",
    "lead",
    false,
    objectSchema({
      worker_id: ID_SCHEMA,
      expected_revision: REVISION_SCHEMA,
      label: { type: "string", minLength: 1, maxLength: 64 },
      role: { type: "string", minLength: 1, maxLength: 128 },
      assignment: MESSAGE_SCHEMA
    }, ["worker_id", "expected_revision"])
  ),
  nestedTool(
    "set_worker_runtime",
    "Change an existing local Worker's built-in engine, model, model group, effort or Fast setting. Use provider_device_id from list_available_models alone to keep its model on another authorized source, or local to return. A Backend requires a model. Do not mix model_group with a direct route. Engine and computer switches take effect at the next send_to_worker. Other mid-turn changes wait for the turn to finish.",
    "lead",
    false,
    objectSchema({
      worker_id: ID_SCHEMA,
      backend_id: ID_SCHEMA,
      provider_device_id: { type: "string", minLength: 1, maxLength: 128 },
      provider_id: { anyOf: [{ type: "string", minLength: 1, maxLength: 256 }, { type: "null" }] },
      model: { type: "string", minLength: 1, maxLength: 256 },
      model_group: { type: "string", minLength: 1, maxLength: 96 },
      effort: { type: "string", enum: MODEL_REASONING_EFFORTS },
      fast: { anyOf: [{ type: "boolean" }, { type: "string", enum: ["ultrafast"] }] },
      expected_generation: GENERATION_SCHEMA
    }, ["worker_id"])
  ),
  nestedTool(
    "focus_worker",
    "Select one visible worker in the Goal, or clear focus when worker_id is omitted.",
    "lead",
    false,
    objectSchema({ worker_id: ID_SCHEMA, expected_revision: REVISION_SCHEMA })
  ),
  nestedTool(
    "send_to_worker",
    "Send additional work to an existing worker. By default the message queues and usually reports other_queued_messages (if omitted, check get_worker_queue_status rather than assuming zero backlog). Choose steer to correct the worker's current assignment when its Backend supports same-turn input. To include images, call send_to_worker directly.",
    "lead",
    false,
    objectSchema(WORKER_MESSAGE_PROPERTIES, ["worker_id", "message"])
  ),
  nestedTool(
    "interrupt_worker",
    "Persist a replacement as the worker's next collaboration message, cancel older pending collaboration messages, then request a graceful stop of the unfinished turn. Use only when the active task must be replaced.",
    "lead",
    false,
    objectSchema({ worker_id: ID_SCHEMA, message: MESSAGE_SCHEMA }, ["worker_id", "message"])
  ),
  nestedTool(
    "get_worker_queue",
    "Read lead-owned dispatches and exact Queue revisions for one worker.",
    "lead",
    true,
    objectSchema({ worker_id: ID_SCHEMA }, ["worker_id"])
  ),
  nestedTool("get_worker_queue_status", "Read a bound local Worker's waiting queue, or your own incoming queue when worker_id is omitted. Use next_position to continue. Call get_paired_worker_queue_status directly for a paired Worker.",
    "lead", true, objectSchema({ worker_id: ID_SCHEMA, from_position: GENERATION_SCHEMA })),
  nestedTool("move_queued_message", "Move an original waiting assignment or report to a zero-based position in the same queue.",
    "lead", false, objectSchema({ worker_id: ID_SCHEMA, queued_message_id: ID_SCHEMA, position: GENERATION_SCHEMA }, ["queued_message_id", "position"])),
  nestedTool("hold_queued_message", "Pause only your pending assignment on a Worker or omit worker_id to pause a report in your own queue.",
    "lead", false, objectSchema({ worker_id: ID_SCHEMA, queued_message_id: ID_SCHEMA }, ["queued_message_id"])),
  nestedTool("release_queue_hold", "Resume a held report in your own queue or omit queued_message_id to resume all your held reports. Only the user can release a Worker queue.",
    "lead", false, objectSchema({ queued_message_id: ID_SCHEMA })),
  nestedTool("steer_queued_message", "Deliver an original waiting assignment or report into its current native turn when supported. The receipt refers to that same queue item.",
    "lead", false, objectSchema({ worker_id: ID_SCHEMA, queued_message_id: ID_SCHEMA }, ["queued_message_id"])),
  nestedTool(
    "update_queued_message",
    "Replace one unconsumed collaboration message using exact dispatch and Queue revisions.",
    "lead",
    false,
    objectSchema({
      dispatch_id: ID_SCHEMA,
      expected_dispatch_revision: REVISION_SCHEMA,
      expected_queue_revision: REVISION_SCHEMA,
      message: MESSAGE_SCHEMA
    }, ["dispatch_id", "expected_dispatch_revision", "expected_queue_revision", "message"])
  ),
  nestedTool(
    "cancel_queued_message",
    "Cancel one collaboration message using exact dispatch and Queue revisions.",
    "lead",
    false,
    objectSchema({
      dispatch_id: ID_SCHEMA,
      expected_dispatch_revision: REVISION_SCHEMA,
      expected_queue_revision: REVISION_SCHEMA
    }, ["dispatch_id", "expected_dispatch_revision", "expected_queue_revision"])
  ),
  nestedTool(
    "merge_queued_messages",
    "Atomically merge one explicitly ordered, contiguous pending Queue segment; the first dispatch keeps its identity.",
    "lead",
    false,
    objectSchema({
      worker_id: ID_SCHEMA,
      dispatches: {
        type: "array",
        minItems: 2,
        maxItems: 100,
        items: objectSchema({
          dispatch_id: ID_SCHEMA,
          expected_dispatch_revision: REVISION_SCHEMA,
          expected_queue_revision: REVISION_SCHEMA
        }, ["dispatch_id", "expected_dispatch_revision", "expected_queue_revision"])
      }
    }, ["worker_id", "dispatches"])
  ),
  nestedTool(
    "release_worker",
    "Release only a proven-idle worker runtime while retaining its durable worker identity and history.",
    "lead",
    false,
    objectSchema({
      worker_id: ID_SCHEMA,
      expected_revision: REVISION_SCHEMA,
      expected_session_generation: GENERATION_SCHEMA
    }, ["worker_id", "expected_revision", "expected_session_generation"])
  ),
  nestedTool(
    "wake_worker",
    "Resume a released worker using exact worker revision and Session generation fences.",
    "lead",
    false,
    objectSchema({
      worker_id: ID_SCHEMA,
      expected_revision: REVISION_SCHEMA,
      expected_session_generation: GENERATION_SCHEMA
    }, ["worker_id", "expected_revision", "expected_session_generation"])
  ),
  nestedTool(
    "stop_worker",
    "Stop a worker, cancel its pending collaboration Queue entries, and close its runtime without deleting history.",
    "lead",
    false,
    objectSchema({
      worker_id: ID_SCHEMA,
      expected_revision: REVISION_SCHEMA,
      expected_session_generation: GENERATION_SCHEMA
    }, ["worker_id", "expected_revision"])
  ),
  nestedTool(
    "archive_worker",
    "Archive a stopped or released terminal worker and its visible task using its exact revision.",
    "lead",
    false,
    objectSchema({ worker_id: ID_SCHEMA, expected_revision: REVISION_SCHEMA }, ["worker_id", "expected_revision"])
  ),
  nestedTool(
    "end_goal",
    "Stop and archive every remaining worker, then stop the Goal. In-progress work is interrupted and history remains visible.",
    "lead",
    false,
    objectSchema({})
  ),
  nestedTool("read_lead_history",
    "Read visible user and assistant messages from the Lead that owns this Worker. Use the returned cursor with the same order to continue.",
    "worker", true, objectSchema({
      worker_id: ID_SCHEMA,
      from_ms: { type: "integer", minimum: 0 },
      order: { type: "string", enum: ["asc", "desc"] },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      cursor: objectSchema({ created_at_ms: { type: "integer", minimum: 0 }, id: { type: "string", minLength: 1, maxLength: 4096 } }, ["created_at_ms", "id"])
    }, ["worker_id"])),
  nestedTool("lead_status", "Check the owning Lead's current run and native Session without waking it.",
    "worker", true, objectSchema({ worker_id: ID_SCHEMA }, ["worker_id"])),
  nestedTool("get_lead_queue_status", "Inspect the owning Lead's pending queue and this Worker's original reports. Use next_position to continue.",
    "worker", true, objectSchema({ worker_id: ID_SCHEMA, from_position: { type: "integer", minimum: 0 } }, ["worker_id"])),
  nestedTool("read_lead", "Read the owning Lead's status and captured public assistant text from its current native attempt.",
    "worker", true, objectSchema({ worker_id: ID_SCHEMA }, ["worker_id"]))
]);

const pairedReportTool: McpToolDescriptor = { ...tool("send_to_lead", "Send the root Worker's result for its current original Lead assignment.",
  objectSchema({ worker_id: ID_SCHEMA, message: MESSAGE_SCHEMA,
    delivery: { type: "string", enum: ["queue", "steer"], description: "Request same-turn delivery to the current Lead, or queue the report (default)." }
  }, ["worker_id", "message"]), true), requiresNativeRoot: true };
const workerReportTools: readonly McpToolDescriptor[] = [
  pairedReportTool,
  ...[
    tool("update_queued_report", "Replace the complete text of one of your waiting reports to the Lead.",
      objectSchema({ worker_id: ID_SCHEMA, queued_message_id: ID_SCHEMA, message: MESSAGE_SCHEMA }, ["worker_id", "queued_message_id", "message"]), true),
    tool("cancel_queued_report", "Withdraw a waiting report when the Lead will still receive this assignment's result.",
      objectSchema({ worker_id: ID_SCHEMA, queued_message_id: ID_SCHEMA }, ["worker_id", "queued_message_id"]), true),
    tool("merge_queued_reports", "Merge your consecutive waiting reports in Lead queue order. The first ID survives.",
      objectSchema({ worker_id: ID_SCHEMA, queued_message_ids: { type: "array", items: ID_SCHEMA, minItems: 2, uniqueItems: true }, message: MESSAGE_SCHEMA },
        ["worker_id", "queued_message_ids", "message"]), true)
  ].map(item => ({ ...item, requiresNativeRoot: true as const }))
];
const workerSpecWithImages = objectSchema({ ...WORKER_SPEC_PROPERTIES, images: IMAGE_REFERENCES }, ["label", "role"]);
const nativeAttachmentTools = [
  tool("send_to_worker", "Send additional work and optional images to an original local Worker from the current native Lead.",
    objectSchema({ ...WORKER_MESSAGE_PROPERTIES, images: IMAGE_REFERENCES }, ["worker_id", "message"]), true),
  tool("create_worker", "Create one local Worker with optional images for its original assignment.",
    workerSpecWithImages, true),
  tool("create_workers", "Create local Workers and include optional images for each original assignment.",
    objectSchema({ workers: { type: "array", minItems: 2, maxItems: 20, items: workerSpecWithImages } }, ["workers"]), true)
].map(item => ({ ...item, requiresNativeRoot: true as const }));
const BRIDGE_TOOLS: readonly McpToolDescriptor[] = Object.freeze([
  tool(
    LIST_TOOLS,
    "List Joko collaboration Goal tools. Filter by caller role to inspect exact schemas.",
    objectSchema({ role: { type: "string", enum: ["lead", "worker", "any"] } }),
    false
  ),
  { ...tool(
    CALL_TOOL,
    "Call one Joko collaboration Goal tool returned by list_tools.",
    objectSchema({
      name: { type: "string", minLength: 1, maxLength: 128 },
      args: { type: "object", additionalProperties: true }
    }, ["name", "args"]),
    true
  ), nativeRootActions: ["set_worker_runtime"] }
]);

type Caller =
  | { readonly kind: "lead"; readonly session: SessionDescriptor; readonly goalId: string }
  | { readonly kind: "worker"; readonly session: SessionDescriptor; readonly worker: CollaborationWorkerRecord };

/** Authenticated agent-facing controls for the same durable Goal authority used
 * by Connect and Web. Model arguments never select caller identity. */
export class CollaborationToolBridgeProvider implements BridgeToolProvider {
  readonly id = COLLABORATION_GOAL_TOOL_PROVIDER_ID;
  readonly generation = 1;
  readonly available = true;
  readonly tools = BRIDGE_TOOLS;
  readonly #store: OperationalStore;
  readonly #manager: CollaborationGoalManager;
  readonly #ownerInput?: Pick<SessionHost, "captureOwnerInputConnection" | "isOwnerModelLead">;
  readonly #paired?: PairedWorkerExecution;
  readonly #leadDevices?: PairedWorkerLeadTools;
  readonly #captureImages?: ReturnType<typeof createCollaborationImageHandoff>;

  constructor(options: { readonly store: OperationalStore; readonly manager: CollaborationGoalManager; readonly paired?: PairedWorkerExecution;
    readonly ownerInput?: Pick<SessionHost, "captureOwnerInputConnection" | "isOwnerModelLead">;
    readonly leadDevices?: PairedWorkerLeadTools; readonly captureImages?: ReturnType<typeof createCollaborationImageHandoff> }) {
    this.#store = options.store;
    this.#ownerInput = options.ownerInput;
    this.#paired = options.paired;
    this.#leadDevices = options.leadDevices;
    this.#captureImages = options.captureImages;
    this.#manager = options.manager;
  }

  includeForTarget(targetId: string): boolean {
    try {
      return this.#store.getTarget(targetId).descriptor.trusted;
    } catch {
      return false;
    }
  }

  toolsForSession(sessionId: string): readonly McpToolDescriptor[] {
    const incoming = incomingPairedWorker(this.#store, sessionId);
    if (incoming) return this.#paired && (incoming.state === "opening" || incoming.state === "ready") ? [...BRIDGE_TOOLS, pairedReportTool] : [];
    // The first native grant is issued while createServiceSession is still
    // provisioning, before the durable Worker acquires its Session binding.
    const worker = this.#store.findCollaborationWorkerBySession(sessionId)
      ?? this.#store.listCollaborationWorkers({ statuses: ["provisioning"] }).find(candidate =>
        serviceSessionIdForOperation(collaborationWorkerSessionOperationId(candidate.createOperationId)) === sessionId);
    if (worker) return !worker.runtimeReleased && worker.status !== "stopped" && worker.status !== "stopping" && worker.status !== "archived"
      ? [...BRIDGE_TOOLS, ...workerReportTools] : BRIDGE_TOOLS;
    if (isExtensionTaskControlled(this.#store, sessionId)) return BRIDGE_TOOLS;
    return [...BRIDGE_TOOLS, ...(this.#leadDevices ? nativeLeadTools : []), ...(this.#captureImages ? nativeAttachmentTools : [])];
  }

  async callTool(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: BridgeToolCallContext
  ): Promise<McpCallResult> {
    signal?.throwIfAborted();
    try {
      if (context.providerGeneration !== undefined && context.providerGeneration !== this.generation) {
        throw new CollaborationToolError("STALE_SCOPE", "The collaboration Tool snapshot is stale.");
      }
      const incoming = incomingPairedWorker(this.#store, context.sessionId);
      const session = this.#requireSession(context, incoming);
      if (incoming) {
        if (incoming.state === "released" || incoming.state === "archived") {
          throw new CollaborationToolError("STALE_SCOPE", "The remote Worker collaboration has ended.");
        }
        if (!this.#paired) throw new CollaborationToolError("STALE_SCOPE", "The execution service is unavailable.");
        if (name === LIST_TOOLS) return success({ role: "worker", worker_id: incoming.open.workerId, lead_session_id: incoming.open.leadSessionId,
          tools: COLLABORATION_GOAL_NESTED_TOOLS.filter(item => ["read_lead_history", "lead_status", "read_lead"].includes(item.name)),
          report_tool: pairedReportTool.name });
        const action = name === CALL_TOOL ? requiredText(arguments_, "name", 128) : name;
        if (name === CALL_TOOL && action === "send_to_lead") throw new CollaborationToolError("NOT_AUTHORIZED", "Use the native root send_to_lead tool to report this assignment.");
        const args = name === CALL_TOOL ? requiredRecord(arguments_, "args") : arguments_;
        return success(await this.#paired.forward(incoming, action, args, context, signal ?? AbortSignal.timeout(30_000)));
      }
      if (name === LIST_TOOLS) return this.#listTools(arguments_, session);
      if (this.#captureImages && nativeAttachmentTools.some(tool => tool.name === name)) {
        if (!context.assertNativeRoot || isExtensionTaskControlled(this.#store, session.id)) throw new AuthorizationError("The original native Lead is required.");
        context.assertNativeRoot();
        return success(await this.#dispatch(name, arguments_, requireLead(this.#requireCollaborationCaller(session)), context, signal, true));
      }
      if (this.#leadDevices && nativeLeadTools.some(tool => tool.name === name)) {
        const lead = requireLead(this.#requireCollaborationCaller(session));
        return success(await this.#leadDevices.call(name, arguments_, lead.goalId, context, signal ?? new AbortController().signal));
      }
      if (workerReportTools.some(tool => tool.name === name)) {
        const caller = requireWorker(this.#requireCollaborationCaller(session));
        if (!context.assertNativeRoot) throw new CollaborationToolError("NOT_AUTHORIZED", "Only the native root Worker can change its reports.");
        context.assertNativeRoot();
        context.assertCurrent?.();
        const result = await this.#workerReport(name, arguments_, caller, context);
        signal?.throwIfAborted();
        context.assertCurrent?.();
        return success(result);
      }
      if (name !== CALL_TOOL) {
        throw new CollaborationToolError("UNKNOWN_TOOL", "The collaboration Tool is unavailable.");
      }
      assertKeys(arguments_, ["name", "args"]);
      const selectedName = requiredText(arguments_, "name", 128);
      if (workerReportTools.some(tool => tool.name === selectedName)) {
        throw new CollaborationToolError("NOT_AUTHORIZED", "Use the native root Worker report tool directly.");
      }
      const selected = COLLABORATION_GOAL_NESTED_TOOLS.find((candidate) => candidate.name === selectedName);
      if (selected === undefined) {
        throw new CollaborationToolError("UNKNOWN_TOOL", "The requested collaboration action is unavailable.");
      }
      const args = requiredRecord(arguments_, "args");
      const caller = selected.name === "start_goal"
        ? this.#callerForStart(session)
        : this.#requireCollaborationCaller(session);
      if (selected.role !== "any" && selected.role !== caller.kind) {
        throw new CollaborationToolError(
          "NOT_AUTHORIZED",
          `The ${selected.name} action requires a ${selected.role} task.`
        );
      }
      const result = await this.#dispatch(selected.name, args, caller, context, signal);
      signal?.throwIfAborted();
      return success(result);
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw error;
      return failure(error);
    }
  }

  nestedRuntimeTools(context: BridgeToolCallContext) {
    if (incomingPairedWorker(this.#store, context.sessionId)) return [];
    const role = this.#callerKind(this.#requireSession(context));
    return COLLABORATION_GOAL_NESTED_TOOLS.filter(item => !role || item.role === "any" || item.role === role)
      .map(item => ({ ...item, category: item.role, entryTool: CALL_TOOL }));
  }

  #listTools(input: Readonly<Record<string, unknown>>, session: SessionDescriptor): McpCallResult {
    assertKeys(input, ["role"]);
    const requested = optionalEnum(input["role"], "role", ["lead", "worker", "any"] as const);
    const observed = this.#callerKind(session);
    const role = requested ?? observed ?? "any";
    return success({
      role,
      active_role: observed ?? "none",
      ...(observed === "lead" && this.#leadDevices ? { native_execution_tools: nativeLeadTools.map(item => ({ name: item.name, input_schema: item.inputSchema })) } : {}),
      ...(observed === "lead" && this.#captureImages && !isExtensionTaskControlled(this.#store, session.id)
        ? { native_attachment_tools: nativeAttachmentTools.map(tool => ({ name: tool.name, input_schema: tool.inputSchema })) } : {}),
      ...(observed === "worker" ? { worker_id: this.#store.findCollaborationWorkerBySession(session.id)!.id,
        native_report_tools: workerReportTools.map(item => ({ name: item.name, input_schema: item.inputSchema })) } : {}),
      tools: COLLABORATION_GOAL_NESTED_TOOLS
        .filter((item) => role === "any" || item.role === "any" || item.role === role)
        .map((item) => ({
          name: item.name,
          role: item.role,
          description: item.description,
          read_only: item.readOnly,
          input_schema: item.inputSchema
        }))
    });
  }

  async #dispatch(
    name: string,
    input: Readonly<Record<string, unknown>>,
    caller: Caller,
    context: BridgeToolCallContext,
    signal: AbortSignal | undefined,
    nativeAttachments = false
  ): Promise<unknown> {
    if (name === "get_goal") {
      assertKeys(input, []);
      const tree = this.#manager.getTree(caller.kind === "lead" ? caller.goalId : caller.worker.goalId);
      return caller.kind === "lead" ? publicTree(tree) : publicWorkerGoal(tree, caller.worker.id);
    }
    if (name === "start_goal") {
      if (isExtensionTaskControlled(this.#store, caller.session.id)) throw new CollaborationToolError("NOT_AUTHORIZED", "Plugin task teams must start through their approved task API.");
      if (caller.kind !== "lead") throw new CollaborationToolError("NOT_AUTHORIZED", "A worker cannot lead a nested Goal.");
      assertKeys(input, ["title", "objective", "maximum_workers"]);
      const existing = this.#store.findActiveCollaborationGoalByLeadSession(caller.session.id);
      if (existing !== undefined) {
        throw new CollaborationToolError("GOAL_ALREADY_ACTIVE", "The current task already leads an active Goal.");
      }
      const maximumWorkers = optionalInteger(input["maximum_workers"], "maximum_workers", 1, 128);
      return publicTree(this.#manager.createGoal({
        operationId: operationId(context, name),
        leadSessionId: caller.session.id,
        expectedSessionGeneration: caller.session.binding.generation,
        title: requiredText(input, "title", 256),
        objective: requiredText(input, "objective", 32_000, true),
        ...(maximumWorkers === undefined ? {} : { maximumWorkers })
      }));
    }
    if (name === "read_lead_history" || name === "read_lead" || name === "lead_status" || name === "get_lead_queue_status") {
      const { worker, session } = requireWorker(caller);
      assertKeys(input, name === "read_lead_history" ? ["worker_id", "limit", "order", "from_ms", "cursor"]
        : name === "get_lead_queue_status" ? ["worker_id", "from_position"] : ["worker_id"]);
      if (requiredId(input, "worker_id") !== worker.id) {
        throw new CollaborationToolError("NOT_AUTHORIZED", "Only the calling Worker's own Lead is available.");
      }
      context.assertCurrent?.();
      const lead = this.#manager.leadForWorkerRead(worker.id, session.id);
      if (name === "get_lead_queue_status") {
        const fromPosition = optionalInteger(input["from_position"], "from_position", 0, Number.MAX_SAFE_INTEGER) ?? 0;
        return this.#reportQueue(worker, session.id, lead.sessionId, fromPosition);
      }
      return this.readBoundLead(name, input, worker.id, lead.sessionId, lead.active);
    }
    const lead = requireLead(caller);
    const assertCaller = () => {
      signal?.throwIfAborted(); context.assertCurrent?.();
      if (nativeAttachments) { context.assertNativeRoot?.(); context.nativeRootQueueInput?.assertCurrent(); }
    };
    if (name === "list_worker_partners") {
      assertKeys(input, []);
      this.#partnerOwner(context)();
      return { partners: (this.#manager.partners?.list(lead.session.id, lead.session.binding.generation) ?? []).map(publicPartner) };
    }
    if (name === "create_worker") {
      return this.#createWorker(input, lead, operationId(context, name), context, signal, nativeAttachments);
    }
    if (name === "create_workers") {
      assertKeys(input, ["workers"]);
      const values = input["workers"];
      if (!Array.isArray(values) || values.length < 2 || values.length > 20) {
        throw new CollaborationToolError("INVALID_ARGS", "workers must contain between 2 and 20 worker specifications.");
      }
      const specifications = values.map((value, index) => {
        if (!isRecord(value)) {
          throw new CollaborationToolError("INVALID_ARGS", `workers[${index}] must be an object.`);
        }
        validateWorkerSpecInput(value, nativeAttachments);
        if (value["partner"] !== undefined) this.#partnerOwner(context)();
        return value;
      });
      const labels = specifications.map((value) => requiredText(value, "label", 64).toLocaleLowerCase("en-US"));
      if (new Set(labels).size !== labels.length) {
        throw new CollaborationToolError("INVALID_ARGS", "Worker labels must be unique within one batch.");
      }
      const results: unknown[] = [];
      const batchOperationId = operationId(context, name);
      for (let index = 0; index < specifications.length; index += 1) {
        assertCaller();
        const value = specifications[index]!;
        try {
          const result = await this.#createWorker(value, lead, `${batchOperationId}:${index}`, context, signal, nativeAttachments);
          results.push({ index, ok: true, ...result });
        } catch (error) {
          const mapped = toolError(error);
          results.push({ index, ok: false, error_code: mapped.code, message: mapped.message });
          if (mapped.code === "WORKER_HARD_LIMIT_REACHED") {
            for (let skipped = index + 1; skipped < specifications.length; skipped += 1) {
              results.push({
                index: skipped,
                ok: false,
                skipped: true,
                error_code: mapped.code,
                message: "The batch stopped after reaching the machine worker hard limit."
              });
            }
            break;
          }
        }
      }
      assertCaller();
      return {
        request_count: specifications.length,
        attempted_count: results.filter((item) => isRecord(item) && item["skipped"] !== true).length,
        dispatched_count: results.filter((item) => isRecord(item) && item["ok"] === true).length,
        skipped_count: results.filter((item) => isRecord(item) && item["skipped"] === true).length,
        results
      };
    }
    if (name === "update_worker") {
      assertKeys(input, ["worker_id", "expected_revision", "label", "role", "assignment"]);
      const label = optionalText(input["label"], "label", 64);
      const role = optionalText(input["role"], "role", 128);
      const assignment = optionalText(input["assignment"], "assignment", 32_000, true);
      const result = this.#manager.updateWorker({
        operationId: operationId(context, name),
        workerId: requiredId(input, "worker_id"),
        callerLeadSessionId: lead.session.id,
        expectedRevision: requiredRevision(input, "expected_revision"),
        ...(label === undefined ? {} : { label }),
        ...(role === undefined ? {} : { role }),
        ...(assignment === undefined ? {} : { assignment })
      });
      return publicWorkerResult(result);
    }
    if (name === "set_worker_runtime") {
      assertKeys(input, ["worker_id", "backend_id", "provider_device_id", "provider_id", "model", "model_group", "effort", "fast", "expected_generation"]);
      const workerRef = requiredId(input, "worker_id");
      const backendId = optionalId(input["backend_id"], "backend_id");
      const providerDeviceId = optionalText(input["provider_device_id"], "provider_device_id", 128)?.trim();
      if (providerDeviceId !== undefined && !/^[A-Za-z0-9_.:-]+$/u.test(providerDeviceId)) {
        throw new CollaborationToolError("INVALID_ARGS", "Choose a listed provider_device_id.");
      }
      const providerValue = input["provider_id"];
      const providerId = providerValue === null
        ? null
        : optionalText(providerValue, "provider_id", 256)?.trim();
      const modelId = optionalText(input["model"], "model", 256)?.trim();
      const modelGroup = optionalText(input["model_group"], "model_group", 96)?.trim();
      const effort = optionalEnum(input["effort"], "effort", MODEL_REASONING_EFFORTS);
      const fastRaw = input["fast"];
      let fastMode: boolean | "ultrafast" | undefined;
      if (fastRaw !== undefined) {
        if (typeof fastRaw === "boolean" || fastRaw === "ultrafast") fastMode = fastRaw;
        else throw new CollaborationToolError("INVALID_ARGS", "fast must be a boolean or 'ultrafast'.");
      }
      const expectedGeneration = optionalInteger(input["expected_generation"], "expected_generation", 0, Number.MAX_SAFE_INTEGER);
      const outcome = await this.#manager.setWorkerRuntime({
        goalId: lead.goalId,
        workerRef,
        callerLeadSessionId: lead.session.id,
        captureController: () => {
          assertCaller();
          if (!this.#ownerInput || !context.localProductScope || !context.inputQueueItem || !context.assertCurrent || !context.assertNativeRoot) {
            throw new AuthorizationError("Selecting a model computer requires the local Lead owner's input.");
          }
          context.assertNativeRoot();
          const owner = this.#ownerInput.captureOwnerInputConnection(lead.session.id, context.inputQueueItem);
          return { deviceId: owner.connection.deviceId, assertCurrent: () => {
            context.assertNativeRoot!();
            owner.assertCurrent();
            const current = this.#store.getSession(lead.session.id);
            if (owner.planMode || current.descriptor.planMode || current.descriptor.permissionMode !== lead.session.permissionMode
              || !this.#ownerInput!.isOwnerModelLead(current)) {
              throw new AuthorizationError("The original Lead no longer owns this model selection.");
            }
          } };
        },
        ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
        patch: {
          ...(backendId === undefined ? {} : { backendId }),
          ...(providerDeviceId === undefined ? {} : { providerDeviceId }),
          ...(providerId === undefined ? {} : { providerId }),
          ...(modelId === undefined ? {} : { modelId }),
          ...(modelGroup === undefined ? {} : { modelGroup }),
          ...(effort === undefined ? {} : { effort }),
          ...(fastMode === undefined ? {} : { fastMode })
        },
        ...(signal === undefined ? {} : { signal })
      }, assertCaller);
      assertCaller();
      const { result } = outcome;
      const effectiveBoundary = result.effectiveBoundary ?? (result.status === "deferred" ? "next_turn" : "immediate");
      const formatProfile = (profile: { readonly backendId: string; readonly providerId: string; readonly modelId: string; readonly effort?: string; readonly fastMode: boolean | "ultrafast" }) => ({
        backend_id: profile.backendId,
        provider_device_id: this.#manager.workerModelDevice(profile.backendId),
        provider_id: profile.providerId,
        model: profile.modelId,
        effort: profile.effort ?? null,
        fast: profile.fastMode
      });
      return {
        worker_id: outcome.workerId,
        session_id: outcome.sessionId,
        ...(outcome.modelGroup === undefined ? {} : { model_group: outcome.modelGroup }),
        status: result.status,
        effective_boundary: effectiveBoundary,
        generation: result.generation,
        effective: result.effective === undefined ? null : formatProfile(result.effective),
        pending: result.pending === undefined ? null : {
          generation: result.pending.generation,
          source: result.pending.source,
          profile: formatProfile(result.pending.profile)
        },
        instruction: result.status === "deferred" && effectiveBoundary === "next_send"
          ? "Route staged. It takes effect when you next send_to_worker to this Worker."
          : result.status === "deferred"
            ? "Change accepted. It takes effect when the Worker finishes its current turn."
            : "Change applied."
      };
    }
    if (name === "focus_worker") {
      assertKeys(input, ["worker_id", "expected_revision"]);
      const workerId = optionalId(input["worker_id"], "worker_id");
      const revision = optionalRevision(input["expected_revision"], "expected_revision");
      if ((workerId === undefined) !== (revision === undefined)) {
        throw new CollaborationToolError("INVALID_ARGS", "worker_id and expected_revision must be supplied together.");
      }
      return publicTree(this.#manager.focusWorker({
        operationId: operationId(context, name),
        goalId: lead.goalId,
        callerLeadSessionId: lead.session.id,
        ...(workerId === undefined ? {} : { workerId, expectedWorkerRevision: revision })
      }));
    }
    if (name === "send_to_worker") return this.#sendToWorker(input, lead, context, signal, nativeAttachments);
    if (name === "interrupt_worker") {
      assertKeys(input, ["worker_id", "message"]);
      const worker = this.#ownedWorker(lead, requiredId(input, "worker_id"));
      const result = await this.#manager.interruptWorker({
        operationId: operationId(context, name),
        goalId: lead.goalId,
        workerId: worker.id,
        callerLeadSessionId: lead.session.id,
        expectedWorkerRevision: worker.revision,
        expectedSessionGeneration: requiredWorkerGeneration(worker),
        message: requiredText(input, "message", 32_000, true)
      }, assertCaller);
      return {
        ...workerDispatchReceipt(result, worker),
        stop_outcome: result.stopOutcome
      };
    }
    if (name === "release_queue_hold") {
      assertKeys(input, ["queued_message_id"]);
      const selected = optionalId(input["queued_message_id"], "queued_message_id");
      return this.#manager.releaseLeadQueueHold({ operationId: operationId(context, name), goalId: lead.goalId,
        leadId: lead.session.id, ...(selected && { queueItemId: selected }) }, assertCaller);
    }
    if (name === "get_worker_queue_status" || name === "move_queued_message" || name === "steer_queued_message" || name === "hold_queued_message") {
      const read = name === "get_worker_queue_status";
      assertKeys(input, read ? ["worker_id", "from_position"] : name === "move_queued_message" ? ["worker_id", "queued_message_id", "position"] : ["worker_id", "queued_message_id"]);
      const workerRef = optionalId(input["worker_id"], "worker_id");
      context.assertCurrent?.();
      const remote = workerRef && pairedWorkers(this.#store, lead.goalId).find(({ worker }) => worker.workerId === workerRef || worker.sessionId === workerRef);
      if (read) {
        const from = optionalInteger(input["from_position"], "from_position", 0, Number.MAX_SAFE_INTEGER) ?? 0;
        if (remote) throw new CollaborationToolError("NATIVE_LEAD_REQUIRED", "Call get_paired_worker_queue_status directly from the original native Lead turn.");
        return this.#manager.leadQueueStatus(lead.goalId, lead.session.id, workerRef, from);
      }
      if (remote) throw new CollaborationToolError("QUEUED_MESSAGE_NOT_FOUND", "This execution device does not expose a waiting queue.");
      const selection = { operationId: operationId(context, name), goalId: lead.goalId, leadId: lead.session.id,
        ...(workerRef && { workerRef }), queueItemId: requiredId(input, "queued_message_id") };
      if (name === "hold_queued_message") return this.#manager.holdLeadQueueMessage(selection, assertCaller);
      if (name === "steer_queued_message") return this.#manager.steerLeadQueueMessage(selection, assertCaller);
      const position = optionalInteger(input["position"], "position", 0, Number.MAX_SAFE_INTEGER);
      if (position === undefined) throw new CollaborationToolError("INVALID_ARGS", "position is required.");
      return this.#manager.moveLeadQueueMessage({ ...selection, position });
    }
    if (name === "get_worker_queue") {
      assertKeys(input, ["worker_id"]);
      const worker = this.#ownedWorker(lead, requiredId(input, "worker_id"));
      const tree = this.#manager.getTree(lead.goalId);
      return {
        worker: publicWorker(this.#manager.projectWorker(worker)),
        queue: tree.queue.filter((entry) => entry.dispatch.workerId === worker.id)
          .map((entry) => publicDispatch(entry.dispatch, tree, entry.queueItem))
      };
    }
    if (name === "update_queued_message") {
      assertKeys(input, ["dispatch_id", "expected_dispatch_revision", "expected_queue_revision", "message"]);
      const result = this.#manager.editDispatch({
        operationId: operationId(context, name),
        dispatchId: requiredId(input, "dispatch_id"),
        callerLeadSessionId: lead.session.id,
        expectedDispatchRevision: requiredRevision(input, "expected_dispatch_revision"),
        expectedQueueRevision: requiredRevision(input, "expected_queue_revision"),
        message: requiredText(input, "message", 32_000, true)
      });
      return { tree: publicTree(result.tree), dispatch: publicDispatch(result.dispatch, result.tree) };
    }
    if (name === "cancel_queued_message") {
      assertKeys(input, ["dispatch_id", "expected_dispatch_revision", "expected_queue_revision"]);
      const result = this.#manager.cancelDispatch({
        operationId: operationId(context, name),
        dispatchId: requiredId(input, "dispatch_id"),
        callerLeadSessionId: lead.session.id,
        expectedDispatchRevision: requiredRevision(input, "expected_dispatch_revision"),
        expectedQueueRevision: requiredRevision(input, "expected_queue_revision")
      });
      return { tree: publicTree(result.tree), dispatch: publicDispatch(result.dispatch, result.tree) };
    }
    if (name === "merge_queued_messages") {
      assertKeys(input, ["worker_id", "dispatches"]);
      const worker = this.#ownedWorker(lead, requiredId(input, "worker_id"));
      const values = input["dispatches"];
      if (!Array.isArray(values) || values.length < 2 || values.length > 100) {
        throw new CollaborationToolError("INVALID_ARGS", "dispatches must contain between 2 and 100 entries.");
      }
      const dispatches = values.map((value, index) => {
        if (!isRecord(value)) {
          throw new CollaborationToolError("INVALID_ARGS", `dispatches[${index}] must be an object.`);
        }
        assertKeys(value, ["dispatch_id", "expected_dispatch_revision", "expected_queue_revision"]);
        return {
          dispatchId: requiredId(value, "dispatch_id"),
          expectedDispatchRevision: requiredRevision(value, "expected_dispatch_revision"),
          expectedQueueRevision: requiredRevision(value, "expected_queue_revision")
        };
      });
      const result = this.#manager.mergeDispatches({
        operationId: operationId(context, name),
        goalId: lead.goalId,
        workerId: worker.id,
        callerLeadSessionId: lead.session.id,
        dispatches
      });
      return { tree: publicTree(result.tree), dispatches: result.dispatches.map((item) => publicDispatch(item, result.tree)) };
    }
    if (name === "release_worker" || name === "wake_worker" || name === "stop_worker") {
      const keys = name === "stop_worker"
        ? ["worker_id", "expected_revision", "expected_session_generation"]
        : ["worker_id", "expected_revision", "expected_session_generation"];
      assertKeys(input, keys);
      const workerId = requiredId(input, "worker_id");
      this.#ownedWorker(lead, workerId);
      const base = {
        operationId: operationId(context, name),
        workerId,
        callerLeadSessionId: lead.session.id,
        expectedRevision: requiredRevision(input, "expected_revision")
      };
      const generation = optionalInteger(
        input["expected_session_generation"],
        "expected_session_generation",
        0,
        Number.MAX_SAFE_INTEGER
      );
      const result = name === "release_worker"
        ? await this.#manager.releaseWorker({ ...base, expectedSessionGeneration: requiredGeneration(generation) }, assertCaller)
        : name === "wake_worker"
          ? await this.#manager.wakeWorker({ ...base, expectedSessionGeneration: requiredGeneration(generation) }, assertCaller)
          : await this.#manager.stopWorker({
              ...base,
              ...(generation === undefined ? {} : { expectedSessionGeneration: generation })
            }, assertCaller);
      assertCaller();
      return publicWorkerResult(result);
    }
    if (name === "archive_worker") {
      assertKeys(input, ["worker_id", "expected_revision"]);
      const workerId = requiredId(input, "worker_id");
      this.#ownedWorker(lead, workerId);
      return publicWorkerResult(await this.#manager.archiveWorker({
        operationId: operationId(context, name),
        workerId,
        callerLeadSessionId: lead.session.id,
        expectedRevision: requiredRevision(input, "expected_revision")
      }, assertCaller));
    }
    if (name === "end_goal") {
      assertKeys(input, []);
      const tree = this.#manager.getTree(lead.goalId);
      return publicTree(await this.#manager.setGoalStatus({
        operationId: operationId(context, name),
        goalId: tree.goal.id,
        callerLeadSessionId: lead.session.id,
        expectedRevision: tree.goal.revision,
        status: "stopped",
        signal
      }, assertCaller));
    }
    throw new CollaborationToolError("UNKNOWN_TOOL", "The requested collaboration action is unavailable.");
  }

  async #sendToWorker(input: Readonly<Record<string, unknown>>, lead: Extract<Caller, { readonly kind: "lead" }>,
    context: BridgeToolCallContext, signal: AbortSignal | undefined, native: boolean) {
    assertKeys(input, native ? ["worker_id", "message", "delivery", "images"] : ["worker_id", "message", "delivery"]);
    const delivery = optionalEnum(input["delivery"], "delivery", ["queue", "steer"] as const);
    const worker = this.#ownedWorker(lead, requiredId(input, "worker_id"));
    const message = requiredText(input, "message", 32_000, true);
    const references = imageReferences(input["images"]);
    const images = references && this.#captureImages!(references, context, signal ?? new AbortController().signal);
    const assertCurrent = () => { signal?.throwIfAborted(); context.assertCurrent?.(); if (native) context.assertNativeRoot!(); };
    const result = await this.#manager.sendMessage({ operationId: operationId(context, "send_to_worker"), goalId: lead.goalId, workerId: worker.id,
      callerLeadSessionId: lead.session.id, expectedSessionGeneration: requiredWorkerGeneration(worker), message, delivery, assertCurrent,
      ...(images && { images }) });
    assertCurrent();
    const deliveryOutcome = delivery ? await this.#manager.assignmentDelivery(result.dispatch, assertCurrent) : undefined;
    assertCurrent();
    if (worker.sessionId) recordWorkerDispatch(this.#store, this.#ownerInput, context, {
      kind: "send", operationId: result.dispatch.operationId, goalId: lead.goalId, workerId: worker.id, workerSessionId: worker.sessionId
    });
    const queueDetails = deliveryOutcome === "steered"
      ? {}
      : this.#describeQueuedWorkerDispatch(lead.goalId, lead.session.id, worker.id, result.dispatch.queueItemId);
    return {
      ...workerDispatchReceipt(result, worker),
      ...queueDetails,
      ...(deliveryOutcome && { delivery: deliveryOutcome })
    };
  }

  #describeQueuedWorkerDispatch(
    goalId: string,
    leadSessionId: string,
    workerId: string,
    queuedMessageId: string | undefined
  ): Readonly<Record<string, unknown>> {
    if (!queuedMessageId) return {};
    try {
      const entries: Array<{
        readonly queued_message_id: string;
        readonly position: number;
        readonly source: string;
        readonly content: string;
        readonly consuming: boolean;
      }> = [];
      let from = 0;
      let queuedCount = 0;
      for (let page = 0; page < 20; page++) {
        const status = this.#manager.leadQueueStatus(goalId, leadSessionId, workerId, from);
        queuedCount = status.queued_count;
        entries.push(...status.queue);
        if (status.next_position === null || status.next_position <= from) break;
        from = status.next_position;
      }
      const own = entries.find((entry) => entry.queued_message_id === queuedMessageId);
      if (!own) return {};
      return {
        queue_position: own.position,
        queued_count: queuedCount,
        other_queued_messages: entries
          .filter((entry) => entry.source === "lead" && entry.queued_message_id !== queuedMessageId)
          .map((entry) => ({
            queued_message_id: entry.queued_message_id,
            position: entry.position,
            starts: queuePreview(entry.content),
            consuming: entry.consuming
          }))
      };
    } catch {
      return {};
    }
  }

  #partnerOwner(context: BridgeToolCallContext): () => void {
    if (!this.#ownerInput || !context.localProductScope || !context.inputQueueItem) {
      throw new AuthorizationError("Selecting a collaboration Partner requires a local task owner's input.");
    }
    return this.#ownerInput.captureOwnerInputConnection(context.sessionId, context.inputQueueItem).assertCurrent;
  }

  async #createWorker(
    input: Readonly<Record<string, unknown>>,
    lead: Extract<Caller, { readonly kind: "lead" }>,
    operationIdValue: string,
    context: BridgeToolCallContext,
    signal: AbortSignal | undefined,
    nativeAttachments: boolean
  ) {
    validateWorkerSpecInput(input, nativeAttachments);
    const partner = workerPartner(input);
    const assertPartnerOwner = partner && this.#partnerOwner(context);
    const currentGoal = this.#manager.getTree(lead.goalId).goal;
    const previous = this.#store.findOperation(operationIdValue);
    const original = previous?.kind === "create_collaboration_worker" && isRecord(previous.body) ? previous.body : undefined;
    const originalRevision = original?.["goalId"] === currentGoal.id && original["callerLeadSessionId"] === lead.session.id
      && typeof original["expectedGoalRevision"] === "string" && /^[1-9][0-9]*$/u.test(original["expectedGoalRevision"])
      ? BigInt(original["expectedGoalRevision"]) : undefined;
    const providerId = optionalId(input["provider_id"], "provider_id");
    const modelId = optionalId(input["model_id"], "model_id");
    const taskModelGroupId = optionalText(input["model_group"], "model_group", 96);
    const caller = this.#store.getSession(lead.session.id).descriptor;
    const inheritLead = !partner && taskModelGroupId === undefined;
    const inheritedProvider = inheritLead && providerId === undefined && caller.providerId !== undefined && caller.modelId !== undefined
      ? { providerId: caller.providerId, modelId: caller.modelId }
      : providerId === undefined ? {} : { providerId, modelId: modelId! };
    const permission = optionalEnum(
      input["permission_mode"],
      "permission_mode",
      ["ask", "acceptEdits", "auto", "bypassPermissions"] as const
    );
    const parentWorkerId = optionalId(input["parent_worker_id"], "parent_worker_id");
    const effort = optionalText(input["effort"], "effort", 64) ?? (inheritLead ? caller.effort : undefined);
    const workingDirectory = optionalText(input["working_directory"], "working_directory", 32768);
    const worktree = input["worktree"] === undefined ? undefined : requiredRecord(input, "worktree");
    const sourceRef = worktree ? optionalText(worktree["source_ref"], "worktree.source_ref", 1024) : undefined;
    const references = imageReferences(input["images"]);
    const images = references && this.#captureImages!(references, context, signal ?? new AbortController().signal);
    const creation = {
      operationId: operationIdValue,
      ...(context.inputQueueItem && { leadInput: context.inputQueueItem }),
      ...(partner && { partner, ...(input["fast_mode"] === undefined && { inheritPartnerSpeed: true as const }) }),
      ...(signal === undefined ? {} : { signal }),
      goalId: lead.goalId,
      callerLeadSessionId: lead.session.id,
      expectedGoalRevision: originalRevision ?? currentGoal.revision,
      ...(parentWorkerId === undefined ? {} : { parentWorkerId }),
      label: requiredText(input, "label", 64),
      role: requiredText(input, "role", 128),
      assignment: optionalText(input["assignment"], "assignment", 32_000, true) ?? "",
      ...(taskModelGroupId === undefined ? {} : { taskModelGroupId }),
      ...(images && { images }),
      ...(workingDirectory === undefined && worktree === undefined ? {} : { workspace: {
        ...(workingDirectory === undefined ? {} : { workingDirectory }), createWorktree: worktree !== undefined,
        ...(sourceRef === undefined ? {} : { sourceRef })
      } }),
      route: {
        targetId: optionalId(input["target_id"], "target_id") ?? caller.targetId,
        ...inheritedProvider,
        ...(effort === undefined ? {} : { effort }),
        fastMode: optionalFastMode(input["fast_mode"]) ?? (inheritLead ? caller.fastMode : false),
        ...(permission === undefined ? {} : { permissionMode: permission as PermissionMode }),
        planMode: optionalBoolean(input["plan_mode"], "plan_mode") ?? caller.planMode
      }
    };
    const created = await this.#manager.createWorker(creation, () => {
      assertPartnerOwner?.();
      signal?.throwIfAborted(); context.assertCurrent?.();
      if (nativeAttachments) { context.assertNativeRoot?.(); context.nativeRootQueueInput?.assertCurrent(); }
    }, "lead-tool");
    const receipt = this.#manager.initialTaskReceipt(created.worker);
    if (created.worker.sessionId && !["unknown", "not_delivered"].includes(receipt.state)) {
      signal?.throwIfAborted(); context.assertCurrent?.();
      recordWorkerDispatch(this.#store, this.#ownerInput, context, { kind: "create", operationId: creation.operationId,
        goalId: lead.goalId, workerId: created.worker.id, workerSessionId: created.worker.sessionId });
    }
    return { ...publicWorkerResult(created), initial_task_state: receipt.state,
      ...(receipt.queueItemId === undefined ? {} : { queued_message_id: receipt.queueItemId }) };
  }

  async #workerReport(name: string, input: Readonly<Record<string, unknown>>, caller: Extract<Caller, { kind: "worker" }>, context: BridgeToolCallContext) {
    const { worker, session } = caller;
    if (requiredId(input, "worker_id") !== worker.id) throw new CollaborationToolError("NOT_AUTHORIZED", "Only the calling Worker's own reports are available.");
    const lead = this.#manager.leadForWorkerRead(worker.id, session.id);
    const identity = { goal_id: worker.goalId, worker_id: worker.id };
    const dispatchId = this.#reportDispatch(worker, context);
    const op = operationId(context, name);
    if (name === "send_to_lead") {
      assertKeys(input, ["worker_id", "message", "delivery"]);
      const delivery = input["delivery"];
      if (delivery !== undefined && delivery !== "queue" && delivery !== "steer") throw new CollaborationToolError("INVALID_ARGS", "Choose queue or steer for the report.");
      const report = this.#manager.sendWorkerReport({ operationId: op, workerId: worker.id, callerWorkerSessionId: session.id,
        expectedWorkerRevision: worker.revision, expectedWorkerSessionGeneration: requiredWorkerGeneration(worker),
        message: requiredText(input, "message", 32_000, true), delivery, ...(dispatchId ? { sourceDispatchId: dispatchId } : {}) });
      return { ...identity, queued_message_id: report.queueItemId, ...(delivery && {
        delivery: await this.#manager.workerReportDelivery(worker.id, session.id, report.queueItemId)
      }) };
    }
    const action = name === "merge_queued_reports" ? "merge" : name === "update_queued_report" ? "update" : "cancel";
    assertKeys(input, ["worker_id", action === "merge" ? "queued_message_ids" : "queued_message_id", ...(action === "cancel" ? [] : ["message"])]);
    const values = input["queued_message_ids"];
    if (action === "merge" && (!Array.isArray(values) || values.length < 2)) {
      throw new CollaborationToolError("INVALID_ARGS", "Provide at least two report IDs in Lead queue order.");
    }
    const ids = action === "merge" && Array.isArray(values) ? values.map(value => requiredId({ id: value }, "id")) : [requiredId(input, "queued_message_id")];
    let result: { queueItemId: string };
    try {
      result = this.#store.changeWorkerReport({ action, ids, goalId: worker.goalId, workerId: worker.id, workerSessionId: session.id,
        leadSessionId: lead.sessionId, operationId: op, ...(dispatchId ? { dispatchId } : {}),
        ...(action === "cancel" ? {} : { message: requiredText(input, "message", 32_000, true) }) });
    } catch (error) {
      if (action === "merge" && error instanceof StoreError && error.name === "QUEUE_CHANGED") {
        throw new CollaborationToolError(error.name, error.message, this.#reportQueue(worker, session.id, lead.sessionId, 0));
      }
      throw error;
    }
    return { ...identity, queued_message_id: result.queueItemId,
      ...(action === "merge" ? { merged_count: ids.length, ...this.#reportQueue(worker, session.id, lead.sessionId, 0) } : {}) };
  }

  #reportDispatch(worker: CollaborationWorkerRecord, context: BridgeToolCallContext): string | undefined {
    context.nativeRootQueueInput?.assertCurrent();
    const capture = context.inputQueueItem;
    const queueId = context.nativeRootQueueInput?.queueItemId ?? capture?.id;
    if (!queueId) {
      if (this.#store.countQueueItems({ sessionId: context.sessionId, states: ["dispatching", "backend_accepted"] })) {
        throw new CollaborationToolError("STALE_SCOPE", "The native Worker turn has no unique input.");
      }
      return undefined;
    }
    const item = this.#store.getQueueItem(queueId);
    const run = this.#store.getRun(item.runId).descriptor;
    if (item.sessionId !== context.sessionId || !item.attemptId || run.activeAttemptId !== item.attemptId
      || (item.state !== "dispatching" && item.state !== "backend_accepted")
      || (capture && (capture.id !== item.id || capture.attemptId !== item.attemptId || capture.runId !== run.id))) {
      throw new CollaborationToolError("STALE_SCOPE", "The original native Worker turn has ended.");
    }
    const assignment = this.#store.findCollaborationDispatchByQueueItem(item.id);
    if (!assignment) return undefined;
    if (assignment.workerId !== worker.id || assignment.goalId !== worker.goalId || run.source !== "system") {
      throw new CollaborationToolError("NOT_AUTHORIZED", "The current assignment belongs to another Worker.");
    }
    return assignment.id;
  }

  #reportQueue(worker: CollaborationWorkerRecord, workerSessionId: string, leadSessionId: string, fromPosition: number) {
    const queue = this.#store.readWorkerReportQueue({ leadSessionId, workerSessionId, goalId: worker.goalId, workerId: worker.id, fromPosition });
    const control = this.#store.getQueueControl(leadSessionId);
    const working = this.#store.listRuns({ sessionId: leadSessionId, states: ["running", "waiting", "retrying", "dispatch_unknown"], limit: 1 }).length > 0;
    const reports = [];
    let bytes = 0;
    for (const row of queue.reports.slice(0, 50)) {
      const item = { queued_message_id: row.id, position: row.position, content: redactSecrets(row.content), consuming: row.consuming };
      const size = Buffer.byteLength(JSON.stringify(item));
      if (reports.length && bytes + size > 48_000) break;
      reports.push(item);
      bytes += size;
    }
    return { worker_id: worker.id, lead_session_id: leadSessionId, lead_is_working: working,
      will_queue: working || control.paused || control.interactionLocked || queue.count > 0,
      queue_paused: control.paused, lead_queued_count: queue.count, your_queued_reports: reports,
      next_position: queue.reports[reports.length]?.position ?? null };
  }

  readBoundLead(name: string, input: Readonly<Record<string, unknown>>, workerId: string, sessionId: string, active: boolean) {
    assertKeys(input, name === "read_lead_history" ? ["worker_id", "limit", "order", "from_ms", "cursor"] : ["worker_id"]);
    const identity = { worker_id: workerId, lead_session_id: sessionId };
    if (name === "read_lead_history") return { ...identity, ...this.#leadHistory(sessionId, input) };
    if (name !== "read_lead" && name !== "lead_status") throw new CollaborationToolError("UNKNOWN_TOOL", "Invalid Lead read.");
    const session = this.#store.getSession(sessionId).descriptor, generation = session.binding.generation;
    const run = this.#store.findLatestRunForSessionGeneration(sessionId, generation)?.descriptor;
    const event = this.#store.listEvents({ sessionId, order: "desc", limit: 1 })[0];
    const status = { ...identity, status: run?.state ?? "idle", session_status: active ? "active" : "not_running",
      idle_ms: Math.max(0, Date.now() - (event?.generation === generation ? event.emittedAt : session.updatedAt)) };
    return name === "lead_status" ? status : { ...status, result: run ? this.#leadOutput(run) : "" };
  }

  #leadOutput(run: RunDescriptor): string {
    if (!run.activeAttemptId) return "";
    const item = this.#store.findQueueItemByRunId(run.sessionId, run.id);
    const operation = item ? this.#store.findOperation(item.operationId) : undefined;
    if (operation?.kind === "service_send_input" && isRecord(operation.body) && operation.body["partnerPrivateOrigin"]) return "";
    const includeDeltas = run.state === "running" || run.state === "waiting" || run.state === "retrying";
    const chunks: string[] = [];
    let length = 0;
    let beforeCursor: bigint | undefined;
    capture: while (length < 8192) {
      const events = this.#store.listVisibleSessionConversation(run.sessionId, {
        order: "desc", limit: includeDeltas ? 100 : 1,
        assistantAttempt: { runId: run.id, attemptId: run.activeAttemptId, includeDeltas,
          ...(beforeCursor === undefined ? {} : { beforeCursor }) }
      });
      for (const event of events) {
        if (event.payload.type === "message_complete") {
          if (!chunks.length) return sessionReferenceMessage(event)?.content ?? "";
          break capture;
        }
        if (event.payload.type === "text_delta") {
          chunks.push(event.payload.delta);
          length += event.payload.delta.length;
          if (length >= 8192) break;
        }
      }
      if (events.length < 100) break;
      beforeCursor = events[events.length - 1]!.globalCursor;
    }
    return redactSecrets(chunks.reverse().join("")).slice(-8192);
  }

  #leadHistory(sessionId: string, input: Readonly<Record<string, unknown>>) {
    const limit = optionalInteger(input["limit"], "limit", 1, 200) ?? 100;
    const order = optionalEnum(input["order"], "order", ["asc", "desc"] as const) ?? "asc";
    const fromMs = optionalInteger(input["from_ms"], "from_ms", 0, Number.MAX_SAFE_INTEGER);
    let cursor: { emittedAt: number; id: string } | undefined;
    if (input["cursor"] !== undefined) {
      const value = requiredRecord(input, "cursor");
      assertKeys(value, ["id", "created_at_ms"]);
      const emittedAt = optionalInteger(value["created_at_ms"], "created_at_ms", 0, Number.MAX_SAFE_INTEGER);
      if (emittedAt === undefined) throw new CollaborationToolError("INVALID_ARGS", "The history cursor requires a timestamp.");
      cursor = { emittedAt, id: requiredText(value, "id", 4096) };
    }
    const rows = this.#store.listVisibleSessionConversation(sessionId, {
      order, limit: limit + 1, ...(fromMs === undefined ? {} : { fromMs }), ...(cursor ? { cursor } : {})
    });
    const messages = [];
    let consumed = 0;
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      const message = sessionReferenceMessage(row, 4096);
      if (message) {
        const item = { id: row.id, created_at_ms: row.emittedAt, ...message };
        const size = Buffer.byteLength(JSON.stringify(item));
        if (bytes + size > 48_000) break;
        bytes += size;
        messages.push(item);
      }
      consumed++;
    }
    const last = rows[consumed - 1];
    const hasMore = consumed < rows.length;
    return { order, messages, has_more: hasMore, next_cursor: hasMore && last ? { created_at_ms: last.emittedAt, id: last.id } : null };
  }

  #requireSession(context: BridgeToolCallContext, incoming?: IncomingPairedWorker): SessionDescriptor {
    const session = this.#store.getSession(context.sessionId).descriptor;
    const target = this.#store.getTarget(context.targetId).descriptor;
    if (!target.trusted) throw new CollaborationToolError("UNTRUSTED_TARGET", "Collaboration tools require a trusted Target.");
    if (session.targetId !== target.id || session.binding.generation !== context.generation || session.archived || session.deletedAt !== undefined) {
      throw new CollaborationToolError("STALE_SCOPE", "The collaboration Tool scope is stale or unavailable.");
    }
    if (incoming?.relocatedRuntime && this.#paired) this.#paired.assertExecution(incoming);
    else if (!this.#manager.ownsRuntimeRoute(session)) throw new CollaborationToolError("STALE_SCOPE", "The collaboration Tool scope is stale or unavailable.");
    return session;
  }

  #callerForStart(session: SessionDescriptor): Caller {
    const worker = this.#store.findCollaborationWorkerBySession(session.id);
    if (worker !== undefined) return { kind: "worker", session, worker };
    const goal = this.#store.findActiveCollaborationGoalByLeadSession(session.id);
    return { kind: "lead", session, goalId: goal?.id ?? "" };
  }

  #requireCollaborationCaller(session: SessionDescriptor): Caller {
    const worker = this.#store.findCollaborationWorkerBySession(session.id);
    if (worker !== undefined) {
      if (worker.sessionGeneration !== session.binding.generation || worker.status === "archived") {
        throw new CollaborationToolError("STALE_SCOPE", "The worker collaboration identity is stale.");
      }
      return { kind: "worker", session, worker };
    }
    const goal = this.#store.findActiveCollaborationGoalByLeadSession(session.id);
    if (goal === undefined || goal.sessionGeneration !== session.binding.generation) {
      throw new CollaborationToolError("GOAL_NOT_ACTIVE", "The current task has no active collaboration Goal.");
    }
    return { kind: "lead", session, goalId: goal.id };
  }

  #callerKind(session: SessionDescriptor): "lead" | "worker" | undefined {
    if (this.#store.findCollaborationWorkerBySession(session.id) !== undefined) return "worker";
    if (this.#store.findActiveCollaborationGoalByLeadSession(session.id) !== undefined) return "lead";
    return undefined;
  }

  #ownedWorker(lead: Extract<Caller, { readonly kind: "lead" }>, workerId: string): CollaborationWorkerRecord {
    const worker = this.#store.getCollaborationWorker(workerId);
    if (worker.goalId !== lead.goalId) {
      throw new AuthorizationError("The collaboration worker belongs to another Goal.");
    }
    return worker;
  }
}

function publicWorkerResult(result: {
  readonly tree: CollaborationGoalTreeView;
  readonly worker: CollaborationWorkerRecord;
}): Readonly<Record<string, unknown>> {
  return { tree: publicTree(result.tree), worker: publicWorker(result.tree.workers.find(worker => worker.id === result.worker.id) ?? result.worker) };
}

function publicPartner(partner: NonNullable<CollaborationWorkerProjection["partner"]>) {
  return { id: partner.id, profile_version: partner.profileVersion, display_name: partner.displayName };
}

function publicTree(tree: CollaborationGoalTreeView): Readonly<Record<string, unknown>> {
  return {
    goal: {
      id: tree.goal.id,
      revision: tree.goal.revision.toString(10),
      lead_id: tree.goal.leadId,
      lead_session_id: tree.goal.leadSessionId,
      ...(tree.goal.leadPartner && { lead_partner: publicPartner(tree.goal.leadPartner) }),
      title: tree.goal.title,
      objective: tree.goal.objective,
      status: tree.goal.status,
      maximum_workers: tree.goal.maximumWorkers ?? null,
      created_at: tree.goal.createdAt,
      updated_at: tree.goal.updatedAt
    },
    workers: tree.workers.map(publicWorker),
    paired_workers: (tree.pairedWorkers ?? []).map(worker => ({ worker_id: worker.workerId, revision: worker.revision?.value.toString(),
      label: worker.label, role: worker.role, state: worker.state, device: worker.deviceName, session_id: worker.sessionId || null,
      ...(worker.openingRejected ? { opening_rejected: true } : {}) })),
    focused_worker_id: tree.focusedWorkerId ?? null,
    queue: tree.queue.map((entry) => publicDispatch(entry.dispatch, tree, entry.queueItem))
  };
}

function publicWorkerGoal(tree: CollaborationGoalTreeView, workerId: string): Readonly<Record<string, unknown>> {
  const worker = tree.workers.find((candidate) => candidate.id === workerId);
  if (worker === undefined) throw new CollaborationToolError("STALE_SCOPE", "The worker is no longer part of its Goal.");
  return {
    goal: {
      id: tree.goal.id,
      title: tree.goal.title,
      objective: tree.goal.objective,
      status: tree.goal.status
    },
    worker: publicWorker(worker)
  };
}

function publicWorker(worker: CollaborationWorkerProjection): Readonly<Record<string, unknown>> {
  return {
    id: worker.id,
    revision: worker.revision.toString(10),
    goal_id: worker.goalId,
    parent_worker_id: worker.parentWorkerId ?? null,
    ...(worker.partner && { partner: publicPartner(worker.partner) }),
    session_id: worker.sessionId ?? null,
    session_generation: worker.sessionGeneration ?? null,
    label: worker.label,
    role: worker.role,
    assignment: worker.assignment,
    status: worker.status,
    focused: worker.focused,
    runtime_released: worker.runtimeReleased,
    soft_limit_warning: worker.softLimitWarning,
    ...(worker.workspace === undefined ? {} : { working_directory: worker.workspace.workingDirectory,
      worktree: worker.workspace.worktreePath ? { path: worker.workspace.worktreePath, source_ref: worker.workspace.sourceRef ?? null, source_kind: worker.workspace.sourceKind ?? null } : null }),
    route: {
      backend_id: worker.backendId,
      target_id: worker.targetId,
      ...(worker.taskModelGroupId === undefined ? {} : { model_group: worker.taskModelGroupId }),
      provider_id: worker.providerId ?? null,
      model_id: worker.modelId ?? null,
      effort: worker.effort ?? null,
      fast_mode: worker.fastMode,
      permission_mode: worker.permissionMode,
      plan_mode: worker.planMode
    }
  };
}

function queuePreview(text: string, maxLength = 120): string {
  const line = text.replace(/\s+/gu, " ").trim();
  if (line.length <= maxLength) return line;
  let cut = line.slice(0, Math.max(0, maxLength - 1));
  if (/[\uD800-\uDBFF]$/u.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

function workerDispatchReceipt(
  result: { readonly tree: CollaborationGoalTreeView; readonly dispatch: CollaborationDispatchRecord },
  worker: CollaborationWorkerRecord
) {
  return {
    worker_id: worker.id,
    worker_session_id: worker.sessionId,
    worker_label: worker.label,
    worker_role: worker.role,
    ...(result.dispatch.queueItemId && { queued_message_id: result.dispatch.queueItemId }),
    tree: publicTree(result.tree),
    dispatch: publicDispatch(result.dispatch, result.tree)
  };
}

function publicDispatch(
  dispatch: CollaborationDispatchRecord,
  tree: CollaborationGoalTreeView,
  queueItem = tree.queue.find((entry) => entry.dispatch.id === dispatch.id)?.queueItem
): Readonly<Record<string, unknown>> {
  return {
    id: dispatch.id,
    revision: dispatch.revision.toString(10),
    worker_id: dispatch.workerId,
    operation_id: dispatch.operationId,
    queue_item_id: dispatch.queueItemId ?? null,
    message: dispatch.message,
    status: dispatch.status,
    merged_into_dispatch_id: dispatch.mergedIntoDispatchId ?? null,
    queue: queueItem === undefined ? null : {
      id: queueItem.id,
      revision: queueItem.revision.toString(10),
      state: queueItem.state,
      created_at: queueItem.createdAt,
      updated_at: queueItem.updatedAt
    }
  };
}

function nestedTool(
  name: string,
  description: string,
  role: CollaborationToolRole,
  readOnly: boolean,
  inputSchema: Readonly<Record<string, unknown>>
): CollaborationNestedTool {
  return Object.freeze({ name, description, role, readOnly, inputSchema });
}

function tool(
  name: string,
  description: string,
  inputSchema: Readonly<Record<string, unknown>>,
  requiresPermission: boolean
): McpToolDescriptor {
  return Object.freeze({
    serverId: COLLABORATION_GOAL_TOOL_PROVIDER_ID,
    name,
    description,
    inputSchema,
    requiresPermission
  });
}

function objectSchema(
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[] = []
): Readonly<Record<string, unknown>> {
  return Object.freeze({ type: "object", properties, required, additionalProperties: false });
}

function operationId(context: BridgeToolCallContext, action: string): string {
  if (context.effectIdentity === undefined || !/^[a-f0-9]{64}$/u.test(context.effectIdentity)) {
    throw new CollaborationToolError("STALE_SCOPE", "The collaboration effect identity is unavailable.");
  }
  return `collaboration-tool:${action}:${context.effectIdentity}`;
}

function requireLead(caller: Caller): Extract<Caller, { readonly kind: "lead" }> {
  if (caller.kind !== "lead" || caller.goalId === "") {
    throw new CollaborationToolError("NOT_AUTHORIZED", "This collaboration action requires the active lead task.");
  }
  return caller;
}

function requireWorker(caller: Caller): Extract<Caller, { readonly kind: "worker" }> {
  if (caller.kind !== "worker") {
    throw new CollaborationToolError("NOT_AUTHORIZED", "This collaboration action requires a worker task.");
  }
  return caller;
}

function requiredWorkerGeneration(worker: CollaborationWorkerRecord): number {
  if (worker.sessionGeneration === undefined) {
    throw new CollaborationToolError("PRECONDITION_FAILED", "The collaboration worker has no bound Session generation.");
  }
  return worker.sessionGeneration;
}

function requiredGeneration(value: number | undefined): number {
  if (value === undefined) {
    throw new CollaborationToolError("INVALID_ARGS", "expected_session_generation is required.");
  }
  return value;
}

function imageReferences(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 8
    || value.some(reference => typeof reference !== "string" || !reference || reference.length > 4096
      || reference !== reference.trim() || /[\0-\x1f\x7f]/u.test(reference))) {
    throw new CollaborationToolError("INVALID_ARGS", "Provide between one and eight exact image references.");
  }
  return value;
}

function workerPartner(input: Readonly<Record<string, unknown>>) {
  if (input["partner"] === undefined) return undefined;
  const value = requiredRecord(input, "partner");
  assertKeys(value, ["id", "profile_version"]);
  const profileVersion = optionalInteger(value["profile_version"], "partner.profile_version", 1, Number.MAX_SAFE_INTEGER);
  if (profileVersion === undefined) throw new CollaborationToolError("INVALID_ARGS", "Choose a version from list_worker_partners.");
  return { id: requiredId(value, "id"), profileVersion };
}

function validateWorkerSpecInput(input: Readonly<Record<string, unknown>>, nativeAttachments: boolean): void {
  assertKeys(input, [
    "label", "role", "assignment", "partner", "parent_worker_id", "target_id", "provider_id", "model_id", "model_group",
    "effort", "fast_mode", "permission_mode", "plan_mode", "working_directory", "worktree", ...(nativeAttachments ? ["images"] : [])
  ]);
  requiredText(input, "label", 64);
  workerPartner(input);
  requiredText(input, "role", 128);
  optionalText(input["assignment"], "assignment", 32_000, true);
  imageReferences(input["images"]);
  optionalId(input["parent_worker_id"], "parent_worker_id");
  optionalId(input["target_id"], "target_id");
  const providerId = optionalId(input["provider_id"], "provider_id");
  const modelId = optionalId(input["model_id"], "model_id");
  const groupId = optionalText(input["model_group"], "model_group", 96);
  if (groupId !== undefined && (providerId !== undefined || modelId !== undefined)) {
    throw new CollaborationToolError("INVALID_ARGS", "Choose either model_group or a concrete provider_id and model_id.");
  }
  if ((providerId === undefined) !== (modelId === undefined)) {
    throw new CollaborationToolError("INVALID_ARGS", "provider_id and model_id must be supplied together.");
  }
  optionalText(input["effort"], "effort", 64);
  optionalFastMode(input["fast_mode"]);
  optionalText(input["working_directory"], "working_directory", 32768);
  if (input["worktree"] !== undefined) {
    const worktree = requiredRecord(input, "worktree"); assertKeys(worktree, ["source_ref"]);
    optionalText(worktree["source_ref"], "worktree.source_ref", 1024);
  }
  optionalEnum(input["permission_mode"], "permission_mode", ["ask", "acceptEdits", "auto", "bypassPermissions"] as const);
  optionalBoolean(input["plan_mode"], "plan_mode");
}

function assertKeys(input: Readonly<Record<string, unknown>>, allowed: readonly string[]): void {
  const accepted = new Set(allowed);
  const unknown = Object.keys(input).filter((key) => !accepted.has(key));
  if (unknown.length > 0) {
    throw new CollaborationToolError("INVALID_ARGS", `Unknown collaboration arguments: ${unknown.join(", ")}.`);
  }
}

function requiredRecord(input: Readonly<Record<string, unknown>>, key: string): Readonly<Record<string, unknown>> {
  const value = input[key];
  if (!isRecord(value)) throw new CollaborationToolError("INVALID_ARGS", `${key} must be an object.`);
  return value;
}

function requiredId(input: Readonly<Record<string, unknown>>, key: string): string {
  const value = requiredText(input, key, 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value)) {
    throw new CollaborationToolError("INVALID_ARGS", `${key} is invalid.`);
  }
  return value;
}

function optionalId(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredId({ [field]: value }, field);
}

function requiredRevision(input: Readonly<Record<string, unknown>>, key: string): bigint {
  const value = input[key];
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/u.test(value)) {
    throw new CollaborationToolError("INVALID_ARGS", `${key} is invalid.`);
  }
  const revision = BigInt(value);
  if (revision > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CollaborationToolError("INVALID_ARGS", `${key} is outside the supported range.`);
  }
  return revision;
}

function optionalRevision(value: unknown, field: string): bigint | undefined {
  if (value === undefined) return undefined;
  return requiredRevision({ [field]: value }, field);
}

function requiredText(
  input: Readonly<Record<string, unknown>>,
  key: string,
  maximum: number,
  multiline = false
): string {
  const value = input[key];
  if (typeof value !== "string") throw new CollaborationToolError("INVALID_ARGS", `${key} must be text.`);
  const normalized = multiline ? value.replace(/\r\n?/gu, "\n").trim() : value.trim();
  const forbidden = multiline
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u
    : /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
  if (normalized === "" || normalized.length > maximum || forbidden.test(normalized)) {
    throw new CollaborationToolError("INVALID_ARGS", `${key} is invalid or exceeds its limit.`);
  }
  return normalized;
}

function optionalText(value: unknown, field: string, maximum: number, multiline = false): string | undefined {
  if (value === undefined) return undefined;
  return requiredText({ [field]: value }, field, maximum, multiline);
}

function optionalFastMode(value: unknown): boolean | "ultrafast" | undefined {
  if (value === "ultrafast") return value;
  return optionalBoolean(value, "fast_mode");
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new CollaborationToolError("INVALID_ARGS", `${field} must be boolean.`);
  return value;
}

function optionalInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new CollaborationToolError("INVALID_ARGS", `${field} is outside the supported range.`);
  }
  return value;
}

function optionalEnum<const T extends readonly string[]>(
  value: unknown,
  field: string,
  allowed: T
): T[number] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new CollaborationToolError("INVALID_ARGS", `${field} is invalid.`);
  }
  return value as T[number];
}

function success(data: unknown): McpCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: { data },
    isError: false
  };
}

function failure(error: unknown): McpCallResult {
  const mapped = toolError(error);
  return {
    content: [{ type: "text", text: mapped.message }],
    structuredContent: { errorCode: mapped.code, message: mapped.message, ...mapped.details },
    isError: true
  };
}

function toolError(error: unknown): CollaborationToolError {
  if (error instanceof CollaborationToolError) return error;
  if (error instanceof CollaborationGoalManagerError) {
    return new CollaborationToolError(error.code, error.message);
  }
  if (error instanceof StoreError) return new CollaborationToolError(error.name, error.message);
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return new CollaborationToolError(error.code, error.message);
  }
  return new CollaborationToolError("INTERNAL", "The collaboration action could not be completed.");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

class CollaborationToolError extends Error {
  constructor(readonly code: string, message: string, readonly details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "CollaborationToolError";
  }
}
