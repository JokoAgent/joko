import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { DesktopUpdateRelaunchResult, DesktopUpdateStatus } from "../src/channels.js";
import {
  DESKTOP_UPDATE_AUTO_RELAUNCH_BUSY_QUIET_MS,
  DESKTOP_UPDATE_AUTO_RELAUNCH_RESUME_COOLDOWN_MS,
  createDesktopUpdateAutoRelaunchPolicy,
  getDesktopUpdateAutoRelaunchBlockReason,
  isDesktopUpdateActivityQuietForAutoRelaunch,
  type DesktopUpdateAutoRelaunchClock,
  type DesktopUpdateIdleState
} from "../src/update-auto-relaunch.js";
import { createUpdateRelaunchPresentation, hasUpdateRelaunchPresentation, recordUpdateRelaunchPresentation } from "../src/update-relaunch-presentation.js";

describe("macOS update relaunch presentation", () => {
  it("keeps recovery bound to the exact installed version across process starts", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-update-presentation-"));
    const path = join(root, "receipt", "launch.json");
    try {
      const marker = { sourceVersion: "1.2.3", targetVersion: "1.2.4", issuedAt: 1_000 };
      await recordUpdateRelaunchPresentation(path, marker);
      await expect(hasUpdateRelaunchPresentation(path, "1.2.3", 1_100)).resolves.toBe(false);
      await expect(hasUpdateRelaunchPresentation(path, "1.2.4", 1_150)).resolves.toBe(true);
      await expect(hasUpdateRelaunchPresentation(path, "1.2.4", 1_200)).resolves.toBe(true);
      await expect(hasUpdateRelaunchPresentation(path, "1.3.0", 1_300)).resolves.toBe(false);
      await expect(hasUpdateRelaunchPresentation(path, "1.2.4", 1_350)).resolves.toBe(false);
      await recordUpdateRelaunchPresentation(path, marker);
      await expect(hasUpdateRelaunchPresentation(path, "1.2.4", 1_000 + 25 * 60 * 60 * 1000)).resolves.toBe(false);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("defers the original window until unlock, honors relock, and cancels recovery after focus", () => {
    vi.useFakeTimers();
    try {
      let screen: DesktopUpdateIdleState = "locked", focused = false;
      const present = vi.fn(), settled = vi.fn();
      const recovery = createUpdateRelaunchPresentation({ readScreen: () => screen, current: () => true,
        focused: () => focused, present, settled });
      recovery.ready();
      expect(recovery.canPresent()).toBe(false);
      vi.advanceTimersByTime(5_000);
      expect(present).not.toHaveBeenCalled();
      focused = true;
      recovery.focused();
      expect(settled).not.toHaveBeenCalled();
      focused = false;
      screen = "active";
      recovery.unlocked();
      vi.advanceTimersByTime(500);
      screen = "locked";
      recovery.locked();
      vi.advanceTimersByTime(5_000);
      expect(present).not.toHaveBeenCalled();
      screen = "active";
      recovery.unlocked();
      vi.advanceTimersByTime(750);
      expect(present).toHaveBeenCalledOnce();
      focused = true;
      recovery.focused();
      vi.advanceTimersByTime(5_000);
      expect(present).toHaveBeenCalledOnce();
      expect(settled).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("keeps a lock event authoritative across ready and activation with a stale idle sample", () => {
    vi.useFakeTimers();
    try {
      const present = vi.fn(), settled = vi.fn();
      const recovery = createUpdateRelaunchPresentation({ readScreen: () => "idle", current: () => true,
        focused: () => false, present, settled });
      recovery.locked();
      recovery.ready();
      expect(recovery.canPresent()).toBe(false);
      vi.advanceTimersByTime(3_000);
      expect(present).not.toHaveBeenCalled();
      recovery.unlocked();
      vi.advanceTimersByTime(750);
      expect(present).toHaveBeenCalledOnce();
      recovery.locked();
      expect(recovery.canPresent()).toBe(false);
      vi.advanceTimersByTime(3_000);
      expect(present).toHaveBeenCalledOnce();
      recovery.unlocked();
      vi.advanceTimersByTime(3_000);
      expect(present).toHaveBeenCalledTimes(4);
      expect(settled).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("does not steal focus back after a genuine focus before ready or before the next retry", () => {
    vi.useFakeTimers();
    try {
      for (const beforeReady of [true, false]) {
        let focused = false;
        const present = vi.fn(), settled = vi.fn();
        const recovery = createUpdateRelaunchPresentation({ readScreen: () => "active", current: () => true,
          focused: () => focused, present, settled });
        if (!beforeReady) recovery.ready();
        focused = true;
        recovery.focused();
        focused = false;
        if (beforeReady) {
          expect(settled).not.toHaveBeenCalled();
          recovery.ready();
        }
        vi.advanceTimersByTime(3_000);
        expect(present).not.toHaveBeenCalled();
        expect(settled).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally { vi.useRealTimers(); }
  });

  it("pauses on an unknown lock state and bounds presentation retries after unlock", () => {
    vi.useFakeTimers();
    try {
      const present = vi.fn(), settled = vi.fn();
      const recovery = createUpdateRelaunchPresentation({ readScreen: () => "unknown", current: () => true,
        focused: () => false, present, settled });
      recovery.ready();
      vi.advanceTimersByTime(5_000);
      expect(present).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      recovery.unlocked();
      vi.advanceTimersByTime(5_000);
      expect(present).toHaveBeenCalledTimes(3);
      expect(settled).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("desktop idle auto-relaunch policy", () => {
  it("requires a present sixty-second-old authority timestamp at the final native boundary", () => {
    expect(isDesktopUpdateActivityQuietForAutoRelaunch({
      blocksShutdown: false,
      lastBlockingActivityAtMs: 0
    }, 60_000)).toBe(true);
    expect(isDesktopUpdateActivityQuietForAutoRelaunch({ blocksShutdown: false }, 60_000)).toBe(false);
    expect(isDesktopUpdateActivityQuietForAutoRelaunch({
      blocksShutdown: false,
      lastBlockingActivityAtMs: 1
    }, 60_000)).toBe(false);
    expect(isDesktopUpdateActivityQuietForAutoRelaunch({
      blocksShutdown: true,
      lastBlockingActivityAtMs: 0
    }, 60_000)).toBe(false);
  });
  it("applies the complete cheap, activity, idle, and screen-state gates", () => {
    const base = {
      enabled: true,
      isPackaged: true,
      status: { status: "ready", version: "2.0.0" } as DesktopUpdateStatus,
      relaunching: false,
      busy: false,
      idleTimeSeconds: 600,
      idleState: "idle" as const,
      nowMs: 100_000,
      lastBusyAtMs: null,
      lastResumeAtMs: null
    };
    expect(getDesktopUpdateAutoRelaunchBlockReason(base)).toBeNull();
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, enabled: false })).toBe("disabled");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, isPackaged: false })).toBe("development");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, status: { status: "checking" } })).toBe("not-ready");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, relaunching: true })).toBe("relaunching");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, busy: true })).toBe("busy");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, lastBusyAtMs: 99_999 })).toBe("recent-busy");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, lastResumeAtMs: 99_999 })).toBe("recent-resume");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, idleState: "unknown" })).toBe("screen-state-unknown");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, idleState: "active" })).toBe("user-active");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, idleTimeSeconds: 599 })).toBe("user-active");
    expect(getDesktopUpdateAutoRelaunchBlockReason({ ...base, idleState: "locked" })).toBeNull();
  });

  it("uses Orchestrator's durable last-activity timestamp without adding a synthetic quiet delay", async () => {
    const fixture = policyFixture();
    fixture.clock.nowMs = 120_000;
    fixture.probe.mockResolvedValue({ blocksShutdown: false, lastBlockingActivityAtMs: 1_000 });

    await expect(fixture.policy.evaluate("ready")).resolves.toBe("accepted");
    expect(fixture.request).toHaveBeenCalledOnce();
  });

  it("honors recent blocking activity and waits for the full sixty-second quiet period", async () => {
    const fixture = policyFixture();
    fixture.clock.nowMs = 100_000;
    fixture.probe.mockResolvedValue({ blocksShutdown: false, lastBlockingActivityAtMs: 90_000 });
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("recent-busy");
    expect(fixture.request).not.toHaveBeenCalled();

    fixture.clock.nowMs = 90_000 + DESKTOP_UPDATE_AUTO_RELAUNCH_BUSY_QUIET_MS;
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("accepted");
  });

  it("records an apply-boundary busy verdict and cannot retry inside the quiet period", async () => {
    const fixture = policyFixture();
    fixture.clock.nowMs = 100_000;
    fixture.probe.mockResolvedValue({ blocksShutdown: false, lastBlockingActivityAtMs: 1_000 });
    fixture.request.mockResolvedValueOnce({ accepted: false, reason: "busy" });
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("busy");

    fixture.clock.nowMs += 30_000;
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("recent-busy");
    expect(fixture.request).toHaveBeenCalledOnce();
    fixture.clock.nowMs += 30_000;
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("accepted");
  });

  it("re-snapshots ready and enabled state after the asynchronous authority probe", async () => {
    const fixture = policyFixture();
    const activity = deferred<{ blocksShutdown: boolean; lastBlockingActivityAtMs?: number }>();
    fixture.probe.mockReturnValue(activity.promise);
    const evaluation = fixture.policy.evaluate("poll");
    fixture.status = { status: "idle", availability: "available" };
    activity.resolve({ blocksShutdown: false, lastBlockingActivityAtMs: 0 });
    await expect(evaluation).resolves.toBe("not-ready");
    expect(fixture.request).not.toHaveBeenCalled();
  });

  it.each(["unlock", "input", "unknown", "disabled", "disposed", "busy", "locked"])(
    "rechecks %s during the final automatic apply handoff", async event => {
      const fixture = policyFixture();
      const dispatch = vi.fn();
      fixture.request.mockImplementationOnce(async stillIdle => {
        await Promise.resolve();
        if (event === "unlock") fixture.events.emit("unlock-screen");
        if (event === "input") fixture.idleTimeSeconds = 1;
        if (event === "unknown") fixture.idleState = "unknown";
        if (event === "disabled") fixture.enabled = false;
        if (event === "disposed") fixture.policy.dispose();
        if (event === "busy") fixture.policy.notifyBusyStateChanged();
        if (event === "locked") fixture.idleState = "locked";
        if (!stillIdle()) return { accepted: false, reason: "busy" };
        dispatch();
        return { accepted: true };
      });
      await expect(fixture.policy.evaluate("poll")).resolves.toBe(event === "locked" ? "accepted" : "busy");
      expect(dispatch).toHaveBeenCalledTimes(event === "locked" ? 1 : 0);
    });

  it("fails unknown activity and screen state closed while allowing a locked idle screen", async () => {
    const fixture = policyFixture();
    fixture.probe.mockRejectedValueOnce(new Error("authority unavailable"));
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("busy");
    fixture.clock.nowMs += DESKTOP_UPDATE_AUTO_RELAUNCH_BUSY_QUIET_MS;
    fixture.probe.mockResolvedValue({ blocksShutdown: false, lastBlockingActivityAtMs: 0 });
    fixture.idleState = "unknown";
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("screen-state-unknown");
    fixture.idleState = "locked";
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("accepted");
  });

  it("coalesces evaluations, commits only once, and disposes polling and power listeners", async () => {
    const fixture = policyFixture();
    const activity = deferred<{ blocksShutdown: boolean; lastBlockingActivityAtMs?: number }>();
    fixture.probe.mockReturnValue(activity.promise);
    const first = fixture.policy.evaluate("status-ready");
    const second = fixture.policy.evaluate("poll");
    expect(second).toBe(first);
    activity.resolve({ blocksShutdown: false, lastBlockingActivityAtMs: 0 });
    await expect(first).resolves.toBe("accepted");
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("relaunching");
    expect(fixture.request).toHaveBeenCalledOnce();

    expect(fixture.events.listenerCount("resume")).toBe(1);
    fixture.policy.dispose();
    fixture.policy.dispose();
    expect(fixture.events.listenerCount("resume")).toBe(0);
    expect(fixture.clock.clearInterval).toHaveBeenCalledOnce();
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("disposed");
  });

  it("enforces resume cooldown", async () => {
    const fixture = policyFixture();
    fixture.clock.nowMs = 100_000;
    fixture.events.emit("resume");
    await flushAsync();
    expect(fixture.request).not.toHaveBeenCalled();
    fixture.clock.nowMs += DESKTOP_UPDATE_AUTO_RELAUNCH_RESUME_COOLDOWN_MS - 1;
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("recent-resume");
    fixture.clock.nowMs += 1;
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("accepted");
  });

  it("fails closed when the activity authority omits its durable timestamp", async () => {
    const fixture = policyFixture();
    fixture.probe.mockResolvedValue({ blocksShutdown: false });
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("busy");
    fixture.clock.nowMs += DESKTOP_UPDATE_AUTO_RELAUNCH_BUSY_QUIET_MS * 2;
    await expect(fixture.policy.evaluate("poll")).resolves.toBe("busy");
    expect(fixture.request).not.toHaveBeenCalled();
  });
});

type ActivityDecision = { readonly blocksShutdown: boolean; readonly lastBlockingActivityAtMs?: number };
type MutableClock = DesktopUpdateAutoRelaunchClock & {
  nowMs: number;
  readonly clearInterval: ReturnType<typeof vi.fn<(handle: unknown) => void>>;
};

function policyFixture() {
  const events = new EventEmitter();
  const clock: MutableClock = {
    nowMs: 100_000,
    now: () => clock.nowMs,
    setInterval: vi.fn(() => ({ kind: "poll" })),
    clearInterval: vi.fn()
  };
  const probe = vi.fn<() => Promise<ActivityDecision>>(async () => ({
    blocksShutdown: false,
    lastBlockingActivityAtMs: 0
  }));
  const request = vi.fn<(stillIdle: () => boolean) => Promise<DesktopUpdateRelaunchResult>>(async () => ({ accepted: true }));
  const fixture = {
    status: { status: "ready", version: "2.0.0" } as DesktopUpdateStatus,
    enabled: true,
    idleTimeSeconds: 600,
    idleState: "idle" as DesktopUpdateIdleState,
    events,
    clock,
    probe,
    request,
    policy: undefined as unknown as ReturnType<typeof createDesktopUpdateAutoRelaunchPolicy>
  };
  fixture.policy = createDesktopUpdateAutoRelaunchPolicy({
    isPackaged: true,
    getEnabled: () => fixture.enabled,
    getStatus: () => fixture.status,
    isRelaunching: () => false,
    probeActivity: probe,
    readIdleTimeSeconds: () => fixture.idleTimeSeconds,
    readIdleState: () => fixture.idleState,
    requestRelaunch: request,
    powerEvents: {
      on: (event, listener) => events.on(event, listener),
      removeListener: (event, listener) => events.removeListener(event, listener)
    },
    clock
  });
  return fixture;
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}
