import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { atomicWritePrivateFile, readPrivateFile } from "@joko/device-peer/private-files";
import type {
  DesktopGlobalVoiceShortcut, DesktopGlobalVoiceShortcutPreference, DesktopGlobalVoiceShortcutResult,
  WaylandVoiceConfiguration, WaylandVoiceStatus
} from "./channels.js";
import { ShortcutHoldController, type ShortcutHoldPhase } from "./shortcut-hold-controller.js";

const RECONNECT_DELAYS_MS = [1_500, 1_500, 1_500, 3_000, 6_000, 12_000, 24_000, 48_000, 60_000] as const;

const keyNames: Readonly<Record<string, string>> = {
  Space: "space", Enter: "Return", Tab: "Tab", Escape: "Escape", Backspace: "BackSpace",
  Delete: "Delete", Insert: "Insert", Home: "Home", End: "End", PageUp: "Page_Up", PageDown: "Page_Down",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Minus: "minus", Equal: "equal", BracketLeft: "bracketleft", BracketRight: "bracketright", Backslash: "backslash",
  Semicolon: "semicolon", Quote: "apostrophe", Backquote: "grave", Comma: "comma", Period: "period", Slash: "slash"
};

export function waylandVoiceTrigger(shortcut: DesktopGlobalVoiceShortcut): string {
  const code = shortcut.code;
  const key = /^Key[A-Z]$/.test(code) ? code.slice(3).toLowerCase()
    : /^Digit[0-9]$/.test(code) ? code.slice(5) : /^F([1-9]|1[0-9]|2[0-4])$/.test(code) ? code : keyNames[code];
  const trigger = key && !shortcut.fn && [shortcut.ctrl && "CTRL", shortcut.alt && "ALT",
    shortcut.shift && "SHIFT", shortcut.meta && "LOGO", key].filter(Boolean).join("+");
  return trigger && trigger !== "ALT+space" ? trigger : "CTRL+ALT+space";
}

export function waylandSession(platform: string, env: NodeJS.ProcessEnv): { hyprland: boolean } | undefined {
  if (platform !== "linux" || !(env.XDG_SESSION_TYPE?.trim().toLowerCase() === "wayland"
    || env.WAYLAND_DISPLAY?.trim() || env.WAYLAND_SOCKET?.trim() || env.XWAYLAND_DISPLAY?.trim())) return undefined;
  const desktop = env.XDG_CURRENT_DESKTOP?.trim() || env.XDG_SESSION_DESKTOP?.trim();
  return { hyprland: desktop ? desktop.split(":").some(name => name.trim().toLowerCase() === "hyprland")
    : Boolean(env.HYPRLAND_INSTANCE_SIGNATURE?.trim()) };
}

export function portalEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed: NodeJS.ProcessEnv = {};
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE",
    "XDG_SESSION_DESKTOP", "WAYLAND_DISPLAY", "DISPLAY", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
    "USER", "LOGNAME", "HYPRLAND_INSTANCE_SIGNATURE"]) {
    if (env[key]) allowed[key] = env[key];
  }
  return allowed;
}

export function openVoicePortal(root: string, preferred: string, restore: boolean, locale: string) {
  const directory = join(root, "native-voice-shortcut");
  const file = (name: string, limit: number) => {
    const path = join(directory, name);
    const info = lstatSync(path);
    if (!info.isFile() || info.size === 0 || info.size > limit || realpathSync(path) !== join(realpathSync(root), "native-voice-shortcut", name)) {
      throw new Error("Invalid global shortcut helper file.");
    }
    return path;
  };
  const manifest = JSON.parse(readFileSync(file("manifest.json", 4096), "utf8"));
  const path = file("wayland-voice.py", 128 * 1024);
  if (manifest.protocolVersion !== 1 || manifest.platform !== "linux" || manifest.architecture !== process.arch ||
      manifest.helper !== "wayland-voice.py" || manifest.sha256 !== createHash("sha256").update(readFileSync(path)).digest("hex")) {
    throw new Error("Invalid global shortcut helper identity.");
  }
  return spawn("/usr/bin/python3", ["-I", "-B", "-u", path, preferred, restore ? "restore" : "list", locale], {
    windowsHide: true, env: portalEnvironment(process.env), stdio: "pipe"
  });
}

interface Options {
  readonly hyprland: boolean;
  readonly stateFile: () => string;
  readonly open: (trigger: string, restore: boolean) => ChildProcessWithoutNullStreams;
  readonly changed: (status: WaylandVoiceStatus) => void;
  readonly phase: (phase: ShortcutHoldPhase) => void;
  readonly canActivate: () => boolean;
}

interface Configuration {
  readonly id: number;
  readonly resolve: (result: WaylandVoiceConfiguration) => void;
  timer?: NodeJS.Timeout;
}

/** One active portal session. A stored binding only requests a restore. Only
 * the live session's response can attach the voice key or activate the mic. */
export class WaylandVoiceShortcut {
  readonly #options: Options;
  readonly #hold: ShortcutHoldController;
  #state: WaylandVoiceStatus;
  #desired?: string;
  #child?: ChildProcessWithoutNullStreams;
  #generation = 0;
  // Only an observed live portal may be restored in the background.
  #retryIndex?: number;
  #timer?: NodeJS.Timeout;
  #config?: Configuration;
  #sequence = 0;
  #restore?: boolean;
  #writes = Promise.resolve();
  #pressed = false;
  #suspended = new Set<string>();

  constructor(options: Options) {
    this.#options = options;
    this.#hold = new ShortcutHoldController({ onTrigger: options.phase });
    this.#state = { state: "disabled", hyprland: options.hyprland };
  }

  status(): WaylandVoiceStatus { return this.#state; }

  register(preference: DesktopGlobalVoiceShortcutPreference): DesktopGlobalVoiceShortcutResult {
    const desired = preference === "disabled" ? undefined : waylandVoiceTrigger(preference);
    if (desired !== this.#desired) {
      this.stop();
      if (desired) {
        this.#desired = desired;
        void this.#start();
      }
    }
    return desired === undefined || this.#state.state === "bound"
      ? { accepted: true, activation: "hold" }
      : { accepted: false, reason: this.#state.state === "available" || this.#state.state === "connecting" ? "permission" : "unsupported" };
  }

  release(): void { this.#pressed = false; this.#hold.releaseIfPressed(); }
  suspend(owner: string): void { this.#suspended.add(owner); this.release(); }
  resume(owner: string): void { this.#suspended.delete(owner); }

  stop(): void {
    this.#desired = undefined;
    this.#retryIndex = undefined;
    this.#retire("cancelled");
    this.#update("disabled");
  }

  configure(): Promise<WaylandVoiceConfiguration> {
    if (!this.#desired || this.#suspended.size) return Promise.resolve("failed");
    if (this.#config) this.#retire("cancelled");
    this.release();
    return new Promise(resolve => {
      this.#config = { id: ++this.#sequence, resolve };
      if (this.#child && this.#state.state !== "connecting") this.#sendConfiguration();
      else if (!this.#child) void this.#start();
    });
  }

  #sendConfiguration(): void {
    const config = this.#config, child = this.#child;
    if (!config || !child || config.timer) return;
    config.timer = setTimeout(() => {
      if (this.#config === config) this.#lost("unavailable");
    }, 135_000);
    child.stdin.write(JSON.stringify({ configure: config.id }) + "\n");
  }

  #finish(result: WaylandVoiceConfiguration): void {
    const config = this.#config;
    this.#config = undefined;
    clearTimeout(config?.timer);
    config?.resolve(result);
  }

  #update(state: WaylandVoiceStatus["state"], trigger?: string): void {
    this.#state = Object.freeze({ state, hyprland: this.#options.hyprland, ...(trigger ? { trigger } : {}) });
    this.#options.changed(this.#state);
  }

  #binding(trigger: string | null): void {
    this.release();
    const bound = trigger !== null;
    const label = trigger?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
    this.#update(bound ? "bound" : "available", label);
    if (this.#restore === bound) return;
    this.#restore = bound;
    this.#writes = this.#writes.then(() => atomicWritePrivateFile(this.#options.stateFile(),
      Buffer.from(JSON.stringify({ version: 1, bound }) + "\n"))).catch(() => undefined);
  }

  async #start(): Promise<void> {
    if (!this.#desired) return;
    clearTimeout(this.#timer);
    const generation = ++this.#generation;
    this.#update("connecting");
    if (this.#restore === undefined) {
      let restored = false;
      try {
        const bytes = await readPrivateFile(this.#options.stateFile());
        const saved = bytes && JSON.parse(Buffer.from(bytes).toString("utf8"));
        restored = saved?.version === 1 && saved?.bound === true;
      } catch { /* Missing or corrupt preferences cannot establish a binding. */ }
      if (this.#generation !== generation) return;
      this.#restore = restored;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.#options.open(this.#desired, this.#restore || this.#options.hyprland);
    } catch { this.#lost("unavailable"); return; }
    this.#child = child;
    const failure = (error?: NodeJS.ErrnoException) => {
      if (this.#child === child) this.#lost(error?.code === "ENOENT" ? "dependency" : "unavailable");
    };
    this.#timer = setTimeout(failure, 15_000);
    child.once("error", failure);
    child.once("close", () => failure());
    child.stdin.on("error", failure);
    child.stderr.resume();
    child.stdout.on("error", failure);
    child.stdout.setEncoding("utf8");
    let buffer = "";
    child.stdout.on("data", (chunk: string) => {
      if (child !== this.#child) return;
      buffer += chunk;
      while (child === this.#child) {
        const end = buffer.indexOf("\n");
        if (end > 65_536 || (end < 0 && buffer.length > 65_536)) { failure(); break; }
        if (end < 0) break;
        try { this.#read(JSON.parse(buffer.slice(0, end))); } catch { failure(); break; }
        buffer = buffer.slice(end + 1);
      }
    });
  }

  #read(message: Record<string, unknown>): void {
    const error = message.error;
    if (error === "dependency" || error === "identity" || error === "unavailable") { this.#lost(error); return; }
    if (typeof message.pressed === "boolean") {
      if (this.#state.state !== "bound" || this.#config || this.#suspended.size) return;
      if (message.pressed === this.#pressed) return;
      if (message.pressed && !this.#options.canActivate()) return;
      this.#pressed = message.pressed;
      this.#hold.setPressed(message.pressed);
      return;
    }
    const trigger = message.trigger;
    if (trigger !== null && (typeof trigger !== "string" || trigger.length > 512)) return;
    if (message.ready === true && this.#state.state === "connecting") {
      clearTimeout(this.#timer);
      this.#retryIndex = 0;
      this.#binding(trigger);
      this.#sendConfiguration();
    } else if (message.changed === true && this.#state.state !== "connecting" && !this.#config) {
      this.#binding(trigger);
    } else if (this.#config?.timer && message.id === this.#config.id) {
      const result = message.result;
      this.#binding(trigger);
      this.#finish(result === "configured" || result === "opened" || result === "cancelled" ? result : "failed");
    }
  }

  #retire(result: WaylandVoiceConfiguration): void {
    this.#generation++;
    clearTimeout(this.#timer);
    this.#finish(result);
    this.release();
    const child = this.#child;
    this.#child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const terminate = setTimeout(() => child.kill("SIGTERM"), 500);
    const kill = setTimeout(() => child.kill("SIGKILL"), 2500);
    terminate.unref(); kill.unref();
    child.once("close", () => { clearTimeout(terminate); clearTimeout(kill); });
    child.stdin.end('{"stop":true}\n');
  }

  #lost(reason: "dependency" | "identity" | "unavailable"): void {
    this.#retire("failed");
    const generation = this.#generation;
    this.#update(reason);
    if (this.#retryIndex !== undefined && reason === "unavailable" && this.#desired && this.#generation === generation) {
      const delay = RECONNECT_DELAYS_MS[this.#retryIndex]!;
      this.#retryIndex = Math.min(this.#retryIndex + 1, RECONNECT_DELAYS_MS.length - 1);
      this.#timer = setTimeout(() => { void this.#start(); }, delay);
      this.#timer.unref();
    }
  }
}
