import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { TaskActivityStateSchema, type TaskActivityState } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { followTaskActivity, type TaskActivityPort } from "./task-activity.js";
afterEach(() => vi.useRealTimers());

it("clears a lost stream, restores the same revision on reconnect, and never replays a mutation", async () => {
  vi.useFakeTimers(); const abort = new AbortController(), changes: Array<TaskActivityState | undefined> = [];
  const value = create(TaskActivityStateSchema, { generation: 4n, revision: 7n, activeDevices: [{ deviceId: "phone", displayName: "Phone" }] });
  const port: TaskActivityPort = { revoke: vi.fn(async () => {}), watch: vi.fn(async function* () { yield value; throw new Error("Connection lost"); }) };
  const running = followTaskActivity(port, ["task"], 4n, abort.signal, state => changes.push(state));
  await vi.advanceTimersByTimeAsync(0); expect(changes).toEqual([value, undefined]);
  await vi.advanceTimersByTimeAsync(350); expect(changes).toEqual([value, undefined, value, undefined]);
  abort.abort(); await running; await vi.advanceTimersByTimeAsync(5_000);
  expect(port.watch).toHaveBeenCalledTimes(2); expect(port.revoke).not.toHaveBeenCalled();
});

it("rejects a different service generation and retires a permanently unauthorized observer", async () => {
  vi.useFakeTimers(); const abort = new AbortController(), changes: Array<TaskActivityState | undefined> = [];
  let attempt = 0;
  const port: TaskActivityPort = { revoke: vi.fn(async () => {}), watch: async function* () {
    if (attempt++ === 0) yield create(TaskActivityStateSchema, { generation: 5n, revision: 99n, activeDevices: [{ deviceId: "old", displayName: "Old" }] });
    else throw new ConnectError("Revoked", Code.Unauthenticated);
  } };
  const running = followTaskActivity(port, [], 4n, abort.signal, state => changes.push(state));
  await vi.advanceTimersByTimeAsync(350); await running;
  expect(changes).toEqual([undefined, undefined]); expect(attempt).toBe(2); expect(port.revoke).not.toHaveBeenCalled();
});

it("pauses idle archiving until the latest private draft read, recovers a failed read and retires the subscription", async () => {
  vi.useFakeTimers();
  const abort = new AbortController();
  const changes: Array<TaskActivityState | undefined> = [];
  let refresh!: () => void, finish!: (value: string[]) => void;
  const stop = vi.fn();
  const read = vi.fn(async () => ["recovered"])
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(["draft-b", "draft-a", "draft-a"])
    .mockRejectedValueOnce(new Error("storage unavailable"));
  const seen: Array<{ ids: readonly string[]; ready?: boolean; drafts?: readonly string[]; signal: AbortSignal }> = [];
  const port: TaskActivityPort = {
    revoke: vi.fn(async () => {}),
    archiveDrafts: { read, subscribe(handler) { refresh = handler; return stop; } },
    async *watch(ids, signal, protection) {
      seen.push({ ids, signal, ready: protection?.ready, drafts: protection?.draftSessionIds });
      yield create(TaskActivityStateSchema, { generation: 4n, revision: BigInt(seen.length) });
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  };
  const running = followTaskActivity(port, ["pane"], 4n, abort.signal, state => changes.push(state));
  await vi.advanceTimersByTimeAsync(0);
  expect(seen).toMatchObject([{ ready: false, ids: ["pane"], drafts: [] }]);
  refresh(); await vi.advanceTimersByTimeAsync(0);
  expect(seen.at(-1)).toMatchObject({ ready: true, drafts: ["draft-a", "draft-b"], ids: ["pane"] });
  finish(["stale"]); await vi.advanceTimersByTimeAsync(0);
  expect(seen).toHaveLength(2); expect(seen[0]?.signal.aborted).toBe(true);
  refresh(); await vi.advanceTimersByTimeAsync(4999);
  expect(seen.at(-1)).toMatchObject({ ready: false, drafts: [] });
  await vi.advanceTimersByTimeAsync(1);
  expect(seen.at(-1)).toMatchObject({ ready: true, drafts: ["recovered"] });
  expect(changes.at(-1)?.revision).toBe(4n);
  abort.abort(); await running;
  expect(stop).toHaveBeenCalledOnce(); expect(seen.every(view => view.signal.aborted)).toBe(true);
});
