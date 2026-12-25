import { execFile } from "node:child_process";
import { posix } from "node:path";
import { promisify } from "node:util";
import { WaylandIdleClock } from "./wayland-idle.js";

export function usesPlasmaWayland(platform: string, env: NodeJS.ProcessEnv): boolean {
  const desktop = env["XDG_CURRENT_DESKTOP"]?.trim() || env["XDG_SESSION_DESKTOP"]?.trim() || env["DESKTOP_SESSION"]?.trim();
  return platform === "linux" && !!(env["WAYLAND_DISPLAY"] || env["WAYLAND_SOCKET"] || env["XDG_SESSION_TYPE"]?.toLowerCase() === "wayland")
    && !!desktop?.split(":").some(name => /^(?:kde|plasma)$/iu.test(name.trim()));
}

function compositor(env: NodeJS.ProcessEnv): string | undefined {
  const display = env["WAYLAND_DISPLAY"];
  const directory = env["XDG_RUNTIME_DIR"];
  if (!display || display.includes("\0") || env["WAYLAND_SOCKET"]) return undefined;
  if (posix.isAbsolute(display)) return display;
  if (!directory || !posix.isAbsolute(directory) || display.includes("/") || display === "." || display === "..") return undefined;
  return posix.join(directory, display);
}

const run = promisify(execFile);
const tools = ["/usr/bin/gdbus", "/run/current-system/sw/bin/gdbus", "/nix/var/nix/profiles/default/bin/gdbus"];

export async function desktopUnlocked(signal: AbortSignal, execute = run): Promise<boolean> {
  for (const command of tools) {
    if (signal.aborted) return false;
    try {
      const { stdout } = await execute(command, [
        "call", "--session", "--dest", "org.kde.screensaver", "--object-path", "/ScreenSaver",
        "--method", "org.freedesktop.ScreenSaver.GetActive"
      ], { encoding: "utf8", timeout: 250, maxBuffer: 1024, killSignal: "SIGKILL", signal });
      return !signal.aborted && stdout.trim() === "(false,)";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
  }
  return false;
}

type Clock = Pick<WaylandIdleClock, "sample" | "closed" | "close">;

interface Scope {
  readonly path: string;
  readonly bus: string | undefined;
  readonly lifetime: AbortController;
  readonly clock: Clock;
  probe?: Promise<boolean>;
  checkedAt?: number;
}

interface Options {
  readonly locked: () => boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: string;
  readonly now?: () => number;
  readonly check?: (signal: AbortSignal) => Promise<boolean>;
  readonly monitor?: (path: string) => Clock;
}

/** One monitor per authenticated Desktop connection. A failed or expired
 * check never provides a cached idle duration or falls back to XWayland. */
export class PlasmaIdleReader {
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform: string;
  readonly #now: () => number;
  #current: Scope | undefined;

  constructor(private readonly options: Options) {
    this.#env = options.env ?? process.env;
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => performance.now());
  }

  get enabled(): boolean { return usesPlasmaWayland(this.#platform, this.#env); }

  close(): void {
    const current = this.#current;
    this.#current = undefined;
    current?.lifetime.abort();
    current?.clock.close();
  }

  #path(): string | undefined {
    try { return this.enabled && !this.options.locked() ? compositor(this.#env) : undefined; }
    catch { return undefined; }
  }

  #valid(scope: Scope): boolean {
    if (scope !== this.#current) return false;
    if (!scope.clock.closed && scope.path === this.#path() && scope.bus === this.#env["DBUS_SESSION_BUS_ADDRESS"]) return true;
    this.close();
    return false;
  }

  #open(): Scope | undefined {
    if (this.#current && this.#valid(this.#current)) return this.#current;
    const path = this.#path();
    if (!path) return undefined;
    try {
      const clock = this.options.monitor?.(path) ?? new WaylandIdleClock(path);
      this.#current = { clock, path, bus: this.#env["DBUS_SESSION_BUS_ADDRESS"], lifetime: new AbortController() };
      return this.#current;
    } catch { return undefined; }
  }

  #fresh(scope: Scope): boolean {
    const age = scope.checkedAt === undefined ? NaN : this.#now() - scope.checkedAt;
    return age >= 0 && age < 1_000;
  }

  async #unlocked(scope: Scope): Promise<boolean> {
    if (this.#fresh(scope)) return true;
    if (!scope.probe) {
      const check = this.options.check ?? desktopUnlocked;
      scope.probe = (async () => {
        let allowed = false;
        try { allowed = await check(scope.lifetime.signal); } catch { /* No lock verdict. */ }
        if (!this.#valid(scope)) return false;
        if (!allowed) {
          this.close();
          return false;
        }
        scope.checkedAt = this.#now();
        return true;
      })().finally(() => { scope.probe = undefined; });
    }
    return scope.probe;
  }

  start(): void {
    const scope = this.#open();
    if (scope) void this.#unlocked(scope);
  }

  async read(signal?: AbortSignal): Promise<number | undefined> {
    signal?.throwIfAborted();
    const scope = this.#open();
    if (!scope) return undefined;
    const retire = () => { if (scope === this.#current) this.close(); };
    signal?.addEventListener("abort", retire, { once: true });
    try {
      if (!await this.#unlocked(scope) || !this.#valid(scope)) return undefined;
      const elapsed = await scope.clock.sample();
      if (!this.#valid(scope) || !this.#fresh(scope)) return undefined;
      return elapsed !== undefined && Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : undefined;
    } finally { signal?.removeEventListener("abort", retire); }
  }
}
