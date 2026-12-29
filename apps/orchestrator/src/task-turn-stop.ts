import { create } from "@bufbuild/protobuf";
import { TaskControlPeerStop_Status as Status, TaskControlPeerStopSchema, type TaskControlPeerStop } from "@joko/contracts";
import type { OperationalStore, PersistedEvent } from "@joko/store";
import { SessionHelperError } from "./session-helper-error.js";
import type { SessionHost } from "./session-host.js";
import { activeTurn } from "./task-history-list.js";

type StopState = "waiting-for-safe-point" | "requesting" | "requested" | "unconfirmed";
interface Turn {
  readonly sessionId: string;
  readonly runId: string;
  readonly attemptId: string | undefined;
  readonly generation: number;
  readonly tools: Set<string>;
  readonly questions: Map<string, string>;
  unnamed: number;
  stop?: {
    state: StopState;
    send: () => Promise<TaskControlPeerStop>;
    result?: Promise<TaskControlPeerStop>;
  };
}

// Only the live host can interrupt this native attempt. Restarting, closing
// or moving a task cannot replay a pending stop against a replacement.
const controls = new WeakMap<OperationalStore, Map<string, Turn>>();
const reasons = new Set(["provider-request-failed", "provider-confirmation-timeout", "provider-acceptance-unconfirmed", "provider-acceptance-timeout"]);
const terminal = new Set(["failed", "aborted", "completed"]);
const unsafe = new Error("A new tool started before the original stop could be sent.");

export function validTaskStop(value: TaskControlPeerStop): boolean {
  if (value.$unknown?.length) return false;
  if (value.status === Status.NO_ACTIVE_TURN) return value.generation === undefined && value.reason === undefined;
  return value.generation !== undefined && value.generation > 0n && value.generation <= BigInt(Number.MAX_SAFE_INTEGER)
    && (value.status === Status.UNCONFIRMED ? reasons.has(value.reason ?? "")
      : (value.status === Status.REQUESTED || value.status === Status.WAITING_FOR_SAFE_POINT) && value.reason === undefined);
}

export function taskStopPayload(value: TaskControlPeerStop) {
  const status = value.status === Status.NO_ACTIVE_TURN ? "no-active-turn" : value.status === Status.WAITING_FOR_SAFE_POINT
    ? "waiting-for-safe-point" : value.status === Status.REQUESTED ? "requested" : "unconfirmed";
  return { status, ...(value.generation !== undefined && { turn_generation: Number(value.generation) }),
    ...(value.reason && { reason: value.reason }) };
}

function track(store: OperationalStore, sessionId: string, runId: string, attemptId: string | undefined, generation: number): Turn {
  let turns = controls.get(store);
  if (!turns) { turns = new Map(); controls.set(store, turns); }
  const current = turns.get(runId);
  if (current && current.generation === generation && current.attemptId === attemptId) return current;
  const turn = { sessionId, runId, attemptId, generation, tools: new Set<string>(), questions: new Map<string, string>(), unnamed: 0 };
  turns.set(runId, turn);
  return turn;
}

function safe(turn: Turn): boolean {
  if (turn.unnamed) return false;
  const blocked = new Set(turn.questions.values());
  for (const id of turn.tools) if (!blocked.has(id)) return false;
  return true;
}

function wake(turn: Turn) {
  if (turn.stop?.state === "waiting-for-safe-point" && safe(turn)) {
    // Let the entire event transaction publish before testing the boundary.
    queueMicrotask(() => {
      if (turn.stop?.state === "waiting-for-safe-point" && safe(turn)) void turn.stop.send();
    });
  }
}

export function observeTaskTurn(store: OperationalStore, event: PersistedEvent) {
  const { sessionId, runId, attemptId, generation, payload } = event;
  if (!sessionId || !runId) return;
  if (payload.type === "run_state" && terminal.has(payload.state)) {
    controls.get(store)?.delete(runId);
    return;
  }
  if (payload.type === "tool_start") {
    if (event.metadata?.fields["runtimeActivity"] === "snapshot") return;
    const turn = track(store, sessionId, runId, attemptId, generation);
    if (payload.callId) turn.tools.add(payload.callId);
    else ++turn.unnamed;
    return;
  }
  const turn = controls.get(store)?.get(runId);
  if (!turn || turn.attemptId !== attemptId || turn.generation !== generation) return;
  if (payload.type === "tool_result") {
    if (payload.callId) turn.tools.delete(payload.callId);
    else if (turn.unnamed) --turn.unnamed;
    wake(turn);
  } else if (payload.type === "interaction_resolved" || payload.type === "interaction_dismissed") {
    turn.questions.delete(payload.interactionId);
  }
}

/** Match only an adapter's private native call ID. The display name, message
 * text and unrelated pending questions cannot make a parallel tool safe. */
export function observeToolQuestion(store: OperationalStore, sessionId: string, runId: string, attemptId: string | undefined,
  generation: number, interactionId: string, callId: string) {
  const question = store.findInteraction(interactionId);
  if (!callId || !question || question.status !== "open" || question.sessionId !== sessionId || question.runId !== runId
    || question.attemptId !== attemptId || question.generation !== generation) return;
  const turn = track(store, sessionId, runId, attemptId, generation);
  turn.questions.set(interactionId, callId);
  wake(turn);
}

export function retireTaskStops(store: OperationalStore) { controls.delete(store); }

export function taskStopState(store: OperationalStore, runId: string, attemptId: string | undefined, generation: number) {
  const turn = controls.get(store)?.get(runId);
  return turn && turn.attemptId === attemptId && turn.generation === generation ? turn.stop?.state : undefined;
}

export async function requestTaskStop(store: OperationalStore,
  host: Pick<SessionHost, "abort"> & Partial<Pick<SessionHost, "observeQueueDispatch" | "stopTaskPreparation">>,
  sessionId: string, check: () => void) {
  check();
  const task = store.getSession(sessionId).descriptor;
  const running = activeTurn(store, sessionId)?.descriptor;
  const head = !running ? store.listQueueItems({ sessionId, states: ["dispatching"], limit: 1 })[0] : undefined;
  const preparation = head?.disposition === "prompt" && head.attemptId ? host.observeQueueDispatch?.(head) : undefined;
  const active = running ?? (preparation && head ? store.getRun(head.runId).descriptor : undefined);
  if (!active) return create(TaskControlPeerStopSchema, { status: Status.NO_ACTIVE_TURN });
  if (!store.getBackend(task.backendId).descriptor.capabilities.get("turn.graceful_stop")?.supported) {
    throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "The target Backend cannot request a graceful stop.");
  }
  const generation = BigInt(task.binding.generation);
  const failed = (reason: string) => create(TaskControlPeerStopSchema, { status: Status.UNCONFIRMED, generation, reason });
  const turn = track(store, sessionId, active.id, head?.attemptId ?? active.activeAttemptId, task.binding.generation);
  const waiting = () => create(TaskControlPeerStopSchema, { status: Status.WAITING_FOR_SAFE_POINT, generation });
  if (turn.stop) return turn.stop.result ?? waiting();
  const send = (): Promise<TaskControlPeerStop> => {
    const request = turn.stop!;
    if (request.result) return request.result;
    request.state = "requesting";
    const controller = new AbortController();
    const guard = () => {
      controller.signal.throwIfAborted();
      check();
      const current = store.getSession(sessionId).descriptor;
      const run = activeTurn(store, sessionId)?.descriptor;
      if (controls.get(store)?.get(turn.runId) !== turn || current.binding.generation !== turn.generation
        || current.binding.opaqueRef !== task.binding.opaqueRef || current.backendId !== task.backendId
        || run?.id !== turn.runId || run.activeAttemptId !== turn.attemptId || run.state === "dispatch_unknown") {
        throw new Error("The original task turn ended.");
      }
      if (!safe(turn)) throw unsafe;
    };
    request.result = new Promise<TaskControlPeerStop>(resolve => {
      const timeout = setTimeout(() => {
        request.state = "unconfirmed";
        controller.abort();
        resolve(failed("provider-confirmation-timeout"));
      }, 5_000);
      timeout.unref();
      void Promise.resolve().then(async () => {
        guard();
        await host.abort(sessionId, turn.runId, guard, { gracefulStop: true, signal: controller.signal });
      }).then(() => {
        clearTimeout(timeout);
        if (controller.signal.aborted) return;
        request.state = "requested";
        resolve(create(TaskControlPeerStopSchema, { status: Status.REQUESTED, generation }));
      }, error => {
        clearTimeout(timeout);
        if (controller.signal.aborted) return;
        if (error === unsafe) {
          request.state = "waiting-for-safe-point";
          delete request.result;
          resolve(waiting());
          wake(turn);
          return;
        }
        request.state = "unconfirmed";
        resolve(failed("provider-request-failed"));
      });
    });
    return request.result;
  };
  if (active.state === "dispatch_unknown") {
    const result = Promise.resolve(failed("provider-acceptance-unconfirmed"));
    turn.stop = { state: "unconfirmed", send, result };
    return result;
  }
  if (preparation && head) {
    const requested = create(TaskControlPeerStopSchema, { status: Status.REQUESTED, generation });
    if (host.stopTaskPreparation?.(head, check)) return requested;
    const result = new Promise<TaskControlPeerStop>(resolve => {
      const timeout = setTimeout(() => {
        turn.stop!.state = "unconfirmed";
        resolve(failed("provider-acceptance-timeout"));
      }, 5_000);
      timeout.unref();
      void preparation.settled.then(() => {
        if (turn.stop?.state !== "requesting") return;
        clearTimeout(timeout);
        check();
        const run = store.getRun(turn.runId).descriptor;
        if (terminal.has(run.state)) return resolve(requested);
        if (run.state === "dispatch_unknown" || run.state === "queued" || run.activeAttemptId !== turn.attemptId
          || controls.get(store)?.get(turn.runId) !== turn) throw new Error("Unconfirmed admission.");
        turn.stop = { state: "waiting-for-safe-point", send };
        resolve(safe(turn) ? send() : waiting());
      }).catch(() => {
        clearTimeout(timeout);
        turn.stop!.state = "unconfirmed";
        resolve(failed("provider-acceptance-unconfirmed"));
      });
    });
    turn.stop = { state: "requesting", send, result };
    return result;
  }
  turn.stop = { state: "waiting-for-safe-point", send };
  return safe(turn) ? send() : waiting();
}
