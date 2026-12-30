import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { TargetBranchCheckoutStrategy, WorktreeService } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { projectCheckout } from "./project-checkout.js";

const sourceRef = "refs/heads/topic", targetId = "project";
const review = { targetId, sourceRef, destination: "topic", revision: "a".repeat(64), carryAllowed: true,
  status: { branch: "main", headCommit: "b".repeat(40) } };
const switched = { ...review, sourceRef: "", revision: "c".repeat(64), status: { ...review.status, branch: "topic" } };
const signal = new AbortController().signal;

function fixture() {
  const values = new Map<string, string>();
  let current = true;
  const get = vi.fn(async () => ({ review }));
  const apply = vi.fn(async () => ({ operation: { operationId: "change-1", targetId, ok: true, review: switched } }));
  const read = vi.fn(async (): Promise<{ operation: { targetId: string; operationId: string; pending?: boolean;
    review?: typeof review; ok?: boolean } }> => ({ operation: { operationId: "change-1", targetId, ok: true, review: switched } }));
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: (key: string) => { values.delete(key); }
  };
  const transport = createRouterTransport(router => router.service(WorktreeService, {
    reviewTargetBranchCheckout: get, applyTargetBranchCheckout: apply, getTargetBranchCheckoutOperation: read
  }));
  const open = (id = "change-1") => projectCheckout({ transport, targetId, ownerKey: "live", storageKey: "paired-project",
    newId: () => id, lifetime: signal, current: () => current, storage });
  return { open, storage, values, get, apply, read, retire: () => { current = false; } };
}

it("persists one project checkout ID before dispatch, confirms the exact original ref and recovers without repeating a lost write", async () => {
  const f = fixture();
  f.apply.mockImplementationOnce(async () => {
    expect([...f.values]).toEqual([["paired-project", "change-1"]]);
    throw new ConnectError("Lost ack", Code.Unavailable);
  });
  const first = f.open(), before = await first.review(sourceRef, signal);
  const started = first.apply(before, { kind: "clean" }, signal);
  await expect(first.apply(before, { kind: "clean" }, signal)).rejects.toThrow();
  expect(await started).toEqual({ operationId: "change-1", state: "unknown" });
  expect(f.apply).toHaveBeenCalledWith(expect.objectContaining({ operationId: "change-1", targetId, expectedRevision: review.revision,
    action: { case: "switchBranch", value: expect.objectContaining({ sourceRef, strategy: TargetBranchCheckoutStrategy.CLEAN }) } }), expect.anything());
  const reopened = f.open("change-2");
  f.read.mockResolvedValueOnce({ operation: { operationId: "another-id", targetId, ok: true, review: switched } })
    .mockResolvedValueOnce({ operation: { operationId: "change-1", targetId, pending: true } });
  expect(await reopened.resume(signal)).toEqual({ state: "unknown", operationId: "change-1" });
  await expect(reopened.apply(before, { kind: "clean" }, signal)).rejects.toThrow();
  expect(await reopened.resume(signal)).toMatchObject({ state: "complete", ok: true, review: { status: { branch: "topic" } } });
  expect(f.apply).toHaveBeenCalledOnce();
});

it("rejects foreign reviews, lost scope, unsafe carry and a failed journal before any checkout write", async () => {
  const f = fixture(), api = f.open();
  f.get.mockResolvedValueOnce({ review: { ...review, targetId: "another" } });
  await expect(api.review(sourceRef, signal)).rejects.toThrow();
  const before = await api.review(sourceRef, signal);
  await expect(api.apply({ ...before, carryAllowed: false }, { kind: "carry" }, signal)).rejects.toThrow();
  f.storage.setItem.mockImplementationOnce(() => { throw new Error("storage"); });
  await expect(api.apply(before, { kind: "clean" }, signal)).rejects.toThrow("storage");
  f.retire();
  await expect(api.apply(before, { kind: "stash" }, signal)).rejects.toThrow();
  expect(f.apply).not.toHaveBeenCalled();
});

it("keeps the previous receipt when an undo is refused and never supplies a guessed branch or stash", async () => {
  const f = fixture(), api = f.open("undo-999");
  f.values.set("paired-project", "change-1");
  const after = await api.resume(signal);
  if (after?.state !== "complete") throw new Error("Missing original receipt.");
  f.apply.mockRejectedValueOnce(new ConnectError("Changed", Code.Aborted));
  await expect(api.apply(after.review, { kind: "undo", operationId: "change-1" }, signal)).rejects.toMatchObject({ code: Code.Aborted });
  expect(f.apply).toHaveBeenCalledWith(expect.objectContaining({ targetId, operationId: "undo-999",
    expectedRevision: switched.revision, action: { case: "undoOperationId", value: "change-1" } }), expect.anything());
  expect(f.values.get("paired-project")).toBe("change-1");
});

it("releases an unknown receipt only after an explicit current review, without dispatch or silent loss of another operation", async () => {
  const f = fixture(), api = f.open();
  f.values.set("paired-project", "change-1");
  f.get.mockResolvedValue({ review: switched });
  const current = await api.review("", signal);
  const acknowledge = () => api.acknowledgeUnknown("change-1", current, signal);
  f.read.mockRejectedValueOnce(new ConnectError("Offline", Code.Unavailable))
    .mockResolvedValueOnce({ operation: { operationId: "change-1", targetId, pending: true } });
  await expect(acknowledge()).rejects.toThrow();
  await expect(acknowledge()).rejects.toThrow();
  await expect(acknowledge()).rejects.toThrow();
  f.read.mockRejectedValue(new ConnectError("No matching receipt", Code.NotFound));
  f.get.mockResolvedValueOnce({ review: { ...switched, revision: "d".repeat(64) } });
  await expect(acknowledge()).rejects.toThrow();
  expect(f.values.get("paired-project")).toBe("change-1");
  f.values.set("paired-project", "change-2");
  await expect(acknowledge()).rejects.toThrow();
  expect(f.values.get("paired-project")).toBe("change-2");
  f.values.set("paired-project", "change-1");
  await acknowledge();
  expect(f.values.size).toBe(0);
  expect(f.apply).not.toHaveBeenCalled();
});
