import { atomicWritePrivateFile, deletePrivateFile, readPrivateFile } from "@joko/device-peer/private-files";
import type { DesktopUpdateIdleState } from "./update-auto-relaunch.js";

const MAXIMUM_RELAUNCH_AGE_MS = 24 * 60 * 60 * 1000;
const RECOVERY_DELAY_MS = 750;
const MAXIMUM_PRESENTATION_ATTEMPTS = 3;

interface UpdateRelaunchMarker {
  readonly sourceVersion: string;
  readonly targetVersion: string;
  readonly issuedAt: number;
}

/** Bind recovery to the exact version handed to the native updater. */
export async function recordUpdateRelaunchPresentation(path: string, marker: UpdateRelaunchMarker): Promise<void> {
  await atomicWritePrivateFile(path, new TextEncoder().encode(JSON.stringify(marker)));
}

export async function hasUpdateRelaunchPresentation(path: string, version: string, now: number): Promise<boolean> {
  const contents = await readPrivateFile(path);
  if (!contents) return false;
  let marker: Partial<UpdateRelaunchMarker> | undefined;
  try { marker = JSON.parse(new TextDecoder().decode(contents)) ?? undefined; } catch { /* Discard an unreadable marker. */ }
  if (typeof marker?.sourceVersion !== "string" || typeof marker.targetVersion !== "string"
    || marker.sourceVersion === marker.targetVersion || typeof marker.issuedAt !== "number"
    || !Number.isSafeInteger(marker.issuedAt) || marker.issuedAt > now || now - marker.issuedAt > MAXIMUM_RELAUNCH_AGE_MS
    || version !== marker.sourceVersion && version !== marker.targetVersion) {
    await deletePrivateFile(path);
    return false;
  }
  return version === marker.targetVersion;
}

export function createUpdateRelaunchPresentation(options: {
  readonly readScreen: () => DesktopUpdateIdleState;
  readonly current: () => boolean;
  readonly focused: () => boolean;
  readonly present: () => void;
  readonly settled: () => void;
}) {
  let screen: DesktopUpdateIdleState = "unknown";
  let ready = false, disposed = false, attempts = 0, unknownSamples = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const readScreen = (): DesktopUpdateIdleState => {
    const observed = options.readScreen();
    if (observed !== "unknown") screen = observed;
    return screen;
  };
  const cancel = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  const settle = (): void => {
    if (disposed) return;
    disposed = true;
    cancel();
    options.settled();
  };
  const schedule = (): void => {
    if (!ready || disposed || timer !== undefined || !options.current() || screen === "locked") return;
    timer = setTimeout(attempt, RECOVERY_DELAY_MS);
    timer.unref();
  };
  function attempt(): void {
    timer = undefined;
    if (disposed || !options.current()) return;
    const state = readScreen();
    if (state === "locked") return;
    if (state === "unknown") {
      if (++unknownSamples < 2) schedule();
      return;
    }
    if (options.focused()) { settle(); return; }
    attempts += 1;
    options.present();
    if (options.focused() || attempts >= MAXIMUM_PRESENTATION_ATTEMPTS) settle();
    else schedule();
  }
  const canPresent = (): boolean => ready && !disposed && options.current() && ["active", "idle"].includes(readScreen());

  return {
    ready: () => { ready = true; readScreen(); schedule(); },
    locked: () => { screen = "locked"; attempts = 0; cancel(); },
    unlocked: () => { screen = "active"; unknownSamples = 0; schedule(); },
    focused: () => { if (canPresent() && options.focused()) settle(); },
    canPresent,
    dispose: () => { disposed = true; cancel(); }
  };
}
