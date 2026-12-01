import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { CollaborationGoalTreeSchema, CollaborationWorkerStatus, ErrorInfoSchema, type CollaborationGoalTree } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createMobileWorkerWithAvailableLabel } from "./mobile-worker-label";
import { mobileWorkerLabel } from "./mobile-collaboration";

const taken = new ConnectError("label", Code.AlreadyExists, undefined, [{ desc: ErrorInfoSchema, value: create(ErrorInfoSchema, { code: "DUPLICATE_LABEL" }) }]);
const reserving = new ConnectError("label", Code.Aborted, undefined, [{ desc: ErrorInfoSchema, value: create(ErrorInfoSchema, { code: "WORKER_CREATION_IN_PROGRESS" }) }]);
const team = () => create(CollaborationGoalTreeSchema, { goal: { goalId: "team", leadSessionId: "lead", revision: { value: 1n } },
  workers: [{ workerId: "archived", label: "review", status: CollaborationWorkerStatus.ARCHIVED }],
  pairedWorkers: [{ workerId: "old-remote", label: "review-2", state: "archived" }, { workerId: "never-opened", label: "review-3", state: "archived", openingRejected: true }] });

describe("mobile Worker label admission", () => {
  it("uses a stable tool label for a localized or long display role", () => {
    expect(mobileWorkerLabel("  Code Review! ", [])).toBe("code-review");
    expect(mobileWorkerLabel("代码审查", [{ label: "Worker" }])).toBe("worker-2");
    expect(mobileWorkerLabel("a".repeat(32), [{ label: "a".repeat(24) }])).toBe("a".repeat(24) + "-2");
  });
  it("reuses retired names and skips only confirmed collisions under the exact original Goal", async () => {
    const first = team(), latest = team(); latest.goal!.revision!.value = 2n;
    latest.pairedWorkers.push(create(CollaborationGoalTreeSchema, { pairedWorkers: [{ workerId: "concurrent", label: "Review-2", state: "ready" }] }).pairedWorkers[0]!);
    const submit = vi.fn(async (_: CollaborationGoalTree, label: string) => { if (label === "review") throw taken; return label; });
    const refresh = vi.fn(async () => latest);
    await expect(createMobileWorkerWithAvailableLabel("review", first, refresh, submit)).resolves.toBe("review-3");
    expect(submit.mock.calls.map(([goal, label]) => [goal.goal?.revision?.value, label])).toEqual([[1n, "review"], [2n, "review-3"]]);
    expect(refresh).toHaveBeenCalledOnce();
    const other = team(); other.goal!.leadSessionId = "other-task";
    await expect(createMobileWorkerWithAvailableLabel("review", first, async () => other, async () => { throw taken; })).rejects.toThrow("original collaboration Goal changed");
  });
  it.each([reserving, new ConnectError("DUPLICATE_LABEL", Code.AlreadyExists), new ConnectError("Worker response lost", Code.Unavailable)])(
    "keeps the original write count when admission is incomplete or ambiguous", async error => {
      const refresh = vi.fn(async () => team()), submit = vi.fn(async () => { throw error; });
      await expect(createMobileWorkerWithAvailableLabel("review", team(), refresh, submit)).rejects.toBe(error);
      expect(submit).toHaveBeenCalledOnce(); expect(refresh).not.toHaveBeenCalled();
    });
  it("bounds competing confirmed rejections even when the displayed roster lags the service", async () => {
    const labels: string[] = [];
    await expect(createMobileWorkerWithAvailableLabel("review", team(), async () => team(), async (_, label) => { labels.push(label); throw taken; })).rejects.toBe(taken);
    expect(new Set(labels).size).toBe(20); expect(labels.at(-1)).toBe("review-20");
  });
});
