import { spawnSync } from "node:child_process";
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, resolve, win32 } from "node:path";

export interface BrowserExecutableDiscoveryOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly headless?: boolean;
  readonly isExecutableFile?: (path: string) => boolean;
  readonly readSystemQuery?: (program: string, args: readonly string[]) => string | undefined;
  readonly readDesktopEntry?: (path: string) => string | undefined;
  readonly listCacheEntries?: (path: string) => readonly string[];
}

const macBrowsers: ReadonlyArray<{ application: string; bundleIds: readonly string[] }> = [
  { application: "Google Chrome", bundleIds: ["com.google.chrome"] },
  { application: "Google Chrome Beta", bundleIds: ["com.google.chrome.beta"] },
  { application: "Google Chrome Dev", bundleIds: ["com.google.chrome.dev"] },
  { application: "Google Chrome Canary", bundleIds: ["com.google.chrome.canary"] },
  { application: "Microsoft Edge", bundleIds: ["com.microsoft.edge", "com.microsoft.edgemac"] },
  { application: "Microsoft Edge Beta", bundleIds: ["com.microsoft.edgebeta", "com.microsoft.edgemac.beta"] },
  { application: "Microsoft Edge Dev", bundleIds: ["com.microsoft.edgedev", "com.microsoft.edgemac.dev"] },
  { application: "Microsoft Edge Canary", bundleIds: ["com.microsoft.edgecanary", "com.microsoft.edgemac.canary"] },
  { application: "Brave Browser", bundleIds: ["com.brave.browser"] },
  { application: "Brave Browser Beta", bundleIds: ["com.brave.browser.beta"] },
  { application: "Brave Browser Nightly", bundleIds: ["com.brave.browser.nightly"] },
  { application: "Chromium", bundleIds: ["org.chromium.chromium"] },
  { application: "Arc", bundleIds: ["company.thebrowser.browser"] },
  { application: "Vivaldi", bundleIds: ["com.vivaldi.vivaldi"] },
  { application: "Opera", bundleIds: ["com.operasoftware.opera"] },
  { application: "Opera GX", bundleIds: ["com.operasoftware.operagx"] },
  { application: "Yandex", bundleIds: ["com.yandex.desktop.yandex-browser"] }
];

const windowsPrograms = [
  ["Google", "Chrome", "Application", "chrome.exe"],
  ["Google", "Chrome SxS", "Application", "chrome.exe"],
  ["Microsoft", "Edge", "Application", "msedge.exe"],
  ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
  ["Chromium", "Application", "chrome.exe"],
  ["Google", "Chrome Beta", "Application", "chrome.exe"],
  ["Google", "Chrome Dev", "Application", "chrome.exe"],
  ["Microsoft", "Edge Beta", "Application", "msedge.exe"],
  ["Microsoft", "Edge Dev", "Application", "msedge.exe"],
  ["Microsoft", "Edge SxS", "Application", "msedge.exe"],
  ["BraveSoftware", "Brave-Browser-Beta", "Application", "brave.exe"],
  ["BraveSoftware", "Brave-Browser-Nightly", "Application", "brave.exe"],
  ["Vivaldi", "Application", "vivaldi.exe"],
  ["Programs", "Vivaldi", "Application", "vivaldi.exe"],
  ["Opera", "launcher.exe"], ["Programs", "Opera", "launcher.exe"],
  ["Opera", "opera.exe"], ["Programs", "Opera", "opera.exe"],
  ["Opera GX", "launcher.exe"], ["Programs", "Opera GX", "launcher.exe"],
  ["Opera GX", "opera.exe"], ["Programs", "Opera GX", "opera.exe"],
  ["Arc", "Arc.exe"], ["Programs", "Arc", "Arc.exe"],
  ["Yandex", "YandexBrowser", "Application", "browser.exe"]
] as const;
const windowsNames = ["chrome.exe", "msedge.exe", "brave.exe", "chromium.exe", "vivaldi.exe", "opera.exe", "arc.exe", "yandex.exe"];

const linuxDesktopCommands: Readonly<Record<string, readonly string[]>> = {
  "google-chrome": ["google-chrome-stable", "google-chrome"],
  "google-chrome-beta": ["google-chrome-beta"],
  "google-chrome-unstable": ["google-chrome-unstable"],
  "chromium": ["chromium", "chromium-browser"],
  "chromium-browser": ["chromium-browser", "chromium"],
  "org.chromium.Chromium": ["chromium", "chromium-browser"],
  "microsoft-edge": ["microsoft-edge-stable", "microsoft-edge"],
  "microsoft-edge-beta": ["microsoft-edge-beta"],
  "microsoft-edge-dev": ["microsoft-edge-dev"],
  "microsoft-edge-canary": ["microsoft-edge-canary"],
  "brave-browser": ["brave-browser", "brave-browser-stable"],
  "brave-browser-beta": ["brave-browser-beta"],
  "brave-browser-nightly": ["brave-browser-nightly"],
  "vivaldi": ["vivaldi", "vivaldi-stable"], "vivaldi-stable": ["vivaldi-stable", "vivaldi"],
  "opera": ["opera", "opera-stable"], "opera-gx": ["opera-gx"], "yandex-browser": ["yandex-browser"]
};
const linuxNames = [...new Set(Object.values(linuxDesktopCommands).flat())];

/**
 * Resolve an owner override or discover a supported Chromium-family browser.
 *
 * Discovery is deliberately side-effect free and never downloads a binary.
 * The resolved absolute path is still passed to Playwright's normal launch
 * validation, so an executable replaced after discovery fails explicitly.
 */
export function discoverBrowserExecutable(
  environment: NodeJS.ProcessEnv = process.env,
  options: BrowserExecutableDiscoveryOptions = {}
): string | undefined {
  if (environment.JOKO_BROWSER_ENABLED === "0") return undefined;
  const isExecutable = options.isExecutableFile ?? executableFile;
  const explicit = environment.JOKO_BROWSER_EXECUTABLE;
  if (explicit !== undefined) {
    if (explicit.trim() === "") throw new Error("JOKO_BROWSER_EXECUTABLE must not be empty.");
    const candidate = resolve(explicit);
    if (!isExecutable(candidate)) throw new Error("JOKO_BROWSER_EXECUTABLE does not point to an executable file.");
    return candidate;
  }

  const platform = options.platform ?? process.platform;
  if (options.headless ?? (environment.JOKO_BROWSER_HEADLESS === "1")) {
    const shell = discoverMacHeadlessShell(environment, options);
    if (shell) return shell;
  }
  const flavor = platform === "win32" ? win32 : posix;
  const query = options.readSystemQuery ?? (platform === process.platform
    ? (program, args) => readSystemQuery(program, args, environment)
    : () => undefined);
  const firstInstalled = (paths: Iterable<string>): string | undefined => {
    for (const path of paths) {
      const absolute = flavor.resolve(path);
      if (isExecutable(absolute)) return absolute;
    }
    return undefined;
  };
  const preferred = platform === "win32" ? windowsDefaultBrowser(environment, query)
    : platform === "darwin" ? macDefaultBrowsers(environment, query) : platform === "linux"
      ? linuxDefaultBrowsers(environment, query, options.readDesktopEntry ?? readSmallFile) : [];
  return firstInstalled(preferred) ?? firstInstalled(browserCandidates(environment, platform)) ?? (platform === "linux"
    ? firstInstalled(playwrightCacheCandidates(environment, options.listCacheEntries ?? directoryNames)) : undefined);
}

/** On macOS a standalone headless shell keeps unattended launches out of the Dock. */
export function discoverMacHeadlessShell(
  environment: NodeJS.ProcessEnv,
  options: BrowserExecutableDiscoveryOptions = {}
): string | undefined {
  if ((options.platform ?? process.platform) !== "darwin" || environment.JOKO_BROWSER_ENABLED === "0"
    || environment.JOKO_BROWSER_EXECUTABLE !== undefined) return undefined;
  const configured = environment.PLAYWRIGHT_BROWSERS_PATH?.trim();
  const roots = new Set(compact([
    configured && configured !== "0" ? posix.resolve(configured) : undefined,
    posix.join(environment.HOME || homedir(), "Library", "Caches", "ms-playwright")
  ]));
  const architectures = (options.arch ?? process.arch) === "arm64" ? ["-arm64", "-x64", ""] : ["-x64", "-arm64", ""];
  const list = options.listCacheEntries ?? directoryNames;
  const executable = options.isExecutableFile ?? executableFile;
  for (const root of roots) {
    const builds = list(root).filter(name => /^chromium_headless_shell-\d+$/u.test(name))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const build of builds) {
      for (const arch of architectures) {
        const path = posix.join(root, build, "chrome-headless-shell-mac" + arch, "chrome-headless-shell");
        if (executable(path)) return path;
      }
    }
  }
  return undefined;
}

export function browserCandidates(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): readonly string[] {
  const candidates: string[] = [];
  if (platform === "win32") {
    for (const root of compact([
      environment.LOCALAPPDATA,
      environment.PROGRAMFILES ?? environment.ProgramFiles ?? environment.PROGRAMW6432 ?? environment.ProgramW6432,
      environment["PROGRAMFILES(X86)"] ?? environment["ProgramFiles(x86)"]
    ])) {
      candidates.push(...windowsPrograms.map(parts => win32.join(root, ...parts)));
    }
    candidates.push(...pathCandidates(environment, windowsNames, win32));
  } else if (platform === "darwin") {
    for (const root of macApplicationRoots(environment)) {
      candidates.push(...macBrowsers.map(({ application }) => macExecutable(posix.join(root, `${application}.app`), application)));
    }
    candidates.push(...pathCandidates(environment, linuxNames, posix));
  } else {
    candidates.push(
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/brave-browser",
      "/snap/bin/chromium",
      "/opt/google/chrome/chrome",
      "/opt/google/chrome-beta/chrome",
      "/opt/google/chrome-unstable/chrome",
      "/opt/microsoft/msedge/msedge",
      ...linuxNames.map(name => posix.join("/usr/bin", name)),
      ...pathCandidates(environment, linuxNames, posix)
    );
  }
  return [...new Set(candidates)];
}

type Query = NonNullable<BrowserExecutableDiscoveryOptions["readSystemQuery"]>;

function readSystemQuery(program: string, args: readonly string[], environment: NodeJS.ProcessEnv): string | undefined {
  const result = spawnSync(program, args, { env: environment, timeout: 1_500, maxBuffer: 1024 * 1024, encoding: "utf8", windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function* windowsDefaultBrowser(environment: NodeJS.ProcessEnv, query: Query): Iterable<string> {
  const reg = win32.join(environment.SystemRoot ?? environment.SYSTEMROOT ?? "C:\\Windows", "System32", "reg.exe");
  for (const scheme of ["https", "http"]) {
    const choice = query(reg, ["query", `HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${scheme}\\UserChoice`, "/v", "ProgId"]);
    const progId = /^\s*ProgId\s+REG_SZ\s+([A-Za-z0-9._-]{1,128})\s*$/imu.exec(choice ?? "")?.[1];
    if (!progId) continue;
    const handler = query(reg, ["query", `HKCR\\${progId}\\shell\\open\\command`, "/ve"]);
    const command = /REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/iu.exec(handler ?? "")?.[1];
    if (!command) continue;
    const expanded = command.replace(/%([^%]+)%/gu, (original, name: string) =>
      Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? original);
    const token = /^\s*(?:"([^"]+\.exe)"|([^"\r\n]+?\.exe))(?=\s|$)/iu.exec(expanded);
    const executable = token?.[1] ?? token?.[2];
    if (!executable || !win32.isAbsolute(executable) || /[%\u0000-\u001f]/u.test(executable)) continue;
    const name = win32.basename(executable).toLowerCase();
    if (windowsNames.includes(name) || name === "launcher.exe" && /^Opera(?:GX)?Stable(?:[._-]|$)/iu.test(progId)
      || name === "browser.exe" && /^Yandex(?:[._-]|Browser)/iu.test(progId)) yield executable;
  }
}

function macApplicationRoots(environment: NodeJS.ProcessEnv): string[] {
  return compact(["/Applications", environment.HOME && posix.join(environment.HOME, "Applications")]);
}

function macExecutable(bundle: string, executable: string): string {
  return posix.join(bundle, "Contents", "MacOS", executable);
}

function macDefaultBrowsers(environment: NodeJS.ProcessEnv, query: Query): string[] {
  if (!environment.HOME) return [];
  const plist = posix.join(environment.HOME, "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist");
  const raw = query("/usr/bin/plutil", ["-extract", "LSHandlers", "json", "-o", "-", "--", plist]);
  if (!raw) return [];
  let handlers: unknown;
  try { handlers = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(handlers)) return [];
  for (const scheme of ["https", "http"]) {
    const entry = handlers.findLast(value => value && typeof value === "object" && value.LSHandlerURLScheme === scheme
      && typeof (value.LSHandlerRoleAll ?? value.LSHandlerRoleViewer) === "string");
    if (!entry) continue;
    const bundleId = (entry.LSHandlerRoleAll ?? entry.LSHandlerRoleViewer).toLowerCase();
    const browser = macBrowsers.find(({ bundleIds }) => bundleIds.includes(bundleId));
    if (!browser) continue;
    const indexed = query("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == '${bundleId}'c`])?.split("\n") ?? [];
    const bundles = [...indexed.filter(path => posix.isAbsolute(path) && path.endsWith(".app")).slice(0, 8),
      ...macApplicationRoots(environment).map(root => posix.join(root, `${browser.application}.app`))];
    return bundles.map(path => macExecutable(path, browser.application));
  }
  return [];
}

function linuxDefaultBrowsers(environment: NodeJS.ProcessEnv, query: Query, readEntry: (path: string) => string | undefined): string[] {
  const id = query("/usr/bin/xdg-settings", ["get", "default-web-browser"])
    || query("/usr/bin/xdg-mime", ["query", "default", "x-scheme-handler/https"])
    || query("/usr/bin/xdg-mime", ["query", "default", "x-scheme-handler/http"]);
  if (!id?.endsWith(".desktop")) return [];
  const key = id.slice(0, -".desktop".length);
  if (!Object.hasOwn(linuxDesktopCommands, key)) return [];
  const names = linuxDesktopCommands[key]!;
  const roots = compact([environment.XDG_DATA_HOME || (environment.HOME && posix.join(environment.HOME, ".local", "share")),
    ...(environment.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":"), "/var/lib/snapd/desktop"]);
  for (const root of roots.filter(path => posix.isAbsolute(path))) {
    const entry = readEntry(posix.join(root, "applications", id));
    if (!entry) continue;
    const section = entry.split(/^\[/mu).find(part => part.startsWith("Desktop Entry]"));
    const command = /^Exec\s*=\s*(?:"([^"]+)"|([^\s"]+))/mu.exec(section ?? "");
    const file = command?.[1] ?? command?.[2];
    if (file && names.includes(posix.basename(file)) && posix.isAbsolute(file)) return [file, ...linuxNamedCandidates(environment, names)];
    break;
  }
  return linuxNamedCandidates(environment, names);
}

function linuxNamedCandidates(environment: NodeJS.ProcessEnv, names: readonly string[]): string[] {
  return [...["/usr/bin", "/usr/local/bin", "/snap/bin"].flatMap(root => names.map(name => posix.join(root, name))),
    ...pathCandidates(environment, names, posix)];
}

function playwrightCacheCandidates(environment: NodeJS.ProcessEnv, list: (path: string) => readonly string[]): string[] {
  const roots = compact([environment.PLAYWRIGHT_BROWSERS_PATH === "0" ? undefined : environment.PLAYWRIGHT_BROWSERS_PATH,
    environment.XDG_CACHE_HOME && posix.isAbsolute(environment.XDG_CACHE_HOME) ? posix.join(environment.XDG_CACHE_HOME, "ms-playwright") : undefined,
    environment.HOME && posix.join(environment.HOME, ".cache", "ms-playwright")]);
  return [...new Set(roots)].flatMap(root => list(root).filter(name => /^chromium-\d{1,9}$/u.test(name))
    .sort((left, right) => Number(right.slice(9)) - Number(left.slice(9)))
    .flatMap(name => ["chrome-linux64", "chrome-linux"].map(directory => posix.join(root, name, directory, "chrome"))));
}

function readSmallFile(path: string): string | undefined {
  try {
    const status = statSync(path);
    if (status.isFile() && status.size <= 256 * 1024) return readFileSync(path, "utf8");
  } catch { /* Optional system association. */ }
  return undefined;
}

function directoryNames(path: string): string[] {
  try { return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); }
  catch { return []; }
}

function pathCandidates(
  environment: NodeJS.ProcessEnv,
  names: readonly string[],
  flavor: typeof posix | typeof win32
): string[] {
  const path = environment.PATH ?? environment.Path;
  if (path === undefined) return [];
  return path.split(flavor.delimiter).filter((item) => item.trim() !== "").flatMap((directory) =>
    names.map((name) => flavor.join(directory, name))
  );
}

function executableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function compact(values: readonly (string | undefined)[]): string[] {
  return values.filter((value): value is string => value !== undefined && value.trim() !== "");
}
