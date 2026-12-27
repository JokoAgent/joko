import { rmSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AutomationPermissionState,
  CapabilitySupport,
  ComputerAutomationRuntimeState,
  ComputerAutomationUpdatePhase
} from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ComputerAutomationSettingsController,
  type ComputerAutomationProbe,
  type ComputerAutomationRuntime,
  type ComputerAutomationUpdateCheck
} from "./computer-automation-settings.js";

import { startComputerDriverMaintenance } from "./computer-driver-maintenance.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("ComputerAutomationSettingsController", () => {
  it("keeps opt-in separate from installed and runtime readiness", async () => {
    const fixture = createFixture({ probe: readyProbe({ daemonRunning: false, ready: false }) });
    await fixture.controller.probe(true);
    expect(fixture.controller.snapshot()).toMatchObject({
      enabled: false,
      installed: true,
      daemonRunning: false,
      ready: false,
      runtimeState: ComputerAutomationRuntimeState.DISABLED
    });
  });

  it("installs missing runtime before persisting enable and refreshes only future generations", async () => {
    const fixture = createFixture({
      probe: missingProbe(),
      afterInstall: readyProbe(),
      refreshGeneration: async () => { fixture.calls.push("refresh"); }
    });
    const updated = await fixture.controller.setEnabled(true);
    expect(fixture.calls).toEqual(["probe", "install", "probe", "refresh"]);
    expect(updated).toMatchObject({
      enabled: true,
      support: CapabilitySupport.SUPPORTED,
      installed: true,
      ready: true,
      accessibilityPermission: AutomationPermissionState.NOT_REQUIRED
    });
    expect(fixture.store.getSetting("service", "orchestrator", "settings.automation.computer").value)
      .toEqual({ format: 1, enabled: true });
  });

  it("runs the system permission flow before refusing an incomplete enable", async () => {
    const fixture = createFixture({
      probe: readyProbe({
        platform: "darwin",
        accessibilityPermission: "missing",
        screenRecordingPermission: "granted",
        ready: false,
        failureReason: "Accessibility permission is required."
      })
    });
    await expect(fixture.controller.setEnabled(true)).rejects.toThrow("Accessibility permission is required");
    expect(fixture.controller.enabled()).toBe(false);
    expect(fixture.calls).toEqual(["probe", "permission:all", "probe"]);
  });

  it("installs, grants required system access, and persists one macOS enable flow", async () => {
    const fixture = createFixture({
      probe: missingProbe({ platform: "darwin" }),
      afterInstall: readyProbe({
        platform: "darwin",
        accessibilityPermission: "missing",
        screenRecordingPermission: "missing",
        screenRecordingCapturable: false,
        ready: false
      }),
      afterPermission: readyProbe({ platform: "darwin" })
    });
    const updated = await fixture.controller.setEnabled(true);
    expect(fixture.calls).toEqual(["probe", "install", "probe", "permission:all", "probe"]);
    expect(updated.enabled).toBe(true);
    expect(updated.ready).toBe(true);
  });

  it("routes explicit permission requests and refreshes the cached projection", async () => {
    const fixture = createFixture({
      probe: readyProbe({
        platform: "darwin",
        accessibilityPermission: "missing",
        screenRecordingPermission: "missing",
        ready: false
      }),
      afterPermission: readyProbe({ platform: "darwin" })
    });
    const updated = await fixture.controller.requestPermission("accessibility");
    expect(fixture.calls).toEqual(["permission:accessibility", "probe"]);
    expect(updated.accessibilityPermission).toBe(AutomationPermissionState.GRANTED);
  });

  it("opens a fixed permission capability separately and forwards cancellation immediately", async () => {
    const cancelPermissionRequest = vi.fn();
    const fixture = createFixture({
      probe: readyProbe({ platform: "darwin" }),
      cancelPermissionRequest
    });

    await fixture.controller.openPermissionSettings("accessibility");
    fixture.controller.cancelPermissionRequest();

    expect(fixture.calls).toEqual(["open-settings:accessibility"]);
    expect(cancelPermissionRequest).toHaveBeenCalledOnce();
  });

  it("publishes runtime readiness changes to sessions created after a probe", async () => {
    const fixture = createFixture({
      probe: readyProbe(),
      refreshGeneration: async () => { fixture.calls.push("refresh"); }
    });
    await fixture.controller.setEnabled(true);
    fixture.calls.length = 0;
    fixture.setProbe(readyProbe({ daemonRunning: false, ready: false, failureReason: "Driver stopped." }));

    await fixture.controller.probe(true);

    expect(fixture.calls).toEqual(["probe", "refresh"]);
    expect(fixture.controller.availableForNewSessions()).toBe(false);
  });

  it("keeps update discovery quiet and completes a version-pinned runtime update with progress", async () => {
    const fixture = createFixture({
      probe: readyProbe({ driverVersion: "1.2.3" }),
      updateCheck: {
        currentVersion: "1.2.3",
        latestVersion: "1.3.0",
        updateAvailable: true,
        updating: false
      },
      afterUpdate: readyProbe({ driverVersion: "1.3.0" })
    });
    await fixture.controller.probe();

    await expect(fixture.controller.checkForUpdate()).resolves.toMatchObject({
      currentVersion: "1.2.3",
      latestVersion: "1.3.0",
      updateAvailable: true,
      updating: false
    });
    expect(fixture.controller.snapshot()).toMatchObject({
      updateCurrentVersion: "1.2.3",
      updateLatestVersion: "1.3.0",
      updateAvailable: true,
      updateInProgress: false,
      updatePhase: ComputerAutomationUpdatePhase.UNSPECIFIED
    });
    const phases: string[] = [];
    await expect(fixture.controller.updateDriver({
      onProgress: (progress) => phases.push(progress.phase)
    })).resolves.toMatchObject({ driverVersion: "1.3.0" });

    expect(fixture.calls).toEqual(["probe", "check-update", "update", "probe"]);
    expect(phases).toEqual(["downloading", "installing", "done"]);
    expect(fixture.controller.updateSnapshot()).toEqual({ updateAvailable: false, updating: false });
    expect(fixture.controller.snapshot()).toMatchObject({
      updateCurrentVersion: "1.3.0",
      updateAvailable: false,
      updateInProgress: false,
      updatePhase: ComputerAutomationUpdatePhase.DONE
    });
  });
});

describe("primary Desktop driver maintenance", () => {
  const minute = 60_000;
  const before = readyProbe({ platform: "darwin" });
  const updated = {
    kind: "updated" as const, fromVersion: "1.2.3", version: "1.3.0", permissionsNeedAttention: true,
    status: readyProbe({ platform: "darwin", driverVersion: "1.3.0", screenRecordingPermission: "missing",
      screenRecordingCapturable: false, ready: false })
  };

  it("uses separate busy, check failure and jittered delays and limits installation failures per target", async () => {
    vi.useFakeTimers();
    const attempts: boolean[][] = [];
    const scheduler = startComputerDriverMaintenance(async (_signal, skip) => {
      attempts.push([skip("1.3.0"), skip("1.4.0")]);
      switch (attempts.length) {
        case 1: return { kind: "busy" };
        case 2: throw new Error("offline");
        case 3: case 4: return { kind: "install_failed", version: "1.3.0" };
        default: return { kind: "current" };
      }
    }, () => 0.5);
    for (const [index, delay] of [7.5, 15, 60, 375, 375].entries()) {
      await vi.advanceTimersByTimeAsync(delay * minute - 1);
      expect(attempts).toHaveLength(index);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts.at(-1)).toEqual([index === 4, false]);
    }
    await scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not install or activate an unused tool, even after the first timer", async () => {
    const updateWhileIdle = vi.fn<NonNullable<ComputerAutomationRuntime["updateWhileIdle"]>>();
    const { controller, calls } = createFixture({ probe: before, updateWhileIdle });
    expect(controller.snapshot().autoUpdateMonitored).toBe(false);
    vi.useFakeTimers();
    controller.startMaintenance();
    controller.startMaintenance();
    expect(controller.snapshot().autoUpdateMonitored).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(updateWhileIdle).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    await controller.stopMaintenance();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("publishes progress and a scoped permission receipt, joins once, and only changes future generations", async () => {
    let finish!: () => void;
    const installer = new Promise<void>(resolve => { finish = resolve; });
    const refreshGeneration = vi.fn(async () => {});
    const { controller, calls, setProbe } = createFixture({
      probe: before, refreshGeneration,
      updateWhileIdle: async ({ onProgress }) => {
        onProgress?.({ phase: "downloading", downloadedBytes: 3, totalBytes: 15 });
        await installer;
        onProgress?.({ phase: "done", downloadedBytes: null, totalBytes: null });
        return updated;
      }
    });
    const original = await controller.setEnabled(true);
    const events: string[] = [];
    const stop = controller.subscribe(() => events.push(controller.snapshot().driverVersion));
    vi.useFakeTimers();
    controller.startMaintenance();
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(controller.snapshot()).toMatchObject({
      updateInProgress: true, updateDownloadedBytes: 3n, updateTotalBytes: 15n, driverVersion: "1.2.3"
    });
    const joined = controller.updateDriver({ joinOnly: true });
    finish();
    await expect(joined).resolves.toMatchObject({
      version: original.version, enabled: true, updateInProgress: false, ready: false, driverVersion: "1.3.0",
      lastAutoUpdate: { fromVersion: "1.2.3", version: "1.3.0", permissionsNeedAttention: true,
        at: { seconds: BigInt(Math.floor(Date.now() / 1000)) } }
    });
    expect(events).toEqual(["1.2.3", "1.2.3", "1.3.0"]);
    expect(refreshGeneration).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["probe"]);
    stop();
    setProbe(readyProbe({ driverVersion: "1.4.0" }));
    expect((await controller.probe()).lastAutoUpdate).toBeUndefined();
    expect(events).toHaveLength(3);
    await controller.stopMaintenance();
  });

  it("lets a foreground disable preempt the network check, then drains a late completion on shutdown", async () => {
    const signals: AbortSignal[] = [];
    const { controller } = createFixture({
      probe: before, updateWhileIdle: async ({ signal, onProgress }) => {
        signals.push(signal!);
        await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
        onProgress?.({ phase: "installing", downloadedBytes: null, totalBytes: null });
        return updated;
      }
    });
    await controller.setEnabled(true);
    vi.useFakeTimers();
    controller.startMaintenance();
    await vi.advanceTimersByTimeAsync(10 * minute);
    await expect(controller.setEnabled(false)).resolves.toMatchObject({ enabled: false, driverVersion: "1.2.3" });
    expect(signals[0]?.aborted).toBe(true);
    await controller.setEnabled(true);
    await vi.advanceTimersByTimeAsync(15 * minute);
    expect(signals).toHaveLength(2);
    const observer = vi.fn();
    controller.subscribe(observer);
    await controller.stopMaintenance();
    expect(signals[1]?.aborted).toBe(true);
    expect(observer).not.toHaveBeenCalled();
    expect(controller.snapshot().lastAutoUpdate).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

function createFixture(options: {
  readonly updateWhileIdle?: ComputerAutomationRuntime["updateWhileIdle"];
  readonly probe: ComputerAutomationProbe;
  readonly afterInstall?: ComputerAutomationProbe;
  readonly afterPermission?: ComputerAutomationProbe;
  readonly updateCheck?: ComputerAutomationUpdateCheck;
  readonly afterUpdate?: ComputerAutomationProbe;
  readonly refreshGeneration?: () => Promise<void>;
  readonly cancelPermissionRequest?: () => void;
}) {
  const root = mkdtempSync(join(tmpdir(), "joko-computer-automation-"));
  const store = new OperationalStore(join(root, "operational.sqlite"));
  const calls: string[] = [];
  let probe = options.probe;
  const runtime: ComputerAutomationRuntime = {
    updateWhileIdle: options.updateWhileIdle,
    async probe() {
      calls.push("probe");
      return probe;
    },
    async install() {
      calls.push("install");
      probe = options.afterInstall ?? probe;
    },
    async requestPermission(permission) {
      calls.push(`permission:${permission}`);
      probe = options.afterPermission ?? probe;
    },
    async openPermissionSettings(permission) {
      calls.push(`open-settings:${permission}`);
    },
    ...(options.cancelPermissionRequest === undefined
      ? {}
      : { cancelPermissionRequest: options.cancelPermissionRequest }),
    async checkForUpdate() {
      calls.push("check-update");
      return options.updateCheck ?? { updateAvailable: false, updating: false };
    },
    async updateDriver(updateOptions) {
      calls.push("update");
      updateOptions?.onProgress?.({ phase: "downloading", downloadedBytes: 10, totalBytes: 20 });
      updateOptions?.onProgress?.({ phase: "installing", downloadedBytes: null, totalBytes: 20 });
      probe = options.afterUpdate ?? probe;
      updateOptions?.onProgress?.({ phase: "done", downloadedBytes: null, totalBytes: null });
    }
  };
  const controller = new ComputerAutomationSettingsController({
    store,
    runtime,
    now: () => Date.now(),
    refreshGeneration: options.refreshGeneration
  });
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { controller, store, calls, setProbe: (value: ComputerAutomationProbe) => { probe = value; } };
}

function readyProbe(overrides: Partial<ComputerAutomationProbe> = {}): ComputerAutomationProbe {
  return {
    support: "supported",
    installed: true,
    driverVersion: "1.2.3",
    daemonRunning: true,
    accessibilityPermission: "granted",
    screenRecordingPermission: "granted",
    screenRecordingCapturable: true,
    ready: true,
    platform: "win32",
    ...overrides
  };
}

function missingProbe(overrides: Partial<ComputerAutomationProbe> = {}): ComputerAutomationProbe {
  return {
    support: "upstreamMissing",
    supportReason: "Driver not installed.",
    installed: false,
    daemonRunning: false,
    accessibilityPermission: "notRequired",
    screenRecordingPermission: "notRequired",
    screenRecordingCapturable: false,
    ready: false,
    platform: "win32",
    ...overrides
  };
}
