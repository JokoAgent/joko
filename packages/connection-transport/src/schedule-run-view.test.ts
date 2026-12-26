import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { OperationMutationSchema, OperationSchema, OperationState, ScheduleRunViewJournal, type OperationMutation, type ScheduleRunViewReceipt } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { replayScheduleRunViews } from "./schedule-run-view.js";

const connectionId = "original";
const view = (i: number): ScheduleRunViewReceipt => ({
  operationId: randomUUID(), scheduleId: i % 2 ? "daily" : "monthly", triggerId: String(i + 1), viewedAt: i
});
const receipt = ({ operationId, scheduleId, triggerId }: ScheduleRunViewReceipt) => create(OperationSchema, {
  connectionId, operationId, state: OperationState.SUCCEEDED,
  mutation: { payload: { case: "markScheduleRunRead", value: { scheduleId, triggerId, dismissFailure: false } } },
  result: { payload: { case: "acknowledgement", value: { accepted: true } } }
});

function fixture(count: number) {
  const rows = Array.from({ length: count }, (_, i) => view(i));
  let saved = JSON.stringify(rows), active = true;
  const storage = { getItem: () => saved, setItem: vi.fn((_key: string, value: string) => { saved = value; }) };
  let beforeWrite = () => {};
  const reopen = () => new ScheduleRunViewJournal(storage, [connectionId], async (_key, update) => { beforeWrite(); await update(); });
  const entry = (id: string) => rows.find(row => row.operationId === id)!;
  const journal = reopen();
  return { rows, journal, storage, reopen, entry, current: () => active, retire: () => { active = false; },
    beforeWrite: (callback: () => void) => { beforeWrite = callback; } };
}

describe("passive Automation run views", () => {
  it("limits both lookup and delivery to eight and settles only the exact receipt in each batch", async () => {
    const f = fixture(200);
    const sizes: number[] = [];
    let reading = 0, submitting = 0, maxSubmitting = 0;
    const submit = vi.fn(async (id: string, _mutation: OperationMutation) => {
      maxSubmitting = Math.max(maxSubmitting, ++submitting);
      await Promise.resolve();
      submitting--;
      const confirmed = receipt(f.entry(id));
      if (id === f.rows[15]!.operationId) throw new ConnectError("Unreachable", Code.Unavailable);
      if (id === f.rows[27]!.operationId) throw new ConnectError("Gone", Code.NotFound);
      if (id === f.rows[30]!.operationId) throw new ConnectError("Not allowed", Code.PermissionDenied);
      return confirmed;
    });
    const read = vi.fn(async (id: string) => {
      if (reading++ === 0) sizes.push(0);
      sizes[sizes.length - 1]!++;
      await Promise.resolve();
      reading--;
      const row = f.entry(id), existing = receipt(row);
      switch (row.viewedAt) {
        case 0: return existing;
        case 2: existing.connectionId = "different"; return existing;
        case 3: return receipt({ ...row, triggerId: "999" });
        case 4: return receipt({ ...row, scheduleId: "other" });
        case 5: return receipt({ ...row, operationId: randomUUID() });
        case 6: existing.mutation = create(OperationMutationSchema, { payload: { case: "markScheduleRunRead",
          value: { scheduleId: row.scheduleId, triggerId: row.triggerId, dismissFailure: true } } }); return existing;
        case 7: existing.state = OperationState.FAILED; return existing;
        case 8: throw new ConnectError("Temporary lookup failure", Code.Unavailable);
        case 9: existing.state = OperationState.RUNNING; return existing;
        case 10: existing.result = undefined; return existing;
        case 11: throw new ConnectError("No previous operation", Code.NotFound);
        default: return undefined;
      }
    });
    expect(await replayScheduleRunViews({ ...f, connectionId, read, submit })).toBe(true);
    expect(sizes).toEqual(Array(25).fill(8));
    expect(maxSubmitting).toBe(8);
    expect(read).toHaveBeenCalledTimes(200);
    expect(f.storage.setItem).toHaveBeenCalledTimes(25);
    for (const [id, mutation] of submit.mock.calls) expect(mutation).toEqual(receipt(f.entry(id)).mutation);
    expect(submit.mock.calls.map(([id]) => id)).toEqual(f.rows.filter((_, i) => i === 1 || i >= 11).map(row => row.operationId));
    expect(await f.reopen().list()).toEqual([2, 3, 4, 5, 6, 8, 9, 10, 15].map(i => f.rows[i]));
  });

  it.each(["during lookup", "lost authentication", "during send", "awaiting the write lock"])(
    "stops before the next batch without clearing a retired owner %s", async phase => {
      const f = fixture(19);
      const read = vi.fn(async (id: string) => {
        await Promise.resolve();
        if (phase === "during lookup") f.retire();
        if (phase === "lost authentication" && id === f.rows[0]!.operationId) throw new ConnectError("Revoked", Code.Unauthenticated);
        return undefined;
      });
      const submit = vi.fn(async (id: string) => {
        await Promise.resolve();
        if (phase === "during send") f.retire();
        return receipt(f.entry(id));
      });
      if (phase === "awaiting the write lock") f.beforeWrite(f.retire);
      expect(await replayScheduleRunViews({ ...f, connectionId, read, submit })).toBe(false);
      expect(read).toHaveBeenCalledTimes(8);
      expect(submit).toHaveBeenCalledTimes(phase === "during send" || phase === "awaiting the write lock" ? 8 : 0);
      expect(f.storage.setItem).not.toHaveBeenCalled();
      expect(await f.reopen().list()).toEqual(f.rows);
    });

  it("preserves a later view and another trigger recorded by a different editor while resolving the first batch", async () => {
    const f = fixture(9), old = f.rows[0]!, next = { ...old, operationId: randomUUID(), viewedAt: 20 }, extra = view(30);
    expect(await replayScheduleRunViews({ ...f, connectionId,
      read: async id => {
        if (id === old.operationId) {
          const second = f.reopen();
          await second.remove(old);
          await second.queue(next);
          await second.queue(extra);
        }
        return receipt(f.entry(id));
      },
      submit: vi.fn()
    })).toBe(true);
    expect(await f.reopen().list()).toEqual([next, extra]);
  });
});
