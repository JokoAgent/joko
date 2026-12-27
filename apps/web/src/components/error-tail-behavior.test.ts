import type { QueueItemView, SessionAttentionView, TimelineItemView } from "../model.js";
import { describe, expect, it } from "vitest";
import { ErrorTailLocalProjectionStore, errorTailLocalKey, explicitErrorAttentionCursor, findDurableErrorTail, findFailedInputUsageLimit, hasErrorTailQueueContinuation, latestFailedOwnerInput, resolveErrorTail } from "./error-tail-behavior.js";

describe("durable error-tail projection", () => {
  it("selects only the highest-sequence durable error at the current tail", () => {
    const error = item("error-1", 2n, "error");
    expect(findDurableErrorTail([error, item("assistant-old", 1n, "assistant")])).toBe(error);
    expect(findDurableErrorTail([error, item("assistant-new", 3n, "assistant")])).toBeUndefined();
  });

  it("keeps the terminal error as tail across Pi's later internal failed-done marker", () => {
    const error = item("error-run-1", 20n, "error");
    const failedDone: TimelineItemView = {
      id: "run:run-1",
      runId: "run-1",
      sequence: 22n,
      kind: "status",
      title: "run_done",
      text: "failed",
      streaming: false,
      createdAt: 2_200
    };
    const stableTail = findDurableErrorTail([error, failedDone]);
    expect(stableTail).toBe(error);

    const unread = attention("error", true, 20n, 22n, 0n);
    expect(explicitErrorAttentionCursor(unread, stableTail!)).toEqual(unread.attentionCursor);
    expect(resolveErrorTail("session-a", [error, failedDone], [], false, "none", {
      ...unread,
      unread: false,
      readThroughCursor: cursor(22n)
    })).toMatchObject({ bannerVisible: false, hideFromTimeline: false });
  });

  it("moves an idle unhandled tail exclusively above the composer", () => {
    const error = item("error-1", 2n, "error", 200);
    expect(resolveErrorTail("session-a", [error], [], false, "none")).toEqual({
      item: error,
      localKey: errorTailLocalKey("session-a", "error-1"),
      bannerVisible: true,
      hideFromTimeline: true,
      queueContinuation: false
    });
    expect(resolveErrorTail("session-a", [error], [], true, "none")).toMatchObject({ bannerVisible: false, hideFromTimeline: true });
  });

  it("uses dispatch evidence only for the exact failed input of the current error", () => {
    const failed = { backendId: "pi", targetId: "target", runId: "run-1", queueItemId: "original-queue", operationId: "original-op" };
    const tail: TimelineItemView = { ...item("failed-input", 2n, "error"), runId: failed.runId, runTerminal: "failed", failedInput: failed };
    const row: QueueItemView = { ...queueItem("failed", 120), id: failed.queueItemId,
      failedDispatch: { runId: failed.runId, operationId: failed.operationId, outcome: "notDispatched" } };
    const result = (candidate: QueueItemView) => resolveErrorTail("session-a", [tail], [candidate], false, "none")?.inputDispatch;
    expect(result(row)).toBe("notDispatched");
    expect(result({ ...row, failedDispatch: { ...row.failedDispatch!, outcome: "backendAccepted" } })).toBe("backendAccepted");
    expect(result({ ...row, failedDispatch: { ...row.failedDispatch!, operationId: "later-op" } })).toBeUndefined();
    expect(result({ ...row, state: "dispatchUnknown" })).toBeUndefined();
    expect(result({ ...row, sessionId: "different-session" })).toBeUndefined();
  });

  it("retains recovery for the last failed user's original quota input after late history and workspace events", () => {
    const error = item("quota-error", 15n, "error");
    const failed: TimelineItemView = { ...error, runId: "run-1", runTerminal: "failed",
      error: { ...error.error!, code: "PI_PROVIDER_RESPONSE_FAILED", message: "429 Rate limit exceeded" },
      failedInput: { backendId: "pi", targetId: "target-a", runId: "run-1", queueItemId: "queue-original", operationId: "op-original" } };
    const queue = [{ ...queueItem("failed", 100), id: "queue-original" }];
    const timeline = [failed, item("diff", 20n, "diff"), { ...item("original-user", 22n, "user"), runId: "run-1" }];
    expect(findFailedInputUsageLimit("session-a", timeline, queue)).toEqual({ item: failed, hint: { resetAtMs: null } });
    expect(findFailedInputUsageLimit("session-a", timeline, [])).toBeUndefined();
    expect(findFailedInputUsageLimit("session-a", timeline, [...queue, queueItem("accepted", 203)])).toBeUndefined();
    expect(findFailedInputUsageLimit("session-a", [...timeline, { ...item("new-user", 23n, "user"), runId: "run-2" }], queue)).toBeUndefined();
    expect(findFailedInputUsageLimit("session-a", [...timeline, { ...item("another-completion", 24n, "status"), runTerminal: "completed" }], queue)).toBeUndefined();
  });

  it("suppresses duplicate activation while a queue continuation is pending", () => {
    const error = item("error-1", 2n, "error", 200);
    expect(hasErrorTailQueueContinuation([queueItem("accepted", 201)], "session-a")).toBe(true);
    expect(hasErrorTailQueueContinuation([queueItem("failed", 201)], "session-a")).toBe(false);
    // A follow-up may have been queued before the failing run settled; it still owns continuation.
    expect(hasErrorTailQueueContinuation([queueItem("accepted", 199)], "session-a")).toBe(true);
    expect(resolveErrorTail("session-a", [error], [queueItem("dispatchUnknown", 205)], false, "none")).toMatchObject({
      bannerVisible: false,
      hideFromTimeline: true,
      queueContinuation: true
    });
  });

  it("keeps the settled plugin authentication error eligible in visible history only until a new input or terminal row", () => {
    const error = item("auth-error", 15n, "error");
    const failed: TimelineItemView = { ...error, runId: "run-1", runTerminal: "failed",
      error: { ...error.error!, code: "AUTH_REQUIRED", message: "Please sign in again." },
      failedInput: { backendId: "engine", targetId: "target-a", runId: "run-1", queueItemId: "queue-original", operationId: "op-original" } };
    const queue = [{ ...queueItem("failed", 100), id: "queue-original" }];
    const timeline = [failed, item("diff", 20n, "diff")];
    expect(latestFailedOwnerInput("session-a", timeline, queue)).toBe(failed);
    expect(findFailedInputUsageLimit("session-a", timeline, queue)).toBeUndefined();
    expect(latestFailedOwnerInput("session-a", [...timeline, { ...item("next", 21n, "user"), runId: "run-2" }], queue)).toBeUndefined();
    expect(latestFailedOwnerInput("session-a", [...timeline, { ...item("done", 21n, "status"), runTerminal: "completed" }], queue)).toBeUndefined();
    expect(latestFailedOwnerInput("session-a", timeline, [...queue, queueItem("accepted", 101)])).toBeUndefined();
  });

  it("keeps dismissals stable across remount projections without claiming remote persistence", () => {
    const store = new ErrorTailLocalProjectionStore();
    const error = item("error-1", 2n, "error");
    const key = errorTailLocalKey("session-a", error.id);
    store.dismiss(key);
    expect(resolveErrorTail("session-a", [error], [], false, store.read(key))).toMatchObject({ bannerVisible: false, hideFromTimeline: false });
    expect(store.read(key)).toBe("dismissed");
  });

  it("uses the error subject for explicit CAS and durable read-through for reload dismissal", () => {
    const oldError = item("error-old", 40n, "error");
    const exact = attention("error", true, 40n, 44n, 0n);
    expect(explicitErrorAttentionCursor(exact, oldError)).toEqual(exact.attentionCursor);
    expect(explicitErrorAttentionCursor({ ...exact, subjectCursor: cursor(41n) }, oldError)).toBeUndefined();

    const dismissed = attention("error", false, 40n, 44n, 44n);
    expect(resolveErrorTail("session-a", [oldError], [], false, "none", dismissed)).toMatchObject({
      bannerVisible: false,
      hideFromTimeline: false
    });

    // An explicit error receipt may immediately transition to awaiting while
    // an interaction remains open; its read-through still owns the old tail.
    const awaiting = attention("awaiting", true, 45n, 46n, 44n);
    expect(resolveErrorTail("session-a", [oldError], [], false, "none", awaiting)?.bannerVisible).toBe(false);

    // A newer durable error can arrive before its attention event. The older
    // receipt must not transiently hide that new tail.
    const newError = item("error-new", 50n, "error");
    expect(resolveErrorTail("session-a", [newError], [], false, "none", dismissed)?.bannerVisible).toBe(true);
  });

  it("optimistically single-flights, restores on failure, and shows a new error id", () => {
    const store = new ErrorTailLocalProjectionStore();
    const oldKey = errorTailLocalKey("session-a", "error-1");
    expect(store.begin(oldKey)).toBe(true);
    expect(store.begin(oldKey)).toBe(false);
    expect(store.read(oldKey)).toBe("inFlight");
    store.fail(oldKey);
    expect(store.read(oldKey)).toBe("none");
    expect(store.begin(oldKey)).toBe(true);
    store.succeed(oldKey);
    expect(store.read(oldKey)).toBe("handled");
    expect(store.read(errorTailLocalKey("session-a", "error-2"))).toBe("none");
  });

  it("bounds client-only projection memory", () => {
    const store = new ErrorTailLocalProjectionStore(2);
    store.dismiss("one");
    store.dismiss("two");
    store.dismiss("three");
    expect(store.size).toBe(2);
    expect(store.read("one")).toBe("none");
    expect(store.read("three")).toBe("dismissed");
  });
});

function item(id: string, sequence: bigint, kind: TimelineItemView["kind"], createdAt = Number(sequence) * 100): TimelineItemView {
  return {
    id,
    sequence,
    kind,
    createdAt,
    ...(kind === "error" ? { error: { runId: "run-1", code: "FAILED", message: "Turn failed", phase: "stream", severity: "retryable" as const, retryable: true, recovery: [] } } : {})
  };
}

function queueItem(state: QueueItemView["state"], createdAt: number): QueueItemView {
  return { id: `${state}:${createdAt}`, sessionId: "session-a", revision: 1n, generation: 1n, source: "user", mode: "followUp", text: "continue", state, editLocked: false, ordinal: 1, createdAt };
}

function cursor(sequence: bigint) {
  return { opaqueToken: `cursor-${sequence}`, sequence, generation: 0n };
}

function attention(
  kind: SessionAttentionView["kind"],
  unread: boolean,
  subject: bigint,
  fence: bigint,
  readThrough: bigint
): SessionAttentionView {
  return {
    kind,
    unread,
    subjectCursor: cursor(subject),
    attentionCursor: cursor(fence),
    readThroughCursor: cursor(readThrough),
    updatedAt: Number(fence)
  };
}
