import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { BrowserContext } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BrowserProvider,
  cleanupRealProfileSnapshots,
  completeMarkerPath,
  mergeManagedPreferences,
  parseDefaultHandler,
  profileUsesAppBoundEncryption,
  REAL_MANAGED_PROFILE_DIRNAME,
  RealProfileError,
  resolveSourceBrowser,
  rewriteLocalStateForManagedDefault,
  snapshotRealProfile,
  userDataDirFor
} from "./index.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSqliteDb(filePath: string, sql: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("real-profile source detection", () => {
  it("parses OS default handlers across macOS, Windows, and Linux and resolves Snap user-data dirs", () => {
    expect(parseDefaultHandler("darwin", `({ LSHandlerURLScheme = https; LSHandlerRoleAll = "com.brave.browser"; })`)).toBe("brave");
    expect(parseDefaultHandler("win32", "    ProgId    REG_SZ    MSEdgeHTM-ABC123")).toBe("edge");
    expect(parseDefaultHandler("linux", "google-chrome-stable.desktop")).toBe("chrome");
    expect(parseDefaultHandler("linux", "firefox.desktop")).toBe("other");

    expect(userDataDirFor("chromium", "linux", "/home/alice", {}, "/snap/bin/chromium"))
      .toBe("/home/alice/snap/chromium/common/chromium");
    expect(userDataDirFor("chrome", "darwin", "/Users/alice"))
      .toBe("/Users/alice/Library/Application Support/Google/Chrome");
    expect(userDataDirFor("edge", "win32", "C:\\Users\\alice", { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" }))
      .toBe("C:\\Users\\alice\\AppData\\Local\\Microsoft\\Edge\\User Data");
  });

  it("prefers the OS default Chromium browser and fails closed with NO_CHROMIUM when none exist", () => {
    const chrome = { kind: "chrome" as const, executablePath: "/chrome", userDataDir: "/u/chrome" };
    const brave = { kind: "brave" as const, executablePath: "/brave", userDataDir: "/u/brave" };
    expect(resolveSourceBrowser({ defaultKind: "brave", installed: [chrome, brave] })).toEqual(brave);
    expect(resolveSourceBrowser({ defaultKind: "other", installed: [brave] })).toEqual(brave);
    expect(() => resolveSourceBrowser({ defaultKind: null, installed: [] })).toThrowError(RealProfileError);
  });
});

describe("real-profile snapshotter", () => {
  it("rewrites Local State, strips account/sync keys from Preferences, and preserves managed extensions", () => {
    const rewritten = JSON.parse(rewriteLocalStateForManagedDefault(JSON.stringify({
      os_crypt: { encrypted_key: "abc" },
      profile: { last_used: "Profile 2" }
    }), "Work Joko")) as { os_crypt?: unknown; profile?: { last_used?: string; show_picker_on_startup?: boolean; info_cache?: { Default?: { name?: string } } } };
    expect(rewritten.os_crypt).toEqual({ encrypted_key: "abc" });
    expect(rewritten.profile?.last_used).toBe("Default");
    expect(rewritten.profile?.show_picker_on_startup).toBe(false);
    expect(rewritten.profile?.info_cache?.Default?.name).toBe("Work Joko");

    const merged = JSON.parse(mergeManagedPreferences(
      JSON.stringify({
        intl: { accept_languages: "en-US" },
        account_info: [{ email: "user@example.test" }],
        sync: { enabled: true },
        google: { services: {} },
        extensions: { settings: { sourceExt: true } }
      }),
      JSON.stringify({
        extensions: { settings: { managedExt: true } }
      })
    )) as Record<string, unknown>;
    expect(merged.intl).toEqual({ accept_languages: "en-US" });
    expect(merged.account_info).toBeUndefined();
    expect(merged.sync).toBeUndefined();
    expect(merged.google).toBeUndefined();
    expect(merged.extensions).toEqual({ settings: { managedExt: true } });
    expect(merged.signin).toEqual({ allowed: false, allowed_on_next_startup: false });
  });

  it("snapshots Cookies and Web Data via SQLite backup, strips token_service, prunes extra profiles, and supports discard", async () => {
    const root = createTempDir("joko-real-profile-");
    const sourceUserData = path.join(root, "source-chrome");
    const sourceProfile = path.join(sourceUserData, "Profile 2");
    fs.mkdirSync(sourceProfile, { recursive: true });
    fs.writeFileSync(path.join(sourceUserData, "Local State"), JSON.stringify({
      os_crypt: { encrypted_key: "v10key" },
      profile: { last_used: "Profile 2" }
    }), "utf8");
    fs.writeFileSync(path.join(sourceProfile, "Preferences"), JSON.stringify({
      account_info: [{ email: "alice@example.test" }],
      homepage: "https://example.test"
    }), "utf8");
    createSqliteDb(
      path.join(sourceProfile, "Network", "Cookies"),
      "CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value BLOB); INSERT INTO cookies VALUES ('example.test', 'sid', x'763130616263');"
    );
    createSqliteDb(
      path.join(sourceProfile, "Web Data"),
      "CREATE TABLE token_service (service TEXT, encrypted_token BLOB); INSERT INTO token_service VALUES ('gaia', x'0102'); CREATE TABLE autofill (name TEXT); INSERT INTO autofill VALUES ('city');"
    );

    const destDir = path.join(root, "managed", REAL_MANAGED_PROFILE_DIRNAME, "user-data");
    fs.mkdirSync(path.join(destDir, "Profile 1"), { recursive: true });
    fs.mkdirSync(path.join(destDir, "Default", "IndexedDB", "https_evil.example"), { recursive: true });
    fs.mkdirSync(path.join(destDir, "Default", "IndexedDB", "chrome-extension_keep"), { recursive: true });
    fs.writeFileSync(path.join(destDir, "Default", "History"), "stale-history", "utf8");

    const result = await snapshotRealProfile({
      source: { kind: "chrome", executablePath: "/bin/chrome", userDataDir: sourceUserData },
      destDir,
      platform: "linux",
      profileDisplayName: "Joko Real",
      assertBeforePublish: () => undefined
    });

    expect(result.sourceKind).toBe("chrome");
    expect(result.sourceProfile).toBe("Profile 2");
    expect(fs.existsSync(completeMarkerPath(destDir))).toBe(true);
    expect(fs.existsSync(path.join(destDir, "Profile 1"))).toBe(false);
    expect(fs.existsSync(path.join(destDir, "Default", "History"))).toBe(false);
    expect(fs.existsSync(path.join(destDir, "Default", "IndexedDB", "https_evil.example"))).toBe(false);
    expect(fs.existsSync(path.join(destDir, "Default", "IndexedDB", "chrome-extension_keep"))).toBe(true);

    const webDb = new DatabaseSync(path.join(destDir, "Default", "Web Data"), { readOnly: true });
    try {
      expect(webDb.prepare("SELECT COUNT(*) AS count FROM token_service").get()).toEqual({ count: 0 });
      expect(webDb.prepare("SELECT name FROM autofill").all()).toEqual([{ name: "city" }]);
    } finally {
      webDb.close();
    }

    expect(result.discard).toBeTypeOf("function");
    result.discard?.();
    expect(fs.existsSync(completeMarkerPath(destDir))).toBe(false);
  });

  it("rejects Windows App-Bound Encryption (v20) cookies and missing cookie databases", async () => {
    const root = createTempDir("joko-real-profile-v20-");
    const sourceUserData = path.join(root, "source-chrome");
    const sourceProfile = path.join(sourceUserData, "Default");
    createSqliteDb(
      path.join(sourceProfile, "Network", "Cookies"),
      "CREATE TABLE cookies (host_key TEXT, encrypted_value BLOB); INSERT INTO cookies VALUES ('example.test', x'763230deadbeef');"
    );
    expect(profileUsesAppBoundEncryption(sourceProfile)).toBe(true);

    const destDir = path.join(root, "managed", REAL_MANAGED_PROFILE_DIRNAME, "user-data");
    await expect(snapshotRealProfile({
      source: { kind: "chrome", executablePath: "C:\\chrome.exe", userDataDir: sourceUserData },
      destDir,
      platform: "win32"
    })).rejects.toMatchObject({ code: "APP_BOUND_ENCRYPTION_UNSUPPORTED" });

    const emptyUserData = path.join(root, "empty-chrome");
    fs.mkdirSync(path.join(emptyUserData, "Default"), { recursive: true });
    await expect(snapshotRealProfile({
      source: { kind: "chrome", executablePath: "/bin/chrome", userDataDir: emptyUserData },
      destDir,
      platform: "linux"
    })).rejects.toMatchObject({ code: "NO_AUTH_DB" });
  });

  it("records a non-blocking warning when an optional database cannot be copied", async () => {
    const root = createTempDir("joko-real-profile-warn-");
    const sourceUserData = path.join(root, "source-chrome");
    const sourceProfile = path.join(sourceUserData, "Default");
    createSqliteDb(
      path.join(sourceProfile, "Cookies"),
      "CREATE TABLE cookies (host_key TEXT, encrypted_value BLOB); INSERT INTO cookies VALUES ('example.test', x'763130');"
    );
    fs.writeFileSync(path.join(sourceProfile, "Login Data"), "not-a-sqlite-database", "utf8");

    const destDir = path.join(root, "managed", REAL_MANAGED_PROFILE_DIRNAME, "user-data");
    const result = await snapshotRealProfile({
      source: { kind: "chrome", executablePath: "/bin/chrome", userDataDir: sourceUserData },
      destDir,
      platform: "linux"
    });
    expect(result.warnings).toEqual([{ database: "Login Data", reason: "copy-failed" }]);
  });

  it("integrates real-profile snapshot launch and cleanup into BrowserProvider", async () => {
    const root = createTempDir("joko-provider-real-profile-");
    const sourceUserData = path.join(root, "source-chrome");
    createSqliteDb(
      path.join(sourceUserData, "Default", "Cookies"),
      "CREATE TABLE cookies (host_key TEXT, encrypted_value BLOB); INSERT INTO cookies VALUES ('example.test', x'763130');"
    );
    const launchArgs: Array<{ readonly dir: string; readonly executablePath?: string; readonly headless?: boolean }> = [];
    const fakeContext = {
      pages: () => [],
      on: vi.fn(),
      close: vi.fn(async () => undefined)
    } as unknown as BrowserContext;

    const provider = new BrowserProvider({
      executablePath: "/default/chromium",
      profileDirectories: {
        sidebar: path.join(root, "profiles", "sidebar"),
        external: path.join(root, "profiles", "external")
      },
      targetMode: "external",
      useRealProfile: true,
      downloadDirectory: path.join(root, "downloads"),
      uploadRoots: [root],
      realProfile: {
        platform: "linux",
        resolveSource: () => ({ kind: "chrome", executablePath: "/system/chrome", userDataDir: sourceUserData })
      },
      launchPersistentContext: async (profileDirectory, options) => {
        launchArgs.push({
          dir: profileDirectory,
          ...(options.executablePath === undefined ? {} : { executablePath: options.executablePath }),
          ...(options.headless === undefined ? {} : { headless: options.headless })
        });
        return fakeContext;
      }
    });

    await provider.start();
    expect(launchArgs).toEqual([{
      dir: path.join(root, "profiles", REAL_MANAGED_PROFILE_DIRNAME, "user-data"),
      executablePath: "/system/chrome",
      headless: false
    }]);
    expect(provider.realProfileStatus()).toEqual({ enabled: true, applied: true, source: "chrome" });
    expect(fs.existsSync(completeMarkerPath(launchArgs[0]!.dir))).toBe(true);

    await provider.stop();
    await provider.setUseRealProfile(false);
    expect(provider.useRealProfile).toBe(false);
    expect(provider.realProfileStatus()).toEqual({ enabled: false, applied: false, source: null });
    expect(fs.existsSync(path.join(root, "profiles", REAL_MANAGED_PROFILE_DIRNAME))).toBe(false);
    cleanupRealProfileSnapshots(path.join(root, "profiles", REAL_MANAGED_PROFILE_DIRNAME));
  });
});
