import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { TaskActivityService, TaskActivityStateSchema, type TaskActivityState } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { databaseWarningPort } from "./database-warning.js";
import { followTaskActivity, type TaskActivityPort } from "./task-activity.js";
afterEach(() => vi.useRealTimers());

it("measures the current node, recovers a lost database warning reply with the same receipt and rejects a later owner", async () => {
  const life = new AbortController();
  const ids: string[] = [];
  let active = true;
  const port = databaseWarningPort(createRouterTransport(router => router.service(TaskActivityService, {
    measureDatabaseWarning(request) {
      expect(request.generation).toBe(6n);
      return { state: { revision: 3n, databaseBytes: 12345n, settings: { thresholdGib: 1.75, disabled: true } } };
    },
    controlDatabaseWarning(request) {
      expect(request).toMatchObject({ generation: 6n, expectedRevision: 3n, action: { case: "update", value: { disabled: false } } });
      ids.push(request.requestId);
      if (ids.length === 1) throw new ConnectError("Lost reply", Code.Unavailable);
      return { replayed: true, committedRevision: 4n, state: { revision: 5n, settings: { thresholdGib: 1024, disabled: true } } };
    }
  })), life.signal, () => { if (!active) throw new Error("Retired"); });
  expect(await port.measure(6n, life.signal)).toEqual({ revision: 3n, bytes: 12345n, thresholdGiB: 1.75, disabled: true });
  const result = await port.control(6n, 3n, "original", { disabled: false });
  expect(result).toMatchObject({ replayed: true, committedRevision: 4n, state: { revision: 5n, thresholdGiB: 1024, disabled: true } });
  expect(ids).toEqual(["original", "original"]);
  const late = port.measure(6n, life.signal);
  active = false;
  await expect(late).rejects.toThrow("Retired");
  await expect(port.control(6n, 5n, "next")).rejects.toThrow("Retired");
  expect(ids).toHaveLength(2);
});

it("rejects missing policy fields and incorrect database reset confirmations without retrying", async () => {
  const life = new AbortController();
  const requests: string[] = [];
  const port = databaseWarningPort(createRouterTransport(router => router.service(TaskActivityService, {
    measureDatabaseWarning: () => ({ state: { settings: { disabled: false } } }),
    controlDatabaseWarning(request) {
      requests.push(request.requestId);
      expect(request.action).toEqual({ case: "reset", value: true });
      return { committedRevision: 8n, state: { revision: 8n, settings: { thresholdGib: 1, disabled: false } } };
    }
  })), life.signal, () => {});
  await expect(port.measure(1n, life.signal)).rejects.toThrow("unavailable");
  await expect(port.control(1n, 2n, "reset")).rejects.toThrow("not confirmed");
  expect(requests).toEqual(["reset"]);
});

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
