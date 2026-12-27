import { describe, expect, it, vi } from "vitest";
import {
  AWAY_GUARD_PREVIEW_MS,
  AWAY_GUARD_RETRY_MS,
  AwayGuardController,
  awayGuardFailure,
  consoleSessionLocked,
  isAwayGuardDelaySeconds,
  isAwayGuardSupportedPlatform,
  parseWindowsDisplayOffMs,
  type AwayGuardDeps
} from "./away-guard.js";

function pendingCover() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

function createController(overrides: Partial<AwayGuardDeps> = {}) {
  let now = 100_000;
  let enabled = true;
  let screenLocked = false;
  let idleMs: number | null = 0;
  let awayAfterMs = 30_000;
  const keepDisplayAwake = vi.fn();
  const showMasks = vi.fn(async () => undefined);
  const coverNewDisplays = vi.fn(async () => undefined);
  const lockAndHideMasks = vi.fn(async () => undefined);
  const hideMasks = vi.fn();
  const notifyFailure = vi.fn();
  const log = vi.fn();
  const deps: AwayGuardDeps = {
    enabled: () => enabled,
    screenLocked: () => screenLocked,
    msSinceOwnerInput: () => idleMs,
    awayAfterMs: () => awayAfterMs,
    keepDisplayAwake,
    showMasks,
    coverNewDisplays,
    lockAndHideMasks,
    hideMasks,
    notifyFailure,
    now: () => now,
    log,
    ...overrides
  };
  const controller = new AwayGuardController(deps);
  return {
    controller,
    keepDisplayAwake,
    showMasks,
    coverNewDisplays,
    lockAndHideMasks,
    hideMasks,
    notifyFailure,
    advance: (ms: number) => { now += ms; },
    setEnabled: (v: boolean) => { enabled = v; },
    setScreenLocked: (v: boolean) => { screenLocked = v; },
    setIdleMs: (v: number | null) => { idleMs = v; },
    setAwayAfterMs: (v: number) => { awayAfterMs = v; }
  };
}

describe("AwayGuardController", () => {
  it("releases and reacquires the automatic display blocker without ever lifting the mask", async () => {
    let work = false;
    const f = createController({ needsDisplay: () => work });
    await f.controller.tick();
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(false);
    f.advance(30_000);
    f.setIdleMs(30_000);
    await f.controller.tick();
    expect(f.controller.inputShielded).toBe(true);
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(false);
    work = true;
    await f.controller.tick();
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(true);
    work = false;
    await f.controller.tick();
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(false);
    expect(f.controller.inputShielded).toBe(true);
    expect(f.showMasks).toHaveBeenCalledOnce();
    expect(f.hideMasks).not.toHaveBeenCalled();
    await f.controller.activate();
    await f.controller.tick();
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(true);
  });

  it("discards a queued preview if a lock retires it before the windows are created", async () => {
    const f = createController();
    const pending = f.controller.preview();
    f.setScreenLocked(true);
    f.controller.screenLockedNow();
    f.setScreenLocked(false);
    expect(await pending).toBe(false);
    expect(f.showMasks).not.toHaveBeenCalled();
    expect(await f.controller.preview()).toBe(true);
    expect(f.showMasks).toHaveBeenCalledOnce();
  });

  it("covers displays once owner idle exceeds delay, extends onto newly added displays, and stands down on OS lock", async () => {
    const f = createController();
    await f.controller.tick();
    expect(f.showMasks).not.toHaveBeenCalled();
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(true);

    f.advance(29_999);
    f.setIdleMs(29_999);
    await f.controller.tick();
    expect(f.showMasks).not.toHaveBeenCalled();

    f.advance(1);
    f.setIdleMs(30_000);
    await f.controller.tick();
    expect(f.showMasks).toHaveBeenCalledOnce();
    expect(f.controller.inputShielded).toBe(true);

    await f.controller.displaysChanged();
    expect(f.coverNewDisplays).toHaveBeenCalledOnce();

    f.setScreenLocked(true);
    f.controller.screenLockedNow();
    expect(f.hideMasks).toHaveBeenCalledOnce();
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(false);
    expect(f.controller.masked).toBe(false);
  });

  it("locks and ends masks if dynamically covering a newly added display fails", async () => {
    const f = createController();
    f.advance(30_000);
    f.setIdleMs(30_000);
    await f.controller.tick();
    expect(f.controller.inputShielded).toBe(true);

    f.coverNewDisplays.mockRejectedValueOnce(new Error("display bounds missing"));
    await f.controller.displaysChanged();
    expect(f.lockAndHideMasks).toHaveBeenCalledOnce();
    expect(f.controller.masked).toBe(false);
  });

  it("ignores an old screen extension failure after the user has unlocked and started a new cover", async () => {
    let fail!: (error: Error) => void;
    const f = createController({ coverNewDisplays: () => new Promise<void>((_, reject) => { fail = reject; }) });
    await f.controller.activate();
    const extending = f.controller.displaysChanged();
    f.setScreenLocked(true);
    f.controller.screenLockedNow();
    f.setScreenLocked(false);
    await f.controller.activate();
    fail(new Error("DESKTOP_LEASE_EXPIRED"));
    await extending;
    expect(f.lockAndHideMasks).not.toHaveBeenCalled();
    expect(f.controller.inputShielded).toBe(true);
  });

  it("runs a 2-minute preview and releases without locking when preview expires", async () => {
    const f = createController();
    f.setEnabled(false);
    expect(await f.controller.preview()).toBe(true);
    expect(f.controller.inputShielded).toBe(true);
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(true);

    f.advance(AWAY_GUARD_PREVIEW_MS - 1);
    await f.controller.tick();
    expect(f.controller.inputShielded).toBe(true);

    f.advance(1);
    await f.controller.tick();
    expect(f.hideMasks).toHaveBeenCalledOnce();
    expect(f.lockAndHideMasks).not.toHaveBeenCalled();
    expect(f.controller.masked).toBe(false);
  });

  it("keeps a requested privacy screen awake independently of auto-guard until the system locks", async () => {
    const f = createController();
    f.setEnabled(false);
    await f.controller.activate();
    expect(f.controller.inputShielded).toBe(true);
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(true);
    await f.controller.tick();
    expect(f.controller.inputShielded).toBe(true);
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(true);
    f.controller.screenLockedNow();
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(false);
  });

  it.each(["late success", "late failure"])("isolates a replacement cover from a retired manual request and pending disable on %s", async outcome => {
    const first = pendingCover();
    const show = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const f = createController({ showMasks: show });
    const old = f.controller.activate();
    await Promise.resolve();
    const disable = f.controller.lockCover("disabled");
    f.controller.screenLockedNow();
    f.setEnabled(false);
    await f.controller.activate();
    expect(show).toHaveBeenCalledTimes(2);
    if (outcome === "late success") first.resolve();
    else first.reject(new Error("old monitor"));
    await expect(old).rejects.toThrow("DESKTOP_PRIVACY_UNAVAILABLE");
    expect(await disable).toBe(false);
    expect(f.keepDisplayAwake).toHaveBeenLastCalledWith(true);
    f.advance(AWAY_GUARD_PREVIEW_MS + 1);
    await f.controller.tick();
    expect(f.controller.inputShielded).toBe(true);
    expect(f.lockAndHideMasks).not.toHaveBeenCalled();
    expect(f.notifyFailure).not.toHaveBeenCalled();
  });

  it("does not grant a retiring preview the new cover or reset it on the stale preview deadline", async () => {
    const first = pendingCover();
    const show = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const f = createController({ showMasks: show });
    const old = f.controller.preview();
    await Promise.resolve();
    f.controller.masksEnded();
    await f.controller.coverRemoteExit();
    first.resolve();
    expect(await old).toBe(false);
    f.advance(AWAY_GUARD_PREVIEW_MS + 1);
    await f.controller.tick();
    expect(f.controller.inputShielded).toBe(true);
    expect(f.hideMasks).not.toHaveBeenCalled();
  });

  it("waits for the original cover to finish before locking on disable, once", async () => {
    const pending = pendingCover();
    const f = createController({ showMasks: () => pending.promise });
    const preview = f.controller.preview();
    await Promise.resolve();
    const disabled = f.controller.lockCover("disabled");
    expect(f.lockAndHideMasks).not.toHaveBeenCalled();
    pending.resolve();
    await preview;
    expect(await disabled).toBe(true);
    expect(f.lockAndHideMasks).toHaveBeenCalledOnce();
    expect(f.controller.masked).toBe(false);
    expect(await f.controller.lockCover("disabled")).toBe(false);
  });

  it("deduplicates failure notifications and backs off retries for 60s", async () => {
    const f = createController();
    f.showMasks.mockRejectedValue(new Error("DESKTOP_ACCESSIBILITY_REQUIRED"));
    f.advance(30_000);
    f.setIdleMs(30_000);
    await f.controller.tick();
    expect(f.notifyFailure).toHaveBeenCalledExactlyOnceWith("permission");
    expect(f.controller.backgroundFailure).toBe("permission");

    // Within 60s retry window, does not re-attempt
    f.advance(AWAY_GUARD_RETRY_MS - 1);
    f.setIdleMs(90_000);
    await f.controller.tick();
    expect(f.showMasks).toHaveBeenCalledTimes(1);

    // After 60s, retries once but does not re-toast same failure reason
    f.advance(1);
    f.setIdleMs(90_001);
    await f.controller.tick();
    expect(f.showMasks).toHaveBeenCalledTimes(2);
    expect(f.notifyFailure).toHaveBeenCalledTimes(1);
  });

  it("parses platform support, delay options, ioreg console lock, and Windows display sleep", () => {
    expect(isAwayGuardSupportedPlatform("darwin", "23.0.0")).toBe(true);
    expect(isAwayGuardSupportedPlatform("darwin", "22.6.0")).toBe(false);
    expect(isAwayGuardSupportedPlatform("linux", "6.8.0")).toBe(false);
    expect(isAwayGuardDelaySeconds(60)).toBe(true);
    expect(isAwayGuardDelaySeconds(45)).toBe(false);
    expect(awayGuardFailure(new Error("DESKTOP_ACCESSIBILITY_REQUIRED"))).toBe("permission");
    expect(awayGuardFailure(new Error("other"))).toBe("unavailable");

    const unlocked = '{"kCGSSessionUserIDKey"=501,"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=No}';
    const locked = '{"kCGSSessionUserIDKey"=501,"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=Yes}';
    expect(consoleSessionLocked(unlocked, 501)).toBe(false);
    expect(consoleSessionLocked(locked, 501)).toBe(true);
    expect(consoleSessionLocked(locked, 502)).toBeNull();

    const powercfg = "Current AC Power Setting Index: 0x0000012c\nCurrent DC Power Setting Index: 0x00000078\n";
    expect(parseWindowsDisplayOffMs(powercfg, false)).toBe(300_000);
    expect(parseWindowsDisplayOffMs(powercfg, true)).toBe(120_000);
  });
});
