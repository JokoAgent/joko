export type AwayGuardFailure = "permission" | "unavailable";
export type AwayGuardPermission = "granted" | "missing" | "unknown";

export const AWAY_GUARD_DELAY_OPTIONS = [30, 60, 120, 300] as const;
export type AwayGuardDelaySeconds = (typeof AWAY_GUARD_DELAY_OPTIONS)[number];

export const AWAY_GUARD_RETRY_MS = 60_000;
export const AWAY_GUARD_PREVIEW_MS = 2 * 60_000;
export const AWAY_GUARD_PREVIEW_DELAY_MS = 3_000;

export interface AwayGuardState {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly delaySeconds: AwayGuardDelaySeconds | null;
  readonly permission: AwayGuardPermission;
  readonly permissionAppPath?: string;
  readonly backgroundFailure?: AwayGuardFailure;
}

export type AwayGuardPreviewResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AwayGuardFailure | "checkFailed" };

export function isAwayGuardDelaySeconds(value: unknown): value is AwayGuardDelaySeconds {
  return (AWAY_GUARD_DELAY_OPTIONS as readonly unknown[]).includes(value);
}

export function isAwayGuardSupportedPlatform(platform: string, osRelease: string): boolean {
  return platform === "darwin" && Number(osRelease.split(".")[0]) >= 23;
}

export function awayGuardFailure(error: unknown): AwayGuardFailure {
  return error instanceof Error && error.message === "DESKTOP_ACCESSIBILITY_REQUIRED"
    ? "permission"
    : "unavailable";
}

export function consoleSessionLocked(ioreg: string, uid: number | undefined): boolean | null {
  if (uid === undefined) return null;
  const user = new RegExp(`"kCGSSessionUserIDKey"=${uid}(?![0-9])`);
  const session = ioreg.match(/\{[^{}]*\}/g)?.find((entry) => user.test(entry));
  if (!session) return null;
  return session.includes('"CGSSessionScreenIsLocked"=Yes')
    || !session.includes('"kCGSSessionOnConsoleKey"=Yes');
}

export function parseWindowsDisplayOffMs(stdout: string, onBattery: boolean): number {
  const values = [...stdout.matchAll(/:\s*0x([0-9a-f]+)\s*$/gim)].map((match) =>
    Number.parseInt(match[1]!, 16),
  );
  if (values.length < 2) return 0;
  const seconds = values[values.length - (onBattery ? 1 : 2)]!;
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

export interface AwayGuardDeps {
  enabled(): boolean;
  screenLocked(): boolean;
  msSinceOwnerInput(): number | null;
  awayAfterMs(): number;
  keepDisplayAwake(awake: boolean): void;
  showMasks(current?: () => boolean): Promise<void>;
  coverNewDisplays(): Promise<void>;
  lockAndHideMasks(): Promise<void>;
  hideMasks(): void;
  notifyFailure(reason: AwayGuardFailure): void;
  now(): number;
  log(event: string, detail?: Record<string, unknown>): void;
}

type MaskState = "none" | "showing" | "shown" | "ending";

export class AwayGuardController {
  #mask: MaskState = "none";
  #ownerInputAt: number;
  #retryAt = 0;
  #lastFailure: AwayGuardFailure | undefined;
  #previewUntil = 0;
  #displayAddedWhileShowing = false;
  #coverGeneration = 0;
  #ticking = false;
  #persistent = false;
  #showing: Promise<boolean> | null = null;

  constructor(private readonly deps: AwayGuardDeps) {
    this.#ownerInputAt = deps.now();
  }

  get backgroundFailure(): AwayGuardFailure | undefined {
    return this.#lastFailure;
  }

  get masked(): boolean {
    return this.#mask !== "none";
  }

  get inputShielded(): boolean {
    return this.#mask === "shown";
  }

  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      await this.#evaluate();
    } finally {
      this.#ticking = false;
    }
  }

  async preview(): Promise<boolean> {
    if (this.deps.screenLocked()) return false;
    if (this.#mask === "showing" && this.#showing) return this.#showing;
    if (this.#mask !== "none") return this.inputShielded;
    if (!(await this.#show())) return false;
    if (this.#persistent) return true;
    this.#previewUntil = this.deps.now() + AWAY_GUARD_PREVIEW_MS;
    this.deps.keepDisplayAwake(true);
    this.deps.log("preview shown");
    return true;
  }

  async activate(): Promise<void> {
    try {
      await this.coverRemoteExit();
      if (this.inputShielded) this.deps.log("manual cover shown");
    } catch (error) {
      this.deps.keepDisplayAwake(false);
      throw error;
    }
  }

  async coverRemoteExit(current?: () => boolean): Promise<void> {
    if (this.deps.screenLocked()) return;
    if (this.#mask === "ending") throw new Error("DESKTOP_LOCK_PENDING");
    this.#persistent = true;
    this.#previewUntil = 0;
    try {
      if (this.#mask !== "shown") await this.#show(current);
      if (!this.inputShielded && !this.deps.screenLocked()) {
        throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      }
      if (this.inputShielded) this.deps.keepDisplayAwake(this.deps.enabled());
    } catch (error) {
      this.#persistent = false;
      throw error;
    }
  }

  screenLockedNow(): void {
    this.#persistent = false;
    this.#previewUntil = 0;
    this.#ownerInputAt = this.deps.now();
    if (this.#mask === "shown" || this.#mask === "showing") {
      this.#mask = "none";
      this.deps.hideMasks();
      this.deps.log("masks released", { reason: "locked" });
    }
    if (this.#mask === "none") this.deps.keepDisplayAwake(false);
  }

  masksEnded(): void {
    this.#persistent = false;
    this.#previewUntil = 0;
    if (this.#mask === "none") return;
    this.#mask = "none";
    this.#ownerInputAt = this.deps.now();
    this.deps.log("masks ended");
  }

  async displaysChanged(): Promise<void> {
    if (this.#mask === "showing") this.#displayAddedWhileShowing = true;
    if (this.#mask !== "shown") return;
    await this.#coverAddedDisplays("display added");
  }

  #show(current?: () => boolean): Promise<boolean> {
    if (this.#showing) return this.#showing;
    this.#beginShowing();
    this.#showing = Promise.resolve().then(async () => {
      try {
        if (this.#mask !== "showing") return false;
        await this.deps.showMasks(current);
        return await this.#finishShowing();
      } catch (error) {
        if (this.#mask === "showing") this.#mask = "none";
        throw error;
      } finally {
        this.#showing = null;
      }
    });
    return this.#showing;
  }

  #beginShowing(): void {
    this.#coverGeneration++;
    this.#mask = "showing";
    this.#displayAddedWhileShowing = false;
  }

  async #finishShowing(): Promise<boolean> {
    if (this.#mask !== "showing") return false;
    this.#mask = "shown";
    if (this.#displayAddedWhileShowing && !(await this.#coverAddedDisplays("display added while covering"))) {
      return false;
    }
    this.#lastFailure = undefined;
    return true;
  }

  async #coverAddedDisplays(reason: string): Promise<boolean> {
    const generation = this.#coverGeneration;
    try {
      await this.deps.coverNewDisplays();
      if (generation !== this.#coverGeneration || this.#mask !== "shown") return false;
      this.deps.log("masks extended", { reason });
      return true;
    } catch (error) {
      if (generation !== this.#coverGeneration) return false;
      this.deps.log("masks not extended", { reason, error: error instanceof Error ? error.message : String(error) });
      if (this.#mask === "shown") await this.#end(true, reason);
      return false;
    }
  }

  async #evaluate(): Promise<void> {
    const { deps } = this;
    if (this.#mask === "showing") return;
    const now = deps.now();
    if (deps.screenLocked()) {
      this.#ownerInputAt = now;
      this.#previewUntil = 0;
      this.#persistent = false;
      return this.#standDown("locked");
    }
    if (this.#persistent && this.#mask === "shown") {
      deps.keepDisplayAwake(deps.enabled());
      return;
    }
    if (this.#previewUntil) {
      if (this.#mask === "shown" && now < this.#previewUntil) {
        deps.keepDisplayAwake(true);
        return;
      }
      this.#previewUntil = 0;
      if (this.#mask === "shown") return this.#end(false, "preview ended");
    }
    if (!deps.enabled()) {
      this.#lastFailure = undefined;
      if (this.#mask === "shown") {
        this.#persistent = true;
        deps.log("cover kept for the system lock", { reason: "disabled" });
        deps.keepDisplayAwake(false);
        return;
      }
      return this.#standDown("disabled");
    }
    if (this.#mask !== "none") {
      deps.keepDisplayAwake(this.#mask !== "ending");
      return;
    }
    const since = deps.msSinceOwnerInput();
    if (since === null) {
      deps.keepDisplayAwake(false);
      return;
    }
    if (Number.isFinite(since)) this.#ownerInputAt = Math.max(this.#ownerInputAt, now - since);
    if (now < this.#retryAt) {
      deps.keepDisplayAwake(false);
      return;
    }
    deps.keepDisplayAwake(true);
    if (now - this.#ownerInputAt < deps.awayAfterMs()) return;
    try {
      if (await this.#show()) deps.log("masks shown");
    } catch (error) {
      if ((this.#mask as MaskState) === "showing") this.#mask = "none";
      this.#retryAt = now + AWAY_GUARD_RETRY_MS;
      deps.keepDisplayAwake(false);
      deps.log("masks unavailable", { error: error instanceof Error ? error.message : String(error) });
      const reason = awayGuardFailure(error);
      if (deps.enabled() && !deps.screenLocked() && reason !== this.#lastFailure) {
        this.#lastFailure = reason;
        deps.notifyFailure(reason);
      }
    }
  }

  #standDown(reason: string): void {
    if (this.#mask === "shown" || this.#mask === "showing") {
      this.#mask = "none";
      this.deps.hideMasks();
      this.deps.log("masks released", { reason });
    }
    if (this.#mask === "none") this.deps.keepDisplayAwake(false);
  }

  async #end(lock: boolean, reason: string): Promise<void> {
    this.#mask = "ending";
    this.#persistent = false;
    this.#previewUntil = 0;
    try {
      if (lock) await this.deps.lockAndHideMasks();
      else this.deps.hideMasks();
    } catch (error) {
      this.deps.log("lock not confirmed", { reason, error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.#mask = "none";
      this.#ownerInputAt = this.deps.now();
      this.deps.keepDisplayAwake(false);
      this.deps.log("masks ended", { reason, locked: lock });
    }
  }
}
