export interface RealtimeHandoffEvent {
  response_id?: string;
  call_id?: string;
  output_index?: number;
  name?: unknown;
  arguments?: unknown;
}

export const handoffTaskFunction = {
  name: "handoff_task",
  description: "Ask the existing task to do work requiring tools or to continue in the background. The host attaches the original user utterance.",
  parameters: { type: "object", properties: { supplement: { type: "string", description: "Optional background context." } },
    required: ["supplement"], additionalProperties: false }
};

type Request = { key: string; wireId?: string; arguments: unknown; name: unknown; handled: boolean };
type Turn = { responseId: string; inputId?: string; ended: boolean; request?: Request };

function validArguments(request: Request): boolean {
  if (request.name !== handoffTaskFunction.name || typeof request.arguments !== "string" || request.arguments.length > 50_000) return false;
  try {
    const args = JSON.parse(request.arguments);
    return args !== null && typeof args === "object" && Object.keys(args).length === 1 && typeof args.supplement === "string" && args.supplement.length <= 8000;
  } catch { return false; }
}

/** Only an original committed and transcribed input may enter the existing task. GLM has no reliable result call ID. */
export class RealtimeTaskHandoffs {
  #turn?: Turn;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #seen = new Set<string>();
  constructor(readonly untagged: boolean,
    readonly inputState: (id: string) => "pending" | "ready" | "failed" | undefined,
    readonly dispatch: (id: string) => Promise<boolean>,
    readonly result: (wireId: string | undefined, accepted: boolean) => void,
    readonly fail: () => void) {}

  get waiting(): boolean { return this.#turn?.request !== undefined; }

  begin(responseId: string, inputId?: string): void {
    this.clear();
    this.#turn = { responseId, inputId, ended: false };
  }

  receive(event: RealtimeHandoffEvent): void {
    const turn = this.#turn;
    if (!turn || turn.responseId !== event.response_id || turn.ended) return;
    if (this.untagged && (!Number.isSafeInteger(event.output_index) || event.output_index! < 0)) throw new Error("realtime_unbound_tool");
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

  done(responseId: string, completed: boolean): void {
    if (this.#turn?.responseId !== responseId) return;
    if (!completed) { this.clear(); return; }
    this.#turn.ended = true;
    this.flush();
  }

  flush(): void {
    const turn = this.#turn, request = turn?.request;
    if (!turn || !request || request.handled || this.untagged && !turn.ended) return;
    const id = turn.inputId, state = id && validArguments(request) ? this.inputState(id) : undefined;
    if (state === "pending") {
      this.#timer ??= setTimeout(() => { turn.inputId = undefined; this.flush(); }, 15_000);
      return;
    }
    clearTimeout(this.#timer); this.#timer = undefined;
    request.handled = true;
    const deliver = async () => {
      const accepted = state === "ready" && !!id && await this.dispatch(id);
      if (this.#turn !== turn) return;
      turn.request = undefined;
      this.result(request.wireId, accepted);
    };
    void deliver().catch(() => { if (this.#turn === turn) this.fail(); });
  }

  clear(): void { clearTimeout(this.#timer); this.#timer = undefined; this.#turn = undefined; }
}
