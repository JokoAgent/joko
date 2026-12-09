import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostedBackgroundCommandContinuations, type HostedCommandOrigin } from "./hosted-background-command-continuations.js";
import { classifyBackgroundCommand } from "./hosted-background-command-kind.js";

describe("original project background command receipts", () => {
  afterEach(() => vi.useRealTimers());

  it("coalesces natural exits once and withdraws only an observed job from an undispatched batch", () => {
    vi.useFakeTimers();
    const pending = new Map<string, string>();
    const enqueue = vi.fn((_origin: HostedCommandOrigin, operationId: string, text: string) => { pending.set(operationId, text); });
    const owner = new HostedBackgroundCommandContinuations({ enqueue, cancel: id => pending.delete(id) });
    const origin = { sessionId: "task", generation: 1, runId: "run", attemptId: "attempt", operationId: "send", assertCurrent: () => undefined };
    const a = "shell-" + randomUUID(), b = "shell-" + randomUUID();
    const first = owner.register(a, origin, true), second = owner.register(b, origin, true);
    first.exited(0); first.exited(42); second.exited(7);
    vi.advanceTimersByTime(1000);
    const combined = [...pending][0]!;
    expect(enqueue).toHaveBeenCalledTimes(1); expect(combined[1]).toContain(a + " exited (0)"); expect(combined[1]).toContain(b + " exited (7)");
    expect(owner.valid(combined[0], "other-task")).toBe(false); expect(owner.valid(combined[0], "task")).toBe(true);
    first.observed(); first.observed();
    expect(pending.size).toBe(0);
    vi.advanceTimersByTime(1000);
    const remainder = [...pending][0]!;
    expect(remainder[0]).not.toBe(combined[0]); expect(remainder[1]).not.toContain(a); expect(remainder[1]).toContain(b);
    expect(owner.valid(combined[0], "task")).toBe(false); expect(owner.valid(remainder[0], "task")).toBe(true);
    second.close(); vi.advanceTimersByTime(2000);
    expect(pending.size).toBe(0); expect(enqueue).toHaveBeenCalledTimes(2);
    owner.dispose();
  });

  it("suppresses services, stopped commands and completions after the original authority changes", () => {
    vi.useFakeTimers();
    const enqueue = vi.fn(), owner = new HostedBackgroundCommandContinuations({ enqueue, cancel: () => true });
    let active = true;
    const origin = { sessionId: "task", generation: 1, runId: "run", attemptId: "attempt", operationId: "send",
      assertCurrent: () => { if (!active) throw new Error("grant withdrawn"); } };
    const id = () => "shell-" + randomUUID();
    expect(classifyBackgroundCommand("pnpm dev")).toBe("service");
    expect(classifyBackgroundCommand("pnpm --filter dev build")).toBe("work");
    expect(classifyBackgroundCommand("if true; then printf end; fi")).toBe("work");
    owner.register(id(), origin, false).exited(0);
    const killed = owner.register(id(), origin, true); killed.observed(); killed.exited(null);
    const changed = owner.register(id(), origin, true);
    changed.exited(0); active = false;
    vi.advanceTimersByTime(2000);
    expect(enqueue).not.toHaveBeenCalled();
    expect(owner.hasActiveActivity()).toBe(false);
    owner.dispose();
  });

  it("reports active background commands and pending continuation timers as runtime activity", () => {
    vi.useFakeTimers();
    const pending = new Map<string, string>();
    const owner = new HostedBackgroundCommandContinuations({
      enqueue: (_origin, opId, text) => { pending.set(opId, text); },
      cancel: (opId) => pending.delete(opId)
    });
    let current = true;
    const origin: HostedCommandOrigin = {
      sessionId: "task",
      generation: 1,
      runId: "run",
      attemptId: "attempt",
      operationId: "send",
      assertCurrent: () => { if (!current) throw new Error("revoked"); }
    };
    expect(owner.hasActiveActivity()).toBe(false);
    const cmd = owner.register("shell-" + randomUUID(), origin, true);
    expect(owner.hasActiveActivity()).toBe(true);
    cmd.exited(0);
    // Still blocking while continuation debounce timer is pending
    expect(owner.hasActiveActivity()).toBe(true);
    vi.advanceTimersByTime(1000);
    // Enqueued into durable queue; volatile continuation timer is drained
    expect(pending.size).toBe(1);
    expect(owner.hasActiveActivity()).toBe(false);

    const observedCmd = owner.register("shell-" + randomUUID(), origin, true);
    observedCmd.exited(0);
    expect(owner.hasActiveActivity()).toBe(true);
    observedCmd.observed();
    expect(owner.hasActiveActivity()).toBe(false);

    const revokedCmd = owner.register("shell-" + randomUUID(), origin, true);
    expect(owner.hasActiveActivity()).toBe(true);
    current = false;
    expect(owner.hasActiveActivity()).toBe(false);
    revokedCmd.close();
    owner.dispose();
  });
});
