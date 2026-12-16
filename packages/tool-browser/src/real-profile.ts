import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const CHROMIUM_KINDS = ["chrome", "edge", "brave", "chromium"] as const;
export type ChromiumKind = (typeof CHROMIUM_KINDS)[number];
export type DefaultBrowserKind = ChromiumKind | "other" | null;

export const OPTIONAL_BROWSER_PROFILE_DATABASES = [
  "Login Data",
  "Login Data For Account",
  "Web Data"
] as const;

export type OptionalBrowserProfileDatabase = (typeof OPTIONAL_BROWSER_PROFILE_DATABASES)[number];

export interface BrowserProfileCopyWarning {
  readonly database: OptionalBrowserProfileDatabase;
  readonly reason: "locked" | "permission-denied" | "copy-failed";
}

export const FOREIGN_AGENT_BROWSER_ERROR = "FOREIGN_AGENT_BROWSER";
export const REAL_PROFILE_READ_DENIED = "REAL_PROFILE_READ_DENIED";

export const BROWSER_REAL_PROFILE_ERROR_CODES = [
  "PROFILE_LOCKED",
  REAL_PROFILE_READ_DENIED,
  "NO_CHROMIUM",
  "NO_AUTH_DB",
  "COPY_FAILED",
  "HEADLESS_FORBIDDEN",
  "STOP_FAILED",
  FOREIGN_AGENT_BROWSER_ERROR,
  "APP_BOUND_ENCRYPTION_UNSUPPORTED"
] as const;

export type RealProfileErrorCode = (typeof BROWSER_REAL_PROFILE_ERROR_CODES)[number];

export function isRealProfileErrorCode(value: unknown): value is RealProfileErrorCode {
  return typeof value === "string" && (BROWSER_REAL_PROFILE_ERROR_CODES as readonly string[]).includes(value);
}

export class RealProfileError extends Error {
  readonly code: RealProfileErrorCode;

  constructor(code: RealProfileErrorCode, message: string) {
    super(message);
    this.name = "RealProfileError";
    this.code = code;
  }
}

export function isRealProfileError(error: unknown): error is RealProfileError {
  return error instanceof RealProfileError;
}

export interface InstalledChromium {
  readonly kind: ChromiumKind;
  readonly executablePath: string;
  readonly userDataDir: string;
}

export interface SnapshotResult {
  readonly destDir: string;
  readonly sourceKind: ChromiumKind;
  readonly sourceProfile: string;
  readonly filesCopied: readonly string[];
  readonly warnings?: readonly BrowserProfileCopyWarning[];
  readonly discard?: () => void;
}

export interface RealProfileStatusHint {
  readonly enabled: boolean;
  readonly applied: boolean;
  readonly source: ChromiumKind | null;
  readonly warnings?: readonly BrowserProfileCopyWarning[];
}

export const COMPLETE_MARKER = ".joko-real-profile-complete";
export const REAL_MANAGED_PROFILE_DIRNAME = "external-real-profile";

const AUTH_DB_RELATIVE_PATHS = [
  "Cookies",
  path.join("Network", "Cookies"),
  ...OPTIONAL_BROWSER_PROFILE_DATABASES
] as const;

const PLAIN_PROFILE_FILES = ["Preferences"] as const;

const SNAPSHOT_PROFILE_RELATIVE_PATHS = [
  ...AUTH_DB_RELATIVE_PATHS,
  ...PLAIN_PROFILE_FILES
] as const;

const COOKIE_DB_CANDIDATES = ["Cookies", path.join("Network", "Cookies")] as const;
const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;
const EXTRA_CHROME_PROFILE_DIR = /^(Profile \d+|Guest Profile)$/u;
const EXTENSION_INDEXED_DB_ENTRY = /^chrome-extension_/u;

const DISCARDABLE_PROFILE_CACHE_NAMES = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache"
]);

const BUNDLE_ID_TO_KIND: Readonly<Record<string, ChromiumKind | "other">> = {
  "com.google.chrome": "chrome",
  "com.google.chrome.canary": "other",
  "com.google.chrome.beta": "other",
  "com.google.chrome.dev": "other",
  "com.microsoft.edgemac": "edge",
  "com.microsoft.edgemac.beta": "other",
  "com.microsoft.edgemac.dev": "other",
  "com.microsoft.edgemac.canary": "other",
  "com.brave.browser": "brave",
  "com.brave.browser.beta": "other",
  "com.brave.browser.nightly": "other",
  "org.chromium.chromium": "chromium",
  "com.apple.safari": "other",
  "org.mozilla.firefox": "other"
};

const PROGID_TO_KIND: Readonly<Record<string, ChromiumKind | "other">> = {
  chromehtml: "chrome",
  chromebhtml: "other",
  chromedhtml: "other",
  msedgehtm: "edge",
  msedgebhtm: "other",
  bravehtml: "brave",
  firefoxurl: "other",
  firefoxhtml: "other"
};

const DESKTOP_TO_KIND: Readonly<Record<string, ChromiumKind | "other">> = {
  "google-chrome.desktop": "chrome",
  "google-chrome-stable.desktop": "chrome",
  "google-chrome-beta.desktop": "other",
  "microsoft-edge.desktop": "edge",
  "microsoft-edge-stable.desktop": "edge",
  "brave-browser.desktop": "brave",
  "chromium-browser.desktop": "chromium",
  "chromium.desktop": "chromium",
  "firefox.desktop": "other",
  "org.mozilla.firefox.desktop": "other"
};

export function browserProfileCopyWarningsFromData(data: unknown): BrowserProfileCopyWarning[] {
  const raw = (data as { realProfile?: { warnings?: unknown } } | null)?.realProfile?.warnings;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { database, reason } = entry as { database?: unknown; reason?: unknown };
    if (!(OPTIONAL_BROWSER_PROFILE_DATABASES as readonly unknown[]).includes(database)) return [];
    if (reason !== "locked" && reason !== "permission-denied" && reason !== "copy-failed") return [];
    return [{ database: database as OptionalBrowserProfileDatabase, reason }];
  });
}

function pathFor(platform: NodeJS.Platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function snapUserDataDir(
  kind: ChromiumKind,
  home: string,
  executablePath: string | undefined
): string | null {
  if (!executablePath?.startsWith("/snap/bin/")) return null;
  const binary = executablePath.slice("/snap/bin/".length);
  if (!binary || binary.includes("/")) return null;
  const osPath = path.posix;
  switch (kind) {
    case "chrome":
      if (binary !== "google-chrome" && binary !== "chrome") return null;
      return osPath.join(home, "snap", "google-chrome", "current", ".config", "google-chrome");
    case "brave":
      if (binary !== "brave") return null;
      return osPath.join(home, "snap", "brave", "current", ".config", "BraveSoftware", "Brave-Browser");
    case "chromium":
      if (binary !== "chromium") return null;
      return osPath.join(home, "snap", "chromium", "common", "chromium");
    case "edge":
      return null;
  }
}

export function userDataDirFor(
  kind: ChromiumKind,
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  executablePath?: string
): string {
  const snapDir = snapUserDataDir(kind, home, executablePath);
  if (snapDir) return snapDir;
  const osPath = pathFor(platform);
  if (platform === "darwin") {
    const support = osPath.join(home, "Library", "Application Support");
    switch (kind) {
      case "chrome": return osPath.join(support, "Google", "Chrome");
      case "edge": return osPath.join(support, "Microsoft Edge");
      case "brave": return osPath.join(support, "BraveSoftware", "Brave-Browser");
      case "chromium": return osPath.join(support, "Chromium");
    }
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || osPath.join(home, "AppData", "Local");
    switch (kind) {
      case "chrome": return osPath.join(local, "Google", "Chrome", "User Data");
      case "edge": return osPath.join(local, "Microsoft", "Edge", "User Data");
      case "brave": return osPath.join(local, "BraveSoftware", "Brave-Browser", "User Data");
      case "chromium": return osPath.join(local, "Chromium", "User Data");
    }
  }
  switch (kind) {
    case "chrome": return osPath.join(home, ".config", "google-chrome");
    case "edge": return osPath.join(home, ".config", "microsoft-edge");
    case "brave": return osPath.join(home, ".config", "BraveSoftware", "Brave-Browser");
    case "chromium": return osPath.join(home, ".config", "chromium");
  }
}

export function executableCandidates(
  kind: ChromiumKind,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir()
): string[] {
  if (platform === "darwin") {
    const macApp = (appName: string, binary: string): string[] => {
      const bundle = `${appName}.app/Contents/MacOS/${binary}`;
      return [`/Applications/${bundle}`, path.posix.join(home, "Applications", bundle)];
    };
    switch (kind) {
      case "chrome": return macApp("Google Chrome", "Google Chrome");
      case "edge": return macApp("Microsoft Edge", "Microsoft Edge");
      case "brave": return macApp("Brave Browser", "Brave Browser");
      case "chromium": return macApp("Chromium", "Chromium");
    }
  }
  if (platform === "win32") {
    const pf = env["PROGRAMFILES"] || "C:\\Program Files";
    const pf86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || "";
    const osPath = path.win32;
    switch (kind) {
      case "chrome":
        return [
          osPath.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
          osPath.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
          osPath.join(local, "Google", "Chrome", "Application", "chrome.exe")
        ];
      case "edge":
        return [
          osPath.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
          osPath.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
          osPath.join(local, "Microsoft", "Edge", "Application", "msedge.exe")
        ];
      case "brave":
        return [
          osPath.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          osPath.join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
        ];
      case "chromium":
        return [osPath.join(local, "Chromium", "Application", "chrome.exe")];
    }
  }
  switch (kind) {
    case "chrome":
      return [
        "/usr/bin/google-chrome-stable",
        "/usr/bin/google-chrome",
        "/usr/bin/chrome",
        "/opt/google/chrome/chrome",
        "/snap/bin/google-chrome"
      ];
    case "edge":
      return ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"];
    case "brave":
      return [
        "/usr/bin/brave-browser",
        "/usr/bin/brave-browser-stable",
        "/usr/bin/brave",
        "/opt/brave.com/brave/brave-browser",
        "/snap/bin/brave"
      ];
    case "chromium":
      return [
        "/usr/bin/chromium-browser",
        "/usr/bin/chromium",
        "/usr/lib/chromium/chromium",
        "/usr/lib/chromium-browser/chromium-browser",
        "/snap/bin/chromium"
      ];
  }
}

export function parseDefaultHandler(
  platform: NodeJS.Platform,
  raw: string | null | undefined
): DefaultBrowserKind {
  if (!raw) return null;
  const text = raw.trim();
  if (!text) return null;

  if (platform === "darwin") {
    const blocks = [...text.matchAll(/\{[\s\S]*?\}/gu)].map((match) => match[0]);
    let last: DefaultBrowserKind = null;
    for (const block of blocks) {
      if (!/LSHandlerURLScheme\s*=\s*"?https"?/iu.test(block)) continue;
      const idMatch = block.match(/LSHandlerRoleAll\s*=\s*"?([^";\s]+)"?/iu);
      if (!idMatch) continue;
      last = mapBundleId(idMatch[1]!);
    }
    if (last) return last;
    return mapBundleId(text);
  }

  if (platform === "win32") {
    const match = text.match(/ProgId\s+REG_SZ\s+(\S+)/iu) ?? text.match(/^\s*(\S+)\s*$/mu);
    return mapProgId(match?.[1] ?? text);
  }

  const desktop = text.split("/").pop()?.toLowerCase() ?? text.toLowerCase();
  return DESKTOP_TO_KIND[desktop] ?? "other";
}

function mapBundleId(id: string): DefaultBrowserKind {
  return BUNDLE_ID_TO_KIND[id.trim().toLowerCase()] ?? "other";
}

function mapProgId(id: string): DefaultBrowserKind {
  const normalized = id.trim().toLowerCase().replace(/-\S+$/u, "");
  for (const [key, kind] of Object.entries(PROGID_TO_KIND)) {
    if (normalized.startsWith(key)) return kind;
  }
  return "other";
}

export function listInstalledChromium(options: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (filePath: string) => boolean;
}): InstalledChromium[] {
  const exists = options.exists ?? ((filePath) => fs.existsSync(filePath));
  const env = options.env ?? process.env;
  const found: InstalledChromium[] = [];
  for (const kind of CHROMIUM_KINDS) {
    const executablePath = executableCandidates(kind, options.platform, env, options.home).find(exists);
    if (!executablePath) continue;
    found.push({
      kind,
      executablePath,
      userDataDir: userDataDirFor(kind, options.platform, options.home, env, executablePath)
    });
  }
  return found;
}

export function resolveSourceBrowser(options: {
  readonly defaultKind: DefaultBrowserKind;
  readonly installed: readonly InstalledChromium[];
}): InstalledChromium {
  const { defaultKind, installed } = options;
  if (defaultKind && defaultKind !== "other") {
    const match = installed.find((item) => item.kind === defaultKind);
    if (match) return match;
  }
  for (const kind of CHROMIUM_KINDS) {
    const match = installed.find((item) => item.kind === kind);
    if (match) return match;
  }
  throw new RealProfileError(
    "NO_CHROMIUM",
    "No Chrome, Edge, Brave, or Chromium installation was found to snapshot logins from."
  );
}

export function detectDefaultHandlerFromOs(options?: {
  readonly platform?: NodeJS.Platform;
  readonly run?: (command: string, args: string[]) => string | null;
}): DefaultBrowserKind {
  const platform = options?.platform ?? process.platform;
  const run = options?.run ?? ((command, args) => {
    try {
      return execFileSync(command, args, {
        encoding: "utf8",
        timeout: 4_000,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true
      });
    } catch {
      return null;
    }
  });

  if (platform === "darwin") {
    return parseDefaultHandler(
      platform,
      run("/usr/bin/defaults", [
        "read",
        "com.apple.LaunchServices/com.apple.launchservices.secure",
        "LSHandlers"
      ])
    );
  }
  if (platform === "win32") {
    return parseDefaultHandler(
      platform,
      run("reg", [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
        "/v",
        "ProgId"
      ])
    );
  }
  return parseDefaultHandler(platform, run("xdg-settings", ["get", "default-web-browser"]));
}

export function resolveSourceBrowserFromOs(options?: {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (filePath: string) => boolean;
  readonly run?: (command: string, args: string[]) => string | null;
}): InstalledChromium {
  const platform = options?.platform ?? process.platform;
  const home = options?.home ?? os.homedir();
  const installed = listInstalledChromium({
    platform,
    home,
    ...(options?.env === undefined ? {} : { env: options.env }),
    ...(options?.exists === undefined ? {} : { exists: options.exists })
  });
  const defaultKind = detectDefaultHandlerFromOs({
    platform,
    ...(options?.run === undefined ? {} : { run: options.run })
  });
  return resolveSourceBrowser({ defaultKind, installed });
}

async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await fsAccess(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function listInstalledChromiumAsync(options: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (filePath: string) => Promise<boolean>;
}): Promise<InstalledChromium[]> {
  const exists = options.exists ?? fileExistsAsync;
  const env = options.env ?? process.env;
  const found: InstalledChromium[] = [];
  for (const kind of CHROMIUM_KINDS) {
    let executablePath: string | undefined;
    for (const candidate of executableCandidates(kind, options.platform, env, options.home)) {
      if (await exists(candidate)) {
        executablePath = candidate;
        break;
      }
    }
    if (!executablePath) continue;
    found.push({
      kind,
      executablePath,
      userDataDir: userDataDirFor(kind, options.platform, options.home, env, executablePath)
    });
  }
  return found;
}

export async function detectDefaultHandlerFromOsAsync(options?: {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: (command: string, args: string[]) => Promise<string | null>;
}): Promise<DefaultBrowserKind> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const run = options?.run ?? (async (command, args) => {
    try {
      const { stdout } = await execFileAsync(command, args, {
        encoding: "utf8",
        timeout: 4_000,
        maxBuffer: 16_384,
        windowsHide: true
      });
      return stdout;
    } catch {
      return null;
    }
  });

  if (platform === "darwin") {
    return parseDefaultHandler(
      platform,
      await run("/usr/bin/defaults", [
        "read",
        "com.apple.LaunchServices/com.apple.launchservices.secure",
        "LSHandlers"
      ])
    );
  }
  if (platform === "win32") {
    const regExe = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    return parseDefaultHandler(
      platform,
      await run(regExe, [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
        "/v",
        "ProgId"
      ])
    );
  }
  return parseDefaultHandler(platform, await run("/usr/bin/xdg-settings", ["get", "default-web-browser"]));
}

export async function resolveSourceBrowserFromOsAsync(options?: {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (filePath: string) => Promise<boolean>;
  readonly run?: (command: string, args: string[]) => Promise<string | null>;
}): Promise<InstalledChromium> {
  const platform = options?.platform ?? process.platform;
  const home = options?.home ?? os.homedir();
  const [installed, defaultKind] = await Promise.all([
    listInstalledChromiumAsync({
      platform,
      home,
      ...(options?.env === undefined ? {} : { env: options.env }),
      ...(options?.exists === undefined ? {} : { exists: options.exists })
    }),
    detectDefaultHandlerFromOsAsync({
      platform,
      ...(options?.env === undefined ? {} : { env: options.env }),
      ...(options?.run === undefined ? {} : { run: options.run })
    })
  ]);
  return resolveSourceBrowser({ defaultKind, installed });
}

export function lastUsedProfileName(localStateRaw: string): string {
  try {
    const parsed = JSON.parse(localStateRaw) as { profile?: { last_used?: unknown } };
    const lastUsed = parsed.profile?.last_used;
    if (typeof lastUsed === "string" && lastUsed.trim()) return lastUsed.trim();
  } catch {
    // Fall back to Default profile when Local State is malformed.
  }
  return "Default";
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    return asObject(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function rewriteLocalStateForManagedDefault(
  localStateRaw: string,
  managedProfileName = "Joko"
): string {
  const source = parseJsonObject(localStateRaw);
  const parsed = {
    ...(source?.os_crypt ? { os_crypt: source.os_crypt } : {}),
    profile: {
      last_used: "Default",
      last_active_profiles: ["Default"],
      profiles_order: ["Default"],
      profiles_created: 1,
      show_picker_on_startup: false,
      info_cache: {
        Default: {
          name: managedProfileName,
          shortcut_name: managedProfileName,
          user_name: managedProfileName
        }
      }
    }
  };
  return `${JSON.stringify(parsed)}\n`;
}

export function pruneExtraChromeProfiles(userDataDir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(userDataDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!EXTRA_CHROME_PROFILE_DIR.test(entry.name)) continue;
    fs.rmSync(path.join(userDataDir, entry.name), { recursive: true, force: true });
  }
}

function isAgentExtensionState(name: string): boolean {
  return name === "Secure Preferences" || /Extension/u.test(name);
}

function pruneSiteIndexedDb(indexedDbDir: string): void {
  for (const entry of fs.readdirSync(indexedDbDir, { withFileTypes: true })) {
    if (EXTENSION_INDEXED_DB_ENTRY.test(entry.name)) continue;
    fs.rmSync(path.join(indexedDbDir, entry.name), { recursive: true, force: true });
  }
}

export function pruneNonAuthProfileState(destProfileDir: string): void {
  const keep = new Set<string>(DISCARDABLE_PROFILE_CACHE_NAMES);
  for (const relative of SNAPSHOT_PROFILE_RELATIVE_PATHS) {
    keep.add(relative.split(/[/\\]/u)[0] ?? relative);
  }
  for (const entry of fs.readdirSync(destProfileDir, { withFileTypes: true })) {
    if (keep.has(entry.name) || isAgentExtensionState(entry.name)) continue;
    if (entry.name === "IndexedDB" && entry.isDirectory()) {
      pruneSiteIndexedDb(path.join(destProfileDir, entry.name));
      continue;
    }
    fs.rmSync(path.join(destProfileDir, entry.name), { recursive: true, force: true });
  }
}

export function mergeManagedPreferences(
  sourceRaw: string | null,
  destRaw: string | null
): string {
  const dest = parseJsonObject(destRaw);
  const source = parseJsonObject(sourceRaw);
  const merged = { ...(source ?? dest ?? {}) };
  const destExtensions = dest?.extensions;
  if (destExtensions === undefined) {
    delete merged.extensions;
  } else {
    merged.extensions = destExtensions;
  }
  for (const key of [
    "account_info",
    "account_values",
    "account_tracker_service_last_update",
    "google",
    "gaia_cookie",
    "sync"
  ]) {
    delete merged[key];
  }
  merged.signin = { allowed: false, allowed_on_next_startup: false };
  return JSON.stringify(merged);
}

function readFileIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function profileIsLocked(options: {
  readonly profileDir: string;
  readonly platform: NodeJS.Platform;
}): boolean {
  if (options.platform !== "win32") return false;
  for (const relative of COOKIE_DB_CANDIDATES) {
    const cookieDb = path.join(options.profileDir, relative);
    if (!fs.existsSync(cookieDb)) continue;
    try {
      const fd = fs.openSync(cookieDb, "r+");
      fs.closeSync(fd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EBUSY" || code === "EACCES") return true;
    }
  }
  return false;
}

export function profileUsesAppBoundEncryption(profileDir: string): boolean {
  for (const relative of COOKIE_DB_CANDIDATES) {
    const cookieDb = path.join(profileDir, relative);
    if (!fs.existsSync(cookieDb)) continue;
    const db = new DatabaseSync(cookieDb, { readOnly: true, timeout: 5_000 });
    try {
      const columns = db.prepare("PRAGMA table_info(cookies)").all() as Array<{ name?: unknown }>;
      if (!columns.some((column) => column.name === "encrypted_value")) continue;
      const row = db
        .prepare("SELECT 1 AS detected FROM cookies WHERE substr(encrypted_value, 1, 3) = x'763230' LIMIT 1")
        .get();
      if (row !== undefined) return true;
    } finally {
      db.close();
    }
  }
  return false;
}

function isPermissionDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES";
}

function isDatabaseLocked(error: unknown): boolean {
  const err = error as { code?: string; errcode?: number } | null;
  const primary = typeof err?.errcode === "number" ? err.errcode & 0xff : undefined;
  return (
    primary === 5
    || primary === 6
    || err?.code === "SQLITE_BUSY"
    || err?.code === "SQLITE_LOCKED"
    || err?.code === "EBUSY"
  );
}

function copyWarningReason(error: unknown): BrowserProfileCopyWarning["reason"] {
  if (isDatabaseLocked(error)) return "locked";
  if (isPermissionDenied(error)) return "permission-denied";
  return "copy-failed";
}

function tryOpenRead(filePath: string): "ok" | "missing" | "denied" {
  try {
    const fd = fs.openSync(filePath, "r");
    fs.closeSync(fd);
    return "ok";
  } catch (error) {
    if (isPermissionDenied(error)) return "denied";
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "ok";
  }
}

function tryOpenDir(dirPath: string): "ok" | "missing" | "denied" {
  try {
    const dir = fs.opendirSync(dirPath);
    dir.closeSync();
    return "ok";
  } catch (error) {
    if (isPermissionDenied(error)) return "denied";
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "ok";
  }
}

export function probeSourceProfileReadAccess(source: InstalledChromium): { readonly readable: boolean } {
  const userData = tryOpenDir(source.userDataDir);
  if (userData === "denied") return { readable: false };
  if (userData === "missing") return { readable: true };

  const localStatePath = path.join(source.userDataDir, "Local State");
  const localState = tryOpenRead(localStatePath);
  if (localState === "denied") return { readable: false };

  let sourceProfile = "Default";
  if (localState === "ok") {
    try {
      sourceProfile = lastUsedProfileName(fs.readFileSync(localStatePath, "utf8"));
    } catch (error) {
      if (isPermissionDenied(error)) return { readable: false };
    }
  }

  const sourceProfileDir = path.join(source.userDataDir, sourceProfile);
  const profileDir = tryOpenDir(sourceProfileDir);
  if (profileDir === "denied") return { readable: false };

  for (const relative of COOKIE_DB_CANDIDATES) {
    if (tryOpenRead(path.join(sourceProfileDir, relative)) === "denied") {
      return { readable: false };
    }
  }
  return { readable: true };
}

export function probeOsSourceProfileReadAccess(options?: {
  readonly resolveSource?: () => InstalledChromium;
}): { readonly readable: boolean } {
  try {
    const source = (options?.resolveSource ?? resolveSourceBrowserFromOs)();
    return probeSourceProfileReadAccess(source);
  } catch (error) {
    if (isRealProfileError(error) && error.code === "NO_CHROMIUM") return { readable: true };
    if (isPermissionDenied(error)) return { readable: false };
    return { readable: true };
  }
}

function throwReadDenied(): never {
  throw new RealProfileError(REAL_PROFILE_READ_DENIED, "Permission denied while reading the system browser profile.");
}

function secureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // chmod may be ignored on Windows filesystems.
  }
}

function removeSqliteAndSidecars(filePath: string): void {
  fs.rmSync(filePath, { force: true });
  for (const suffix of SQLITE_SIDECARS) {
    fs.rmSync(filePath + suffix, { force: true });
  }
}

function publishStagedFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  removeSqliteAndSidecars(dest);
  fs.renameSync(src, dest);
  for (const suffix of SQLITE_SIDECARS) {
    const side = src + suffix;
    if (fs.existsSync(side)) {
      fs.renameSync(side, dest + suffix);
    }
  }
}

function publishStagedSnapshot(options: {
  readonly stagingDir: string;
  readonly destDir: string;
  readonly copiedRelative: ReadonlySet<string>;
}): void {
  const { stagingDir, destDir, copiedRelative } = options;
  secureDir(path.dirname(destDir));
  secureDir(destDir);
  const destProfileDir = path.join(destDir, "Default");
  secureDir(destProfileDir);
  secureDir(path.join(destProfileDir, "Network"));

  publishStagedFile(path.join(stagingDir, "Local State"), path.join(destDir, "Local State"));

  for (const relative of SNAPSHOT_PROFILE_RELATIVE_PATHS) {
    const destFile = path.join(destProfileDir, relative);
    const stagingFile = path.join(stagingDir, "Default", relative);
    if (copiedRelative.has(relative)) {
      publishStagedFile(stagingFile, destFile);
    } else {
      removeSqliteAndSidecars(destFile);
    }
  }

  pruneNonAuthProfileState(destProfileDir);
  pruneExtraChromeProfiles(destDir);
}

async function copySqliteDatabase(src: string, dest: string, optional: boolean): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  removeSqliteAndSidecars(dest);
  if (typeof backup !== "function") {
    throw new Error("SQLite online backup API is unavailable.");
  }
  const fd = fs.openSync(src, "r");
  fs.closeSync(fd);
  const source = new DatabaseSync(src, { readOnly: true, timeout: optional ? 0 : 5_000 });
  try {
    source.exec("BEGIN");
    source.prepare("PRAGMA schema_version").get();
    await backup(source, dest);
  } finally {
    source.close();
  }
}

function removeCopiedBrowserTokens(webDataPath: string): void {
  const db = new DatabaseSync(webDataPath);
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'token_service'").get()) {
      db.exec("DELETE FROM token_service");
    }
  } finally {
    db.close();
  }
}

function captureSnapshotCleanup(marker: string, files: readonly string[]): () => void {
  const identity = (file: string) => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() ? [stat.dev, stat.ino, stat.birthtimeNs].join(":") : null;
  };
  const markerIdentity = identity(marker);
  const owned = [...files.flatMap((file) => [file, ...SQLITE_SIDECARS.map((suffix) => file + suffix)]), marker]
    .flatMap((file) => {
      const publishedIdentity = identity(file);
      return publishedIdentity ? [{ file, publishedIdentity }] : [];
    });
  return () => {
    for (const { file, publishedIdentity } of owned) {
      if (markerIdentity === null || identity(marker) !== markerIdentity) break;
      if (identity(file) === publishedIdentity) fs.rmSync(file, { force: true });
    }
  };
}

export function completeMarkerPath(destDir: string): string {
  return path.join(destDir, COMPLETE_MARKER);
}

export async function snapshotRealProfile(options: {
  readonly source: InstalledChromium;
  readonly destDir: string;
  readonly platform?: NodeJS.Platform;
  readonly profileDisplayName?: string;
  readonly assertBeforePublish?: () => void;
}): Promise<SnapshotResult> {
  const platform = options.platform ?? process.platform;
  const destDir = options.destDir;
  if (
    path.basename(destDir) !== "user-data"
    || path.basename(path.dirname(destDir)) !== REAL_MANAGED_PROFILE_DIRNAME
  ) {
    throw new RealProfileError(
      "COPY_FAILED",
      `Refusing to snapshot into ${path.basename(path.dirname(destDir))}/${path.basename(destDir)}; expected ${REAL_MANAGED_PROFILE_DIRNAME}/user-data.`
    );
  }

  const localStatePath = path.join(options.source.userDataDir, "Local State");
  let localStateRaw = "{}";
  try {
    if (fs.existsSync(localStatePath)) {
      localStateRaw = fs.readFileSync(localStatePath, "utf8");
    }
  } catch (error) {
    if (isPermissionDenied(error)) throwReadDenied();
    throw error;
  }

  const sourceProfile = lastUsedProfileName(localStateRaw);
  const sourceProfileDir = path.join(options.source.userDataDir, sourceProfile);

  if (!fs.existsSync(sourceProfileDir)) {
    throw new RealProfileError(
      "NO_AUTH_DB",
      `Browser profile folder "${sourceProfile}" was not found.`
    );
  }

  if (profileIsLocked({ profileDir: sourceProfileDir, platform })) {
    throw new RealProfileError(
      "PROFILE_LOCKED",
      "The system browser is locking its cookie database. Quit the browser completely and try again."
    );
  }

  if (platform === "win32") {
    try {
      if (profileUsesAppBoundEncryption(sourceProfileDir)) {
        throw new RealProfileError(
          "APP_BOUND_ENCRYPTION_UNSUPPORTED",
          "Windows App-Bound Encryption prevents copied browser logins from being decrypted."
        );
      }
    } catch (error) {
      if (isRealProfileError(error)) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (isDatabaseLocked(error) || code === "EPERM" || code === "EACCES") {
        throw new RealProfileError(
          "PROFILE_LOCKED",
          "The system browser is locking its cookie database. Quit the browser completely and try again."
        );
      }
      throw new RealProfileError(
        "COPY_FAILED",
        "Failed to inspect the browser cookie database before copying logins."
      );
    }
  }

  secureDir(path.dirname(destDir));
  let stagingDir = "";

  try {
    stagingDir = fs.mkdtempSync(`${destDir}.staging-`);
    secureDir(stagingDir);
    const stagingProfileDir = path.join(stagingDir, "Default");
    secureDir(stagingProfileDir);
    secureDir(path.join(stagingProfileDir, "Network"));

    const filesCopied: string[] = [];
    const warnings: BrowserProfileCopyWarning[] = [];
    const copiedRelative = new Set<string>();
    let authDbCopied = 0;

    await fs.promises.writeFile(
      path.join(stagingDir, "Local State"),
      rewriteLocalStateForManagedDefault(localStateRaw, options.profileDisplayName ?? "Joko"),
      "utf8"
    );
    filesCopied.push("Local State");

    for (const relative of AUTH_DB_RELATIVE_PATHS) {
      const src = path.join(sourceProfileDir, relative);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(stagingProfileDir, relative);
      const optionalDatabase = OPTIONAL_BROWSER_PROFILE_DATABASES.find((name) => name === relative);
      try {
        await copySqliteDatabase(src, dest, optionalDatabase !== undefined);
        if (relative === "Web Data") removeCopiedBrowserTokens(dest);
        filesCopied.push(path.join("Default", relative));
        copiedRelative.add(relative);
        authDbCopied += 1;
      } catch (error) {
        if (optionalDatabase) {
          removeSqliteAndSidecars(dest);
          warnings.push({ database: optionalDatabase, reason: copyWarningReason(error) });
          continue;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (isPermissionDenied(error) && platform !== "win32") throwReadDenied();
        if (
          isDatabaseLocked(error)
          || (platform === "win32" && (code === "EPERM" || code === "EACCES"))
        ) {
          throw new RealProfileError(
            "PROFILE_LOCKED",
            "The system browser is locking its cookie database. Quit the browser completely and try again."
          );
        }
        throw new RealProfileError(
          "COPY_FAILED",
          `Failed to copy ${relative} from the system browser profile.`
        );
      }
    }

    const copiedCookie = copiedRelative.has("Cookies") || copiedRelative.has(path.join("Network", "Cookies"));
    if (!copiedCookie || authDbCopied === 0) {
      throw new RealProfileError(
        "NO_AUTH_DB",
        "Could not copy cookie or login databases from the system browser profile."
      );
    }

    for (const relative of PLAIN_PROFILE_FILES) {
      const src = path.join(sourceProfileDir, relative);
      const sourceRaw = readFileIfExists(src);
      const dest = path.join(stagingProfileDir, relative);
      const merged = mergeManagedPreferences(
        sourceRaw,
        readFileIfExists(path.join(destDir, "Default", relative))
      );
      await fs.promises.writeFile(dest, merged, "utf8");
      filesCopied.push(path.join("Default", relative));
      copiedRelative.add(relative);
    }

    const stagedMarker = completeMarkerPath(stagingDir);
    const marker = completeMarkerPath(destDir);
    fs.writeFileSync(stagedMarker, JSON.stringify({ sourceProfile, sourceKind: options.source.kind }), "utf8");
    options.assertBeforePublish?.();
    publishStagedSnapshot({ stagingDir, destDir, copiedRelative });
    fs.renameSync(stagedMarker, marker);
    const discard = options.assertBeforePublish
      ? captureSnapshotCleanup(marker, filesCopied.map((relative) => path.join(destDir, relative)))
      : undefined;

    return {
      destDir,
      sourceKind: options.source.kind,
      sourceProfile,
      filesCopied,
      ...(warnings.length ? { warnings } : {}),
      ...(discard ? { discard } : {})
    };
  } finally {
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function cleanupRealProfileSnapshots(destDir: string): void {
  const profileDir = path.basename(destDir) === "user-data" ? path.dirname(destDir) : destDir;
  if (path.basename(profileDir) !== REAL_MANAGED_PROFILE_DIRNAME) return;
  if (!fs.existsSync(profileDir)) return;
  fs.rmSync(profileDir, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100
  });
}
