import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeHostProviderRetryableError, type CodeHostProviderResult } from "@joko/code-host";
import { OperationalStore } from "@joko/store";
import { ScheduleCoordinator } from "./schedule-coordinator.js";
import type { SchedulePreRunHookInput, SchedulePreRunHookResult } from "./schedule-pre-run-hook.js";
import type { SessionHost } from "./session-host.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function prResult(): CodeHostProviderResult {
  return {
    state: "open",
    draft: false,
    title: "Adaptive PR",
    headBranch: "feat/adaptive",
    checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
    activity: { headSha: "abc123", checks: ["a:pass", "b:pass"], mergeState: "CLEAN" }
  };
}

async function createAdaptiveFixture(options: {
  readonly executePreRunHook: (input: SchedulePreRunHookInput) => Promise<SchedulePreRunHookResult>;
  readonly getPullRequest: (url: string) => Promise<CodeHostProviderResult>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "joko-pr-adaptive-"));
  const store = new OperationalStore(join(dir, "store.db"));
  let clock = 1_000_000;
  store.upsertBackend({
    id: "pi",
    adapterKind: "fixture",
    displayName: "Pi",
    version: "1",
    instanceGeneration: 0,
    health: "healthy",
    installationState: "installed",
    authenticationState: "not_required",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-1",
    backendId: "pi",
    displayName: "Target 1",
    workspaceRoot: dir,
    managed: false,
    trusted: true
  });
  store.createSession({
    id: "session-1",
    targetId: "target-1",
    backendId: "pi",
    binding: { opaqueRef: "ref", nativeSessionId: "nat", generation: 1 },
    title: "PR Task",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    archived: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 1
  });

  const host = {
    canFollowPullRequestInTask: () => true,
    assertSessionLifecycleIdle: () => undefined,
    onRunLifecycle: () => () => undefined,
    scheduledExecutionTarget: () => store.getTarget("target-1").descriptor
  } as unknown as SessionHost;

  const coordinator = new ScheduleCoordinator(store, host, {
    now: () => clock,
    tickMs: 60_000,
    heartbeatLeaseMs: 24 * 60 * 60_000,
    executePreRunHook: options.executePreRunHook,
    validatePreRunHookBinding: async () => "echo skip",
    pullRequestProviders: () => [{
      capability: "code-host.pull-request",
      minimumTimeToLiveMs: 60_000,
      supports: () => true,
      getPullRequest: async (reference) => options.getPullRequest(reference.webUrl)
    }]
  });
  coordinator.start();
  // Let start()'s initial asynchronous tick settle before tests drive explicit ticks.
  await new Promise<void>((resolve) => setImmediate(resolve));

  cleanups.push(() => {
    coordinator.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const addPrSchedule = (id: string, prUrl: string, nextRunAt: number, expireAt?: number) =>
    store.upsertSchedule({
      id,
      name: `PR ${id}`,
      kind: "interval",
      anchorAt: 1_000_000,
      expression: "300000", // 5 minutes
      nextRunAt,
      now: 1_000_000,
      timezone: "UTC",
      enabled: true,
      sessionMode: "bound",
      sessionId: "session-1",
      targetId: "target-1",
      backendId: "pi",
      prompt: { text: "Check PR", images: [], files: [], mentions: [], disposition: "prompt" },
      overlapPolicy: "skip",
      misfirePolicy: "skip",
      executionSnapshot: {
        useWorktree: false,
        refreshWorktreeRemote: false,
        scheduler: {
          format: 1,
          silentWhenIdle: false,
          notify: { desktop: false },
          executionMode: "agent",
          preRunHook: { command: "echo skip", filePath: join(dir, "check.mjs") },
          followPullRequest: { url: prUrl, change: "any" },
          ...(expireAt === undefined ? {} : { expireAt })
        }
      }
    });

  return {
    store,
    coordinator,
    addPrSchedule,
    now: () => clock,
    setClock(value: number) { clock = value; },
    advance(ms: number) { clock += ms; }
  };
}

describe("PR-associated adaptive polling and degradation rearm", () => {
  it("applies NEXT_CHECK_AT on healthy PR timed checks and immediately rearms only the degraded PR on listener failure", async () => {
    const pr42 = "https://github.com/acme/repo/pull/42";
    const pr99 = "https://github.com/acme/repo/pull/99";
    let failPr42 = false;
    const seenHealthyFlags: Array<{ scheduleId: string; healthy?: boolean }> = [];

    const f = await createAdaptiveFixture({
      getPullRequest: async (url) => {
        if (url === pr42 && failPr42) throw new CodeHostProviderRetryableError(60_000);
        return prResult();
      },
      executePreRunHook: async (input) => {
        seenHealthyFlags.push({
          scheduleId: input.stdinPayload.scheduleId,
          healthy: input.pullRequestListenerHealthy
        });
        return {
          status: "skipped",
          decision: "skip",
          exitCode: 2,
          durationMs: 5,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          nextCheckAt: f.now() + 30 * 60_000 // defer 30 minutes
        };
      }
    });

    // Both schedules due at 1_300_000 (5 min after anchor 1_000_000).
    f.addPrSchedule("sched-42", pr42, 1_300_000);
    f.addPrSchedule("sched-99", pr99, 1_300_000);

    // First tick at 1_300_000: watcher polls successfully (marking both PRs healthy), then timed hooks skip with +30m backoff.
    f.setClock(1_300_000);
    await f.coordinator.tick();
    expect(seenHealthyFlags).toContainEqual({ scheduleId: "sched-42", healthy: true });
    expect(seenHealthyFlags).toContainEqual({ scheduleId: "sched-99", healthy: true });
    expect(f.store.getSchedule("sched-42").nextRunAt).toBe(1_300_000 + 30 * 60_000);
    expect(f.store.getSchedule("sched-99").nextRunAt).toBe(1_300_000 + 30 * 60_000);

    // Advance 65s and degrade ONLY pr42's watcher: sched-42 must immediately rearm back to normal 5m cadence (1_600_000),
    // while unaffected sched-99 stays deferred at +30m.
    failPr42 = true;
    f.advance(65_000);
    await f.coordinator.tick();

    await vi.waitFor(() => {
      expect(f.store.getSchedule("sched-42").nextRunAt).toBe(1_600_000);
    });
    expect(f.store.getSchedule("sched-99").nextRunAt).toBe(1_300_000 + 30 * 60_000);
  });

  it("discards a stale in-flight NEXT_CHECK_AT hint if the PR listener degrades before the pre-run hook completes", async () => {
    const pr42 = "https://github.com/acme/repo/pull/42";
    let releaseHook!: () => void;
    const hookStarted = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    let resolveHookResult!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      resolveHookResult = resolve;
    });

    const f = await createAdaptiveFixture({
      getPullRequest: async () => prResult(),
      executePreRunHook: async () => {
        releaseHook();
        await hookGate;
        return {
          status: "skipped",
          decision: "skip",
          exitCode: 2,
          durationMs: 10,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          nextCheckAt: f.now() + 45 * 60_000
        };
      }
    });

    f.addPrSchedule("sched-inflight", pr42, 1_300_000);
    f.setClock(1_300_000);
    const tickPromise = f.coordinator.tick();
    await hookStarted;

    // Listener degrades while the pre-run hook is still in flight.
    expect(f.coordinator.rearmDeferredPullRequestSchedules([pr42])).toBe(0);
    resolveHookResult();
    await tickPromise;

    // Stale +45m backoff must be ignored; normal 5-minute cadence applies instead.
    expect(f.store.getSchedule("sched-inflight").nextRunAt).toBe(1_600_000);
  });

  it("respects expireAt bounds and refuses rearm writes after coordinator stop", async () => {
    const pr42 = "https://github.com/acme/repo/pull/42";
    const f = await createAdaptiveFixture({
      getPullRequest: async () => prResult(),
      executePreRunHook: async () => ({
        status: "skipped",
        decision: "skip",
        exitCode: 2,
        durationMs: 5,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        nextCheckAt: f.now() + 60 * 60_000 // beyond expireAt
      })
    });

    // Normal next occurrence at 1_600_000 is before expireAt 1_700_000, while the +60m hint exceeds expireAt.
    f.addPrSchedule("sched-expiring", pr42, 1_300_000, 1_700_000);
    f.setClock(1_300_000);
    await f.coordinator.tick();
    expect(f.store.getSchedule("sched-expiring").nextRunAt).toBe(1_600_000);

    // Stopping coordinator disables rearm writes completely.
    f.addPrSchedule("sched-stopped", pr42, 1_300_000 + 40 * 60_000);
    f.coordinator.stop();
    expect(f.coordinator.rearmDeferredPullRequestSchedules([pr42])).toBe(0);
    expect(f.store.getSchedule("sched-stopped").nextRunAt).toBe(1_300_000 + 40 * 60_000);
  });
});
