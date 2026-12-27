import { randomBytes } from "node:crypto";
import { AWAY_GUARD_RETRY_MS, parseAwayGuardSettings, type AwayGuardState, type AwayGuardStoredSettings } from "./away-guard.js";
import { readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";
import {
  linuxAwayPrivacyRuntime, prepareDesktopRemoteDesktopLinuxPrivacy, supportsDesktopRemoteDesktopLinuxPrivacy,
  type DesktopRemoteDesktopLinuxPrivacyRuntime
} from "./remote-desktop-linux-privacy.js";
import type { DesktopAwayGuardService } from "./away-guard-service.js";
import { createAwayWorkReader, type AwayWorkOptions } from "./away-guard-work.js";

export type LinuxAwayGuard = Pick<DesktopAwayGuardService,
  "getState" | "setEnabled" | "setDelay" | "isEnabled" | "isCoverUp" | "hostIdle" | "dispose"> & {
    coverRemoteExit(current: () => boolean, take?: () => string): Promise<void>;
  };

interface LinuxAwayOptions extends AwayWorkOptions {
  readonly settingsPath: string;
  readonly remoteActive: () => boolean;
  readonly keepDisplayAwake: (enabled: boolean) => void;
  readonly privacyChanged: (enabled: boolean) => void;
  readonly onStateChanged: (state: AwayGuardState) => void;
}

function idleTime(value: string): number | undefined {
  if (!/^(?:0|[1-9][0-9]{0,15})$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export async function createLinuxAwayGuard(options: LinuxAwayOptions,
  native: DesktopRemoteDesktopLinuxPrivacyRuntime = linuxAwayPrivacyRuntime): Promise<LinuxAwayGuard | undefined> {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  if (!await supportsDesktopRemoteDesktopLinuxPrivacy(signal, native)) return undefined;
  let settings = parseAwayGuardSettings(await readDesktopSettingsJson(options.settingsPath).catch(() => undefined));
  const { needsDisplay, resetWork } = createAwayWorkReader(options);
  const awayAfterMs = () => (settings.delaySeconds ?? 600) * 1_000;
  let writes = Promise.resolve();
  let cover: { readonly token: string; locking: boolean; starting: boolean } | undefined;
  let prepared = false;
  let retryAt = 0;
  let busy = false;
  let failed = false;
  let awake = false;
  const state = (): AwayGuardState => ({
    ...settings, appearance: "default", available: !signal.aborted, permission: "granted",
    ...(failed ? { backgroundFailure: "unavailable" as const } : {})
  });
  const reportFailure = (value: boolean) => {
    if (failed === value || signal.aborted) return;
    failed = value;
    options.onStateChanged(state());
  };
  const keepAwake = (enabled: boolean) => {
    if (awake === enabled) return;
    options.keepDisplayAwake(enabled);
    awake = enabled;
  };
  const clearCover = () => {
    cover = undefined;
    options.privacyChanged(settings.enabled && !signal.aborted);
    keepAwake(false);
  };
  // Never send "stop" to an unattended cover. Even if Main loses a reply, the
  // compositor watchdog must keep every physical output hidden until locked.
  const poll = async (lock: boolean) => {
    const owner = cover;
    if (!owner) return;
    owner.locking ||= lock;
    const result = await native.call({ op: owner.locking ? "lock" : "ping", token: owner.token });
    if (owner !== cover || signal.aborted) return;
    if (result === "locked") { clearCover(); reportFailure(false); return; }
    if (result === "locking") { owner.locking = true; return; }
    if (result === "active" && !owner.locking) return;
    if (result === "unavailable" && idleTime(await native.call({ op: "idle" })) !== undefined && owner === cover) {
      // An uncertain start did not install a mask. Only an unowned, unlocked
      // compositor can supply an idle receipt.
      clearCover();
    }
    throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
  };
  const installCover = async (idleMs: number, current: () => boolean, take?: () => string) => {
    if (cover || signal.aborted || !current()) throw new Error("DESKTOP_LEASE_EXPIRED");
    const owner = { token: take ? take() : randomBytes(16).toString("hex"), locking: false, starting: true };
    cover = owner;
    try {
      options.privacyChanged(true);
      let result = await native.call(take ? { op: "away", token: owner.token } :
        { op: "start-away", token: owner.token, idleMs, labels: native.labels(), dark: native.dark() });
      if (result === "busy" && idleMs > 0) { if (cover === owner) clearCover(); return; }
      const deadline = performance.now() + 2_000;
      while (result === "starting" && performance.now() < deadline && owner === cover && !signal.aborted) {
        await new Promise<void>(resolve => setTimeout(resolve, 25));
        if (cover !== owner || signal.aborted) break;
        result = await native.call({ op: "ping", token: owner.token });
      }
      if (cover !== owner || signal.aborted || !current()) throw new Error("DESKTOP_LEASE_EXPIRED");
      if (result === "locked") { clearCover(); return; }
      if (result === "locking") { owner.locking = true; return; }
      if (result !== "active") throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      keepAwake(true);
    } finally { owner.starting = false; }
  };
  const tick = async () => {
    if (busy || signal.aborted) return;
    busy = true;
    const captured = settings;
    const current = () => !signal.aborted && settings === captured && settings.enabled
      && !cover && !options.remoteActive();
    try {
      if (cover) { if (!cover.starting) await poll(false); return; }
      if (!current() || performance.now() < retryAt) { keepAwake(false); return; }
      if (await native.session(signal) !== "unlocked" || !current()) { keepAwake(false); return; }
      if (!prepared) {
        await prepareDesktopRemoteDesktopLinuxPrivacy(current, signal, true, native);
        prepared = true;
      }
      if (!current()) { keepAwake(false); return; }
      const idle = idleTime(await native.call({ op: "idle" }));
      if (!current()) { keepAwake(false); return; }
      if (idle === undefined) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      reportFailure(false);
      keepAwake(true);
      const idleMs = awayAfterMs();
      if (idle < idleMs) return;
      await prepareDesktopRemoteDesktopLinuxPrivacy(current, signal, false, native);
      if (!current()) return;
      await installCover(idleMs, () => !signal.aborted && settings.enabled);
    } catch {
      if (signal.aborted) return;
      prepared = false;
      keepAwake(false);
      if (cover) {
        await poll(true).catch(() => undefined);
      } else if (!current()) return;
      retryAt = performance.now() + AWAY_GUARD_RETRY_MS;
      reportFailure(true);
    } finally { busy = false; }
  };
  const requireCurrent = () => { if (signal.aborted) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE"); };
  const save = (change: Partial<AwayGuardStoredSettings>) => {
    const result = writes.then(async () => {
      requireCurrent();
      const next = { ...settings, ...change };
      await writeDesktopSettingsJson(options.settingsPath, next, requireCurrent);
      requireCurrent();
      settings = next;
      options.privacyChanged(next.enabled || !!cover);
      retryAt = 0;
      failed = false;
      if (!next.enabled) {
        resetWork();
        keepAwake(false);
        if (cover) await poll(true).catch(() => reportFailure(true));
      }
      requireCurrent();
      options.onStateChanged(state());
      void tick();
      return state();
    });
    writes = result.then(() => undefined, () => undefined);
    return result;
  };
  const timer = setInterval(() => { void tick(); }, 2_000);
  timer.unref?.();
  options.privacyChanged(settings.enabled);
  void tick();
  return {
    getState: async () => state(), setEnabled: enabled => save({ enabled }), setDelay: delaySeconds => save({ delaySeconds }),
    isEnabled: () => !signal.aborted && settings.enabled, isCoverUp: () => cover !== undefined,
    hostIdle: () => ({ awayAfterMs: awayAfterMs(), keepWhileWorking: settings.enabled && !signal.aborted && needsDisplay(),
      cover: settings.enabled && !signal.aborted }),
    coverRemoteExit: async (current, take) => {
      if (signal.aborted || !current()) throw new Error("DESKTOP_LEASE_EXPIRED");
      if (cover) {
        if (cover.starting || cover.locking) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
        await poll(false);
        if (!cover || signal.aborted || !current()) throw new Error("DESKTOP_LEASE_EXPIRED");
        return;
      }
      await prepareDesktopRemoteDesktopLinuxPrivacy(current, signal, false, native);
      try { await installCover(0, current, take); }
      catch (error) {
        if (cover) await poll(true).catch(() => undefined);
        throw error;
      }
    },
    dispose: () => {
      if (signal.aborted) return;
      clearInterval(timer);
      lifetime.abort();
      resetWork();
      if (cover) void poll(true).catch(() => undefined);
      options.privacyChanged(false);
      keepAwake(false);
    }
  };
}
