import { expect, it, vi } from "vitest";
import { SessionHelperError } from "./session-helper-error.js";
import { TaskCreations, taskCreationCapacity } from "./session-helper-task-creation.js";

type Request = Parameters<TaskCreations["run"]>[0];
const minute = 60_000;

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function fixture() {
  let time = 0, depth = 4;
  const parents = new Map<string, { groupAssistant: boolean; parent?: string; pairedParent?: true }>();
  const store = { taskListCreation: (session: string) => parents.get(session),
    listRuns: vi.fn(() => []), countLocalRunningTasks: vi.fn(() => 0) };
  const capacity = vi.fn(() => 16);
  const state = new TaskCreations(store, () => time, capacity);
  const execute = vi.fn<Request["execute"]>(async () => ({ id: "created" }));
  const run = (options?: Partial<Request>) => state.run({
    caller: "source", device: "local", key: undefined, signal: undefined, maxDepth: () => depth, execute, ...options
  });
  return { store, capacity, run, execute, parents, advance(ms: number) { time += ms; }, limit(value: number) { depth = value; } };
}

it("joins only the original caller, owner and computer for thirty minutes, including when one waiter aborts", async () => {
  const first = fixture(), second = fixture(), controller = new AbortController();
  const pending = deferred<string>();
  first.execute.mockImplementationOnce(async () => pending.promise);
  const keyed = { key: "repeat" };
  const cancelled = first.run({ ...keyed, signal: controller.signal });
  const joined = first.run(keyed);
  await Promise.resolve();
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  expect(first.execute.mock.calls[0]![0]?.aborted).toBe(false);
  pending.resolve("original");
  await expect(joined).resolves.toBe("original");
  first.advance(30 * minute - 1);
  await expect(first.run(keyed)).resolves.toBe("original");
  expect(first.execute).toHaveBeenCalledOnce();
  for (const other of [second.run(keyed), first.run({ ...keyed, device: "office" }), first.run({ ...keyed, caller: "other" })]) {
    await expect(other).resolves.toEqual({ id: "created" });
  }
  first.advance(1);
  await expect(first.run(keyed)).resolves.toEqual({ id: "created" });
});

it.each([true, false])("waits for the last cancelled allocation before retrying (committed %s)", async committed => {
  const { run, execute } = fixture(), controller = new AbortController(), pending = deferred<string>();
  execute.mockImplementationOnce(() => pending.promise);
  const first = run({ key: "repeat", signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(execute.mock.calls[0]![0]?.aborted).toBe(true);
  const retry = run({ key: "repeat" });
  await Promise.resolve();
  expect(execute).toHaveBeenCalledOnce();
  if (committed) pending.resolve("committed");
  else pending.reject(new Error("not committed"));
  await expect(retry).resolves.toEqual(committed ? "committed" : { id: "created" });
  expect(execute).toHaveBeenCalledTimes(committed ? 1 : 2);
});

it("keeps uncertain peer receipts and local allocations while releasing failures before creation", async () => {
  const { run, execute } = fixture();
  execute.mockRejectedValueOnce(new Error("no workspace"));
  await expect(run({ key: "retry" })).rejects.toThrow("no workspace");
  await expect(run({ key: "retry" })).resolves.toEqual({ id: "created" });
  execute.mockImplementationOnce(async (_, allocate) => { allocate("recipient"); throw new Error("no queue"); });
  execute.mockRejectedValueOnce(new SessionHelperError("DELIVERY_UNKNOWN", "Check", { target_session_id: "office::recipient" }));
  for (let i = 0; i < 2; i++) {
    await expect(run({ key: "created" })).rejects.toMatchObject({ code: "CREATED_NOT_DELIVERED", details: { target_session_id: "recipient" } });
    await expect(run({ key: "created", device: "office" })).rejects.toMatchObject({
      code: "DELIVERY_UNKNOWN", details: { target_session_id: "office::recipient" }
    });
  }
  expect(execute).toHaveBeenCalledTimes(4);
});

it("uses the current delegation setting for new work only and stops at the original computer", async () => {
  const { run, execute, parents, limit } = fixture(), pending = deferred<string>();
  parents.set("source", { groupAssistant: false, parent: "parent" });
  parents.set("parent", { groupAssistant: false, pairedParent: true });
  execute.mockImplementationOnce(() => pending.promise);
  limit(0);
  const current = run({ key: "retry" });
  await Promise.resolve();
  limit(1);
  await expect(run()).rejects.toMatchObject({ code: "RATE_LIMITED", details: { breaker_reason: "delegation_depth_limit", current: 1, limit: 1 } });
  pending.resolve("admitted");
  await expect(current).resolves.toBe("admitted");
  await expect(run({ key: "retry" })).resolves.toBe("admitted");
  limit(2);
  await expect(run({ device: "another" })).rejects.toMatchObject({ details: { current: 2, limit: 2 } });
  limit(3);
  await expect(run()).resolves.toEqual({ id: "created" });
  parents.set("parent", { groupAssistant: false, parent: "source" });
  await expect(run()).resolves.toEqual({ id: "created" });
});

it("reserves active local slots without preventing dispatch to another computer", async () => {
  const { store, capacity, run, execute } = fixture(), pending = deferred<string>();
  capacity.mockReturnValue(3);
  store.countLocalRunningTasks.mockReturnValue(2);
  execute.mockImplementationOnce(() => pending.promise);
  const first = run();
  await expect(run()).rejects.toMatchObject({ code: "RATE_LIMITED", details: { breaker_reason: "concurrency_limit", current: 3, limit: 3 } });
  await expect(run({ device: "office" })).resolves.toEqual({ id: "created" });
  pending.resolve("finished");
  await first;
  await expect(run()).resolves.toEqual({ id: "created" });
});

it("counts outstanding requests and expires cancelled reservations without charging a rejected creation", async () => {
  const { run, execute } = fixture(), pending = deferred<never>();
  execute.mockImplementation(async () => pending.promise);
  const first = Promise.allSettled(Array.from({ length: 12 }, () => run()));
  await expect(run()).rejects.toMatchObject({ details: { breaker_reason: "caller_burst_limit", retry_after_seconds: 5 } });
  pending.reject(new Error("no creation"));
  await first;
  execute.mockResolvedValue("accepted");
  await expect(run()).resolves.toBe("accepted");
});

it.each([
  ["caller", 12, 30, 80], ["host", 24, 60, 160]
] as const)("enforces and expires separate ten-minute, hourly and daily %s budgets", async (scope, burst, hourly, daily) => {
  const { run, advance } = fixture();
  let count = 0;
  const request = () => run(scope === "host" ? { caller: String(count) } : {});
  const fill = async (target: number) => {
    while (count < target) {
      await request();
      if (++count % burst === 0 && count < target) advance(10 * minute);
    }
  };
  await fill(burst);
  const hit = async (window: string, seconds: number) => expect(request()).rejects.toMatchObject({
    code: "RATE_LIMITED", details: { breaker_reason: scope + "_" + window + "_limit", current: count, limit: count, retry_after_seconds: seconds }
  });
  await hit("burst", 600);
  advance(10 * minute);
  await fill(hourly);
  await hit("hourly", 40 * 60);
  advance(60 * minute);
  await fill(hourly * 2);
  advance(60 * minute);
  await fill(daily);
  await hit("daily", (24 * 60 - 170) * 60);
  advance((24 * 60 - 170) * minute);
  await expect(request()).resolves.toEqual({ id: "created" });
});

it("computes concurrency from the host, pressure and bounded explicit override", () => {
  const measure = (platform: NodeJS.Platform, gb: number, free: number, cpus: number) =>
    () => ({ platform, total: gb * 1024 ** 3, free: free * 1024 ** 3, cpus });
  expect(taskCreationCapacity("85")).toBe(64);
  expect(taskCreationCapacity("0", measure("win32", 64, 4, 6))).toBe(12);
  expect(taskCreationCapacity("", measure("linux", 64, 0.6, 16))).toBe(12);
  expect(taskCreationCapacity("", measure("darwin", 32, 0.4, 16))).toBe(16);
  expect(taskCreationCapacity("", measure("darwin", 24, 0.1, 16))).toBe(6);
  expect(taskCreationCapacity("", measure("linux", 16, 8, 2))).toBe(10);
});
