import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";

import {
  detectDefaultHandlerFromOsAsync, listInstalledChromiumAsync, resolveSourceBrowser,
  type ChromiumKind, type InstalledChromium
} from "@joko/tool-browser";

import type { BrowserExtensionBridge } from "./bridge.js";

export interface UserBrowserState {
  readonly running: boolean;
  readonly hasWindow?: boolean;
  readonly hasVisibleWindow?: boolean;
}

export interface UserBrowserLauncher {
  readonly inspectBrowserState?: () => Promise<UserBrowserState>;
  readonly startBrowser?: () => Promise<void>;
}

interface LauncherOptions {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly executable?: (path: string) => Promise<boolean>;
  readonly query?: (file: string, args: string[]) => Promise<string>;
  readonly launch?: (file: string, args: string[]) => Promise<void>;
}

const run = promisify(execFile);
const names: Record<ChromiumKind, readonly string[]> = {
  chrome: ["google-chrome-stable", "google-chrome", "chrome"],
  edge: ["microsoft-edge", "microsoft-edge-stable", "msedge"],
  brave: ["brave-browser", "brave-browser-stable", "brave"],
  chromium: ["chromium", "chromium-browser"]
};

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return (await stat(file)).isFile();
  } catch { return false; }
}

async function query(file: string, args: string[]): Promise<string> {
  const { stdout } = await run(file, args, { timeout: 4_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  return stdout;
}

async function launch(file: string, args: string[]): Promise<void> {
  if (file === "/usr/bin/open") {
    await run(file, args, { timeout: 15_000, windowsHide: true });
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

function browserArgs(command: string, browser: InstalledChromium, platform: NodeJS.Platform): string | undefined {
  const windows = platform === "win32";
  const line = windows ? command.toLowerCase() : command;
  const path = windows ? browser.executablePath.toLowerCase() : browser.executablePath;
  for (const prefix of [path, '"' + path + '"', "'" + path + "'"]) {
    if (line.startsWith(prefix) && (line.length === prefix.length || /\s/u.test(line[prefix.length]!))) {
      const args = command.slice(prefix.length);
      if (platform === "darwin" && prefix === path && /^\s+Helper(?:\s|$)/u.test(args)) return;
      return args;
    }
  }
  if (platform === "darwin") return;
  const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))(?=\s|$)/u.exec(line);
  if (!match) return;
  const token = (match[1] ?? match[2] ?? match[3])!;
  if (windows ? win32.basename(token) === win32.basename(path) : names[browser.kind].includes(posix.basename(token))) {
    return command.slice(match[0].length);
  }
}

// Only process identity and the normal/custom distinction survive the local probe.
function processes(text: string, browser: InstalledChromium, platform: NodeJS.Platform) {
  const pids = new Set<number>();
  const directory = (value: string) => platform === "win32"
    ? win32.normalize(value).replace(/[\\/]+$/u, "").toLowerCase()
    : posix.normalize(value).replace(/\/+$/u, "");
  let custom = false;
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(.+)$/u.exec(line);
    if (!match) throw new Error("Cannot identify the browser process.");
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const args = browserArgs(match[2]!, browser, platform);
    if (args === undefined || /(?:^|\s)["']?--type(?:=|\s)/u.test(args)) continue;
    const dir = /(?:^|\s)["']?--user-data-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+["']?--|$))/u.exec(args);
    const profile = (dir?.[1] ?? dir?.[2] ?? dir?.[3])?.trim().replace(/["']$/u, "");
    if (profile && directory(profile) !== directory(browser.userDataDir)) custom = true;
    else pids.add(pid);
  }
  return { pids: [...pids], custom };
}

async function processList(browser: InstalledChromium, platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv, read: typeof query): Promise<string> {
  if (platform === "win32") {
    const name = win32.basename(browser.executablePath);
    if (!/^(?:chrome|msedge|brave)\.exe$/iu.test(name)) throw new Error("Unsupported browser executable.");
    const program = win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId",
      "Get-CimInstance Win32_Process -Filter \"Name='" + name + "' AND SessionId=$session\" |",
      "ForEach-Object { if (!$_.CommandLine) { throw 'unavailable' }; [string]$_.ProcessId + ' ' + $_.CommandLine }"
    ].join("\n");
    return read(program, ["-NoProfile", "-NonInteractive", "-Command", script]);
  }
  const uid = process.getuid?.();
  return read("/bin/ps", ["-ww", ...(uid === undefined ? ["-ax"] : ["-U", String(uid)]), "-o", "pid=,command="]);
}

async function macWindows(pids: number[], read: typeof query): Promise<Partial<UserBrowserState>> {
  // Report only geometry and blank-title flags for our main processes. Page titles never leave the helper.
  const script = [
    'ObjC.import("CoreGraphics"); ObjC.import("Foundation");',
    "function run(argv) {",
    "const owners = new Set(argv.map(Number));",
    "const ref = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID);",
    "if (!ref) throw Error('unavailable');",
    "const rows = ObjC.deepUnwrap(ObjC.castRefToObject(ref));",
    "const height = Number($.CGDisplayBounds($.CGMainDisplayID()).size.height);",
    "const windows = [];",
    "for (const w of rows) {",
    "  if (!w || !owners.has(Number(w.kCGWindowOwnerPID)) || Number(w.kCGWindowLayer) !== 0 || !(w.kCGWindowAlpha > 0)) continue;",
    "  const b = w.kCGWindowBounds;",
    "  if (b && b.Width >= 100 && b.Height >= 100) windows.push({",
    "    visible: Boolean(w.kCGWindowIsOnscreen), blank: typeof w.kCGWindowName === 'string' && !w.kCGWindowName.trim(),",
    "    x: b.X, y: b.Y, width: b.Width, height: b.Height",
    "  });",
    "}",
    "return JSON.stringify({height, windows});",
    "}"
  ].join("\n");
  try {
    const { height, windows } = JSON.parse(await read("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, ...pids.map(String)]));
    if (!Array.isArray(windows)) return {};
    let hasWindow = false;
    for (const win of windows) {
      if (!win || typeof win.visible !== "boolean" || ![win.width, win.height, win.x, win.y].every(Number.isFinite)) return {};
      if (win.width < 100 || win.height < 100) continue;
      if (win.visible) return { hasWindow: true, hasVisibleWindow: true };
      // AppKit maintains an invisible 500pt placeholder at the lower left of the main display.
      const placeholder = win.x === 0 && win.width === 500 && win.height === 500
        && (height > 0 ? Math.abs(win.y - (height - 500)) <= 2 : win.y >= 0);
      if (!win.blank && !placeholder) hasWindow = true;
    }
    return { hasWindow, hasVisibleWindow: false };
  } catch { return {}; }
}

export async function inspectUserBrowserProcesses(
  browser: InstalledChromium, platform = process.platform, env = process.env, read = query
): Promise<UserBrowserState & { readonly customProfileRunning: boolean }> {
  let active;
  try { active = processes(await processList(browser, platform, env, read), browser, platform); }
  catch { throw new Error("Could not check the running browser. Open it manually and check the extension."); }
  const running = active.pids.length > 0;
  const windows = running && platform === "darwin" ? await macWindows(active.pids, read) : {};
  return { running, customProfileRunning: active.custom, ...windows };
}

export function createUserBrowserLauncher(
  bridge: Pick<BrowserExtensionBridge, "preferredLaunchBrowser">, options: LauncherOptions = {}
): Required<UserBrowserLauncher> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const read = options.query ?? query;
  const preferred = bridge.preferredLaunchBrowser();
  async function resolveBrowser() {
    if (env.JOKO_BROWSER_ENABLED === "0") throw new Error("Browser automation is disabled.");
    const path = platform === "win32" ? win32 : posix;
    const installed = await listInstalledChromiumAsync({
      platform, env, home: options.home ?? homedir(),
      exists: async file => path.isAbsolute(file) && (options.executable ?? executable)(file)
    });
    if (!installed.length) throw new Error("Install Chrome, Edge, Brave or Chromium on the task computer.");
    const match = preferred && installed.find(browser => browser.kind === preferred);
    if (match) return match;
    const defaultKind = await detectDefaultHandlerFromOsAsync({
      platform, env, run: (file, args) => read(file, args).catch(() => null)
    });
    return resolveSourceBrowser({ defaultKind, installed });
  }

  let selected: InstalledChromium | undefined;
  let plan: { file: string; args: string[] } | undefined;
  return {
    async inspectBrowserState() {
      plan = undefined;
      const browser = selected ??= await resolveBrowser();
      const { customProfileRunning, ...state } = await inspectUserBrowserProcesses(browser, platform, env, read);
      if (!state.running || state.hasVisibleWindow === false) {
        const bundle = platform === "darwin" && /^(.+\.app)\/Contents\/MacOS\//u.exec(browser.executablePath)?.[1];
        plan = bundle
          ? { file: "/usr/bin/open", args: ["-g", ...(!state.running && customProfileRunning ? ["-n"] : []), "-a", bundle] }
          : { file: browser.executablePath, args: ["--start-minimized"] };
      }
      return state;
    },
    async startBrowser() {
      const current = plan;
      plan = undefined;
      if (!current || preferred !== bridge.preferredLaunchBrowser()) throw new Error("The browser selection changed. Check the extension again.");
      try { await (options.launch ?? launch)(current.file, current.args); }
      catch { throw new Error("Could not start the browser. Open it manually and check the extension."); }
    }
  };
}
