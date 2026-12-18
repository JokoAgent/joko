export interface RealtimeHandoffEvent {
  response_id?: string;
  call_id?: string;
  output_index?: number;
  name?: unknown;
  arguments?: unknown;
}

export const handoffTaskFunction = {
  name: "handoff_task",
  description: "Ask the attached task to do new work. The host attaches the original user utterance. Use steer only when the user asks to add the new instruction to the active turn.",
  parameters: { type: "object", properties: { supplement: { type: "string", description: "Optional background context." },
    delivery: { type: "string", enum: ["queue", "steer"], description: "Queue by default. Steer targets the active turn." } },
    required: ["supplement"], additionalProperties: false }
};

export const realtimeTaskControls = [
  { name: "get_chat_state", description: "Read recent messages, the active turn and pending user messages. Omit session_id for the attached task.",
    parameters: { type: "object", properties: {
      session_id: { type: "string", description: "A visible task ID from list_tasks." }, limit: { type: "integer", minimum: 1, maximum: 20 }
    }, additionalProperties: false } },
  { name: "stop_chat", description: "Stop the exact active turn after the user asks. Use the Run ID and revision from get_chat_state.",
    parameters: { type: "object", properties: { run_id: { type: "string" }, revision: { type: "string" } },
      required: ["run_id", "revision"], additionalProperties: false } },
  { name: "manage_queue", description: "Modify an existing queued message after the user asks. Use its ID and revision from get_chat_state.",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["promote", "move", "update", "cancel"] }, message_id: { type: "string" }, revision: { type: "string" },
      message: { type: "string", description: "Replacement text for update." },
      position: { type: "integer", description: "Zero-based destination within the displayed queue for move." }
    }, required: ["action", "message_id", "revision"], additionalProperties: false } }
];

const taskViews = ["all", "inbox", "working", "needs_attention", "snoozed"] as const;
type TaskView = (typeof taskViews)[number];
const listTasksFunction = { name: "list_tasks", description: "List visible tasks on the attached computer. Use the user's words for an optional title filter.",
  parameters: { type: "object", properties: {
    view: { type: "string", enum: taskViews }, query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 20 }
  }, additionalProperties: false } };
const openTaskFunction = { name: "open_task", description: "Open the exact visible task from list_tasks when the user asks to see it. The call stays attached to its original task.",
  parameters: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"], additionalProperties: false } };

export type RealtimeTaskControl =
  | { name: "list_tasks"; view: TaskView; query: string; limit: number }
  | { name: "open_task"; sessionId: string }
  | { name: "get_chat_state"; sessionId?: string; limit: number }
  | { name: "stop_chat"; id: string; revision: string }
  | { name: "manage_queue"; id: string; revision: string; action: "cancel" | "promote" }
  | { name: "manage_queue"; id: string; revision: string; action: "update"; text: string }
  | { name: "manage_queue"; id: string; revision: string; action: "move"; position: number };
type ToolResult = { status: "accepted" | "not_accepted"; state?: unknown };
export type RealtimeHandoffDelivery = "queue" | "steer";
export type RealtimeTaskControlHandler = (request: RealtimeTaskControl, inputId: string) => Promise<ToolResult>;

type Request = { key: string; wireId?: string; arguments: unknown; name: unknown; handled: boolean };
type Turn = { responseId: string; inputId?: string; ended: boolean; otherOutput: boolean; outputItemId?: string; request?: Request };

function parseRequest(request: Request, compact: boolean): RealtimeTaskControl | { name: "handoff_task"; delivery: RealtimeHandoffDelivery } | undefined {
  if (typeof request.arguments !== "string" || request.arguments.length > 50_000) return;
  const identity = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9._:-]{1,128}$/iu.test(value);
  try {
    const args = JSON.parse(request.arguments);
    if (!args || typeof args !== "object" || Array.isArray(args)) return;
    const count = Object.keys(args).length;
    if (request.name === "handoff_task" && Object.keys(args).every(key => key === "supplement" || key === "delivery")
      && typeof args.supplement === "string" && args.supplement.length <= 8000
      && (args.delivery === undefined || args.delivery === "queue" || args.delivery === "steer")) {
      return { name: "handoff_task", delivery: args.delivery ?? "queue" };
    }
    if (request.name === "get_chat_state" && Object.keys(args).every(key => key === "session_id" || key === "limit")
      && (args.session_id === undefined || !compact && identity(args.session_id))
      && (args.limit === undefined || Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 20)) {
      return { name: "get_chat_state", sessionId: args.session_id, limit: args.limit ?? 8 };
    }
    if (!compact && request.name === "list_tasks" && Object.keys(args).every(key => key === "view" || key === "query" || key === "limit")
      && (args.view === undefined || taskViews.includes(args.view))
      && (args.query === undefined || typeof args.query === "string" && args.query.length <= 256)
      && (args.limit === undefined || Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 20)) {
      return { name: "list_tasks", view: args.view ?? "all", query: args.query?.trim() ?? "", limit: args.limit ?? 10 };
    }
    if (!compact && request.name === "open_task" && count === 1 && identity(args.session_id)) return { name: "open_task", sessionId: args.session_id };
    const revision = args.revision;
    if (typeof revision !== "string" || !/^\d{1,20}$/u.test(revision)) return;
    if (request.name === "stop_chat" && count === 2 && identity(args.run_id)) return { name: "stop_chat", id: args.run_id, revision };
    if (request.name !== "manage_queue" || !identity(args.message_id)) return;
    const target = { name: "manage_queue" as const, id: args.message_id, revision };
    if (count === 3 && (args.action === "cancel" || args.action === "promote")) return { ...target, action: args.action };
    if (count === 4 && args.action === "update" && typeof args.message === "string" && args.message.trim() && args.message.length <= 32_000) {
      return { ...target, action: "update", text: args.message };
    }
    if (count === 4 && args.action === "move" && Number.isInteger(args.position) && args.position >= 0 && args.position < 20) {
      return { ...target, action: "move", position: args.position };
    }
  } catch { /* Invalid tool arguments have no task effect. */ }
}

/** Only an original committed and transcribed input may enter the existing task. GLM has no reliable result call ID. */
export class RealtimeTaskHandoffs {
  #turn?: Turn;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #seen = new Set<string>();
  readonly #continued = new Set<string>();
  constructor(readonly untagged: boolean,
    readonly inputState: (id: string) => "pending" | "ready" | "failed" | undefined,
    readonly dispatch: (id: string, delivery: RealtimeHandoffDelivery) => Promise<boolean>,
    readonly result: (wireId: string | undefined, outcome: ToolResult, continueInputId?: string) => void,
    readonly fail: () => void, readonly control?: RealtimeTaskControlHandler) {}

  get functions() {
    if (!this.control) return [handoffTaskFunction];
    return this.untagged
      ? [handoffTaskFunction, ...realtimeTaskControls]
      : [handoffTaskFunction, ...realtimeTaskControls, listTasksFunction, openTaskFunction];
  }

  get waiting(): boolean { return this.#turn?.request !== undefined; }

  begin(responseId: string, inputId?: string): void {
    this.clear();
    this.#turn = { responseId, inputId, ended: false, otherOutput: false };
  }

  receive(event: RealtimeHandoffEvent): void {
    const turn = this.#turn;
    if (!turn || turn.responseId !== event.response_id || turn.ended) return;
    if (this.untagged && event.output_index !== 0) throw new Error("realtime_unbound_tool");
    const wireId = event.call_id;
    if (wireId !== undefined && (typeof wireId !== "string" || !wireId || wireId.length > 256)) throw new Error("realtime_unbound_tool");
    if (!this.untagged && !wireId) return;
    const key = this.untagged ? JSON.stringify([turn.responseId, event.output_index]) : wireId!;
    const prior = turn.request;
    if (prior) {
      if (this.untagged && (prior.key !== key || prior.arguments !== event.arguments || prior.name !== event.name || prior.wireId !== wireId)) {
        throw new Error("realtime_ambiguous_tool");
      }
      return;
    }
    if (this.#seen.has(key)) return;
    if (this.#seen.size >= 2000) throw new Error("realtime_limit");
    this.#seen.add(key);
    turn.request = { key, wireId, arguments: event.arguments, name: event.name, handled: false };
    this.flush();
  }

  observeOutput(responseId: string, type: string, outputIndex: number | undefined, item: { type?: string; id?: string } | undefined): void {
    const turn = this.#turn;
    if (!this.untagged || !turn || turn.responseId !== responseId || turn.ended) return;
    if (type.startsWith("response.output_item.")) {
      if (item?.type !== "function_call" || (outputIndex !== undefined && outputIndex !== 0)
        || (turn.outputItemId && item.id && item.id !== turn.outputItemId)) turn.otherOutput = true;
      else if (item.id) turn.outputItemId = item.id;
    } else if (/^response\.(?:content_part|(?:output_)?(?:audio|audio_transcript|text))\./u.test(type)) {
      turn.otherOutput = true;
    }
  }

  done(responseId: string, completed: boolean, output?: unknown): void {
    const turn = this.#turn;
    if (turn?.responseId !== responseId) return;
    if (!completed || (this.untagged && turn.request && (turn.otherOutput || !this.#matchesOutput(turn.request, turn.outputItemId, output)))) {
      this.clear(); return;
    }
    turn.ended = true;
    this.flush();
  }

  #matchesOutput(request: Request, outputItemId: string | undefined, output: unknown): boolean {
    if (output === undefined) return true;
    if (!Array.isArray(output) || output.length !== 1) return false;
    const item = output[0] as { type?: unknown; status?: unknown; name?: unknown; arguments?: unknown; call_id?: unknown; id?: unknown } | null | undefined;
    return item?.type === "function_call" && (item.status === undefined || item.status === "completed")
      && (item.name === undefined || item.name === request.name) && (item.arguments === undefined || item.arguments === request.arguments)
      && (item.call_id === undefined || item.call_id === request.wireId) && (item.id === undefined || outputItemId === undefined || item.id === outputItemId);
  }

  flush(): void {
    const turn = this.#turn, request = turn?.request;
    if (!turn || !request || request.handled || this.untagged && !turn.ended) return;
    const id = turn.inputId, parsed = parseRequest(request, this.untagged);
    const state = id && parsed ? this.inputState(id) : undefined;
    if (state === "pending") {
      this.#timer ??= setTimeout(() => { turn.inputId = undefined; this.flush(); }, 15_000);
      return;
    }
    clearTimeout(this.#timer); this.#timer = undefined;
    request.handled = true;
    const deliver = async () => {
      let outcome: ToolResult = { status: "not_accepted" };
      if (state === "ready" && id && parsed) {
        if (parsed.name === "handoff_task") outcome = { status: await this.dispatch(id, parsed.delivery) ? "accepted" : "not_accepted" };
        else if (this.control) outcome = await this.control(parsed, id);
      }
      if (this.#turn !== turn) return;
      turn.request = undefined;
      const readKey = id && (parsed?.name === "get_chat_state" || parsed?.name === "list_tasks") ? JSON.stringify([id, parsed.name]) : undefined;
      const continueInput = readKey && outcome.status === "accepted" && !this.#continued.has(readKey) ? id : undefined;
      if (continueInput) this.#continued.add(readKey!);
      this.result(request.wireId, outcome, continueInput);
    };
    void deliver().catch(() => { if (this.#turn === turn) this.fail(); });
  }

  clear(): void { clearTimeout(this.#timer); this.#timer = undefined; this.#turn = undefined; }
}
