import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { browserCandidates, discoverBrowserExecutable } from "./browser-executable.js";

describe("Browser executable discovery", () => {
  it("prefers a valid explicit owner override", () => {
    const expected = resolve("tools", "browser", "chrome.exe");
    expect(discoverBrowserExecutable({ JOKO_BROWSER_EXECUTABLE: expected }, {
      platform: "win32",
      isExecutableFile: (path) => path === expected
    })).toBe(expected);
  });

  it("fails an explicit invalid executable instead of silently selecting another browser", () => {
    expect(() => discoverBrowserExecutable({
      JOKO_BROWSER_EXECUTABLE: "missing-browser",
      PROGRAMFILES: "C:\\Program Files"
    }, {
      platform: "win32",
      isExecutableFile: () => false
    })).toThrow(/does not point to an executable file/);
  });

  it("discovers deterministic platform and PATH candidates", () => {
    const environment = {
      LOCALAPPDATA: "C:\\Users\\Owner\\AppData\\Local",
      PROGRAMFILES: "C:\\Program Files",
      PATH: ["C:\\Tools", "C:\\More Tools"].join(win32.delimiter)
    };
    const expected = win32.join(environment.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe");
    expect(discoverBrowserExecutable(environment, {
      platform: "win32",
      readSystemQuery: () => undefined,
      isExecutableFile: (path) => path === expected
    })).toBe(expected);
    expect(browserCandidates(environment, "win32")).toContain(win32.join("C:\\Tools", "chrome.exe"));
  });

  it("accepts the Windows-preserved Program Files environment casing", () => {
    const environment = {
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)"
    };
    const expected = win32.join(environment.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe");
    expect(discoverBrowserExecutable(environment, {
      platform: "win32",
      readSystemQuery: () => undefined,
      isExecutableFile: (path) => path === expected
    })).toBe(expected);
  });

  it("covers per-user channels and common non-PATH application roots", () => {
    expect(browserCandidates({ LOCALAPPDATA: "C:\\Users\\Owner\\AppData\\Local" }, "win32"))
      .toContain(win32.join("C:\\Users\\Owner\\AppData\\Local", "Google", "Chrome SxS", "Application", "chrome.exe"));
    expect(browserCandidates({ HOME: "/Users/owner" }, "darwin"))
      .toContain(posix.join("/Users/owner", "Applications", "Google Chrome Canary.app", "Contents", "MacOS", "Google Chrome Canary"));
    expect(browserCandidates({}, "linux")).toEqual(expect.arrayContaining([
      "/opt/google/chrome/chrome",
      "/opt/microsoft/msedge/msedge"
    ]));
  });

  it.each(["registered browser", "command wrapper"] as const)("uses supported Windows UserChoice executables for a %s", variant => {
    const programFiles = "C:\\Program Files";
    const preferred = "C:\\User Browsers\\Vivaldi\\Application\\vivaldi.exe";
    const fallback = win32.join(programFiles, "Google", "Chrome", "Application", "chrome.exe");
    const shell = "C:\\Windows\\System32\\cmd.exe";
    const query = vi.fn((_program: string, args: readonly string[]) => args.includes("/ve")
      ? `    (Default)    REG_EXPAND_SZ    ${variant === "registered browser" ? '"%BrowserRoot%\\Vivaldi\\Application\\vivaldi.exe" --single-argument "%1"' : `${shell} /c "${preferred}"`}`
      : "    ProgId    REG_SZ    Vivaldi.TestBrowser");
    const isExecutable = vi.fn((path: string) => [preferred, fallback, shell].includes(path));
    expect(discoverBrowserExecutable({ ProgramFiles: programFiles, BROWSERROOT: "C:\\User Browsers" }, {
      platform: "win32", readSystemQuery: query, isExecutableFile: isExecutable
    })).toBe(variant === "registered browser" ? preferred : fallback);
    expect(query).toHaveBeenCalledWith("C:\\Windows\\System32\\reg.exe", ["query", expect.stringMatching(/https\\UserChoice$/u), "/v", "ProgId"]);
    expect(isExecutable).not.toHaveBeenCalledWith(shell);
  });

  it("resolves the Chromium LaunchServices handler from a relocated macOS application", () => {
    const preferred = "/Users/owner/Tools/Focused Arc.app/Contents/MacOS/Arc";
    const available = [preferred, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
    const query = vi.fn((program: string) => program.endsWith("/plutil") ? JSON.stringify([
      { LSHandlerURLScheme: "https", LSHandlerRoleAll: "com.apple.Safari" },
      { LSHandlerURLScheme: "https", LSHandlerRoleViewer: "company.thebrowser.Browser" }
    ]) : "/Users/owner/Tools/Focused Arc.app\n");
    expect(discoverBrowserExecutable({ HOME: "/Users/owner" }, {
      platform: "darwin", readSystemQuery: query, isExecutableFile: path => available.includes(path)
    })).toBe(preferred);
    expect(query).toHaveBeenCalledWith("/usr/bin/mdfind", ["kMDItemCFBundleIdentifier == 'company.thebrowser.browser'c"]);
  });

  it("selects the invited Linux desktop browser and ignores actions in its desktop entry", () => {
    const preferred = "/opt/Browser Bundle/vivaldi-stable", alternate = "/opt/action/vivaldi-stable";
    const readEntry = vi.fn((path: string) => path === "/home/owner/.local/share/applications/vivaldi-stable.desktop"
      ? `[Desktop Entry]\nExec="${preferred}" %U\n[Desktop Action Private]\nExec=${alternate} %U\n` : undefined);
    const isExecutable = vi.fn((path: string) => [preferred, alternate, "/usr/bin/google-chrome"].includes(path));
    expect(discoverBrowserExecutable({ HOME: "/home/owner" }, {
      platform: "linux", readSystemQuery: program => program.endsWith("/xdg-settings") ? undefined : "vivaldi-stable.desktop",
      readDesktopEntry: readEntry, isExecutableFile: isExecutable
    })).toBe(preferred);
    expect(isExecutable).toHaveBeenCalledExactlyOnceWith(preferred);
  });

  it("checks an HTTP-only Linux default browser when the desktop and HTTPS queries are empty", () => {
    const preferred = "/opt/vivaldi/vivaldi-stable";
    const query = vi.fn((_program: string, args: readonly string[]) =>
      args.includes("x-scheme-handler/http") ? "vivaldi-stable.desktop" : undefined);
    expect(discoverBrowserExecutable({ HOME: "/home/owner" }, {
      platform: "linux",
      readSystemQuery: query,
      readDesktopEntry: () => `[Desktop Entry]\nExec=${preferred} %U\n`,
      isExecutableFile: path => path === preferred
    })).toBe(preferred);
    expect(query).toHaveBeenNthCalledWith(3, "/usr/bin/xdg-mime", ["query", "default", "x-scheme-handler/http"]);
  });

  it.runIf(process.platform === "linux" && existsSync("/usr/bin/xdg-mime"))(
    "reads an isolated HTTP handler with the installed XDG utilities", async () => {
      const home = await mkdtemp(join(tmpdir(), "joko-browser-xdg-"));
      try {
        const preferred = join(home, "browser bundle", "vivaldi-stable");
        const config = join(home, "config"), data = join(home, "data");
        await Promise.all([mkdir(config), mkdir(join(data, "applications"), { recursive: true }), writeBrowserLink(preferred)]);
        await writeFile(join(config, "mimeapps.list"), "[Default Applications]\nx-scheme-handler/http=vivaldi-stable.desktop\n");
        await writeFile(join(data, "applications", "vivaldi-stable.desktop"),
          `[Desktop Entry]\nType=Application\nName=Vivaldi\nExec="${preferred}" %U\nMimeType=x-scheme-handler/http;\n`);
        expect(discoverBrowserExecutable({ PATH: process.env.PATH, HOME: home, DE: "generic", XDG_CURRENT_DESKTOP: "",
          XDG_CONFIG_HOME: config, XDG_CONFIG_DIRS: config, XDG_DATA_HOME: data, XDG_DATA_DIRS: data })).toBe(preferred);
      } finally { await rm(home, { recursive: true, force: true }); }
    });

  it.runIf(process.platform === "darwin")("reads the LaunchServices preference with the installed macOS plist tool", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-browser-launch-services-"));
    try {
      const preferred = join(home, "Applications", "Arc.app", "Contents", "MacOS", "Arc");
      const fallback = join(home, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome");
      const plist = join(home, "Library", "Preferences", "com.apple.LaunchServices", "com.apple.launchservices.secure.plist");
      await Promise.all([mkdir(dirname(plist), { recursive: true }), writeBrowserLink(preferred), writeBrowserLink(fallback)]);
      const env = { PATH: process.env.PATH, HOME: home };
      const options = { isExecutableFile: (path: string) => path.startsWith(home + "/") && existsSync(path) };
      expect(discoverBrowserExecutable(env, options)).toBe(fallback);
      await writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>LSHandlers</key><array><dict>
<key>LSHandlerURLScheme</key><string>https</string>
<key>LSHandlerRoleAll</key><string>company.thebrowser.browser</string>
</dict></array></dict></plist>`);
      expect(discoverBrowserExecutable(env, options)).toBe(preferred);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it.each(["arm64", "x64"] as const)("prefers the newest usable macOS headless shell for %s only in sidebar mode", arch => {
    const cache = "/owner/shared", home = "/Users/owner";
    const desktop = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const executable = (build: number, cpu: string) =>
      `${cache}/chromium_headless_shell-${build}/chrome-headless-shell-mac-${cpu}/chrome-headless-shell`;
    const listCacheEntries = vi.fn(() => ["chromium-999", "chromium_headless_shell-99", "chromium_headless_shell-110",
      "chromium_headless_shell-120", "chromium_headless_shell-130.tmp"]);
    const settings = { platform: "darwin" as const, arch, readSystemQuery: () => undefined, listCacheEntries,
      isExecutableFile: (value: string) => [desktop, executable(99, arch), executable(110, "arm64"), executable(110, "x64")].includes(value) };
    const env = { HOME: home, PLAYWRIGHT_BROWSERS_PATH: cache, JOKO_BROWSER_HEADLESS: "1" };
    expect(discoverBrowserExecutable(env, { ...settings, headless: false })).toBe(desktop);
    expect(listCacheEntries).not.toHaveBeenCalled();
    expect(discoverBrowserExecutable(env, settings)).toBe(executable(110, arch));
    expect(discoverBrowserExecutable({ ...env, PLAYWRIGHT_BROWSERS_PATH: "0" }, settings)).toBe(desktop);
    expect(listCacheEntries).not.toHaveBeenCalledWith("0");
    const override = resolve("custom-browser");
    expect(discoverBrowserExecutable({ ...env, JOKO_BROWSER_EXECUTABLE: override },
      { ...settings, isExecutableFile: () => true })).toBe(override);
    expect(discoverBrowserExecutable({ ...env, JOKO_BROWSER_ENABLED: "0" }, settings)).toBeUndefined();
  });

  it.runIf(process.platform === "darwin" && process.env.JOKO_VERIFY_MAC_SHELL === "1")(
    "launches the installed macOS headless shell with the product sidebar profile",
    { timeout: 55_000 },
    async () => {
      const { loadConfig } = await import("./config.js");
      const { BrowserProvider } = await import("@joko/tool-browser");
      const root = await mkdtemp(join(tmpdir(), "joko-browser-shell-"));
      let provider: InstanceType<typeof BrowserProvider> | undefined;
      try {
        const workspace = join(root, "workspace");
        await mkdir(workspace);
        const browser = loadConfig({
          HOME: process.env.HOME, PATH: process.env.PATH, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
          JOKO_DATA_DIR: join(root, "data"), JOKO_WORKSPACE_ROOT: workspace,
          JOKO_ALLOW_INSECURE_LOOPBACK: "1", JOKO_BROWSER_HEADLESS: "1"
        }).browser;
        expect(browser?.headless).toBe(true);
        expect(browser?.headlessExecutablePath).toMatch(/\/chromium_headless_shell-\d+\/chrome-headless-shell-mac[^/]*\/chrome-headless-shell$/u);
        if (!browser?.headlessExecutablePath) throw new Error("Missing installed Chromium shell.");
        provider = new BrowserProvider({
          executablePath: join(root, "unused-desktop"), headlessExecutablePath: browser.headlessExecutablePath,
          targetMode: "sidebar", profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") },
          downloadDirectory: join(root, "downloads"), uploadRoots: [workspace]
        });
        await provider.start();
        const lease = provider.acquireAgentLease("headless-launch");
        const page = await provider.createPage(lease);
        expect((await provider.listPages()).map(item => item.id)).toContain(page.id);
        expect(existsSync(join(root, "external"))).toBe(false);
        await provider.releaseAgentLease(lease);
      } finally {
        await provider?.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it.runIf(process.platform === "darwin")("resolves a macOS headless shell in the owner's default cache without launching an app", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-browser-headless-"));
    try {
      const file = join(home, "Library", "Caches", "ms-playwright", "chromium_headless_shell-200",
        "chrome-headless-shell-mac", "chrome-headless-shell");
      await writeBrowserLink(file);
      expect(discoverBrowserExecutable({ HOME: home, JOKO_BROWSER_HEADLESS: "1", PLAYWRIGHT_BROWSERS_PATH: "0" })).toBe(file);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("uses the newest executable full Chromium build in the existing Linux Playwright cache", () => {
    const root = "/home/owner/.cache/ms-playwright", executable = (build: number) => `${root}/chromium-${build}/chrome-linux64/chrome`;
    const list = vi.fn((path: string) => path === root ? ["chromium-90", "chromium-999", "chromium_headless_shell-1000", "chromium-100"] : []);
    const isExecutable = vi.fn((path: string) => [executable(90), executable(100)].includes(path));
    expect(discoverBrowserExecutable({ HOME: "/home/owner", PLAYWRIGHT_BROWSERS_PATH: "0" }, {
      platform: "linux", readSystemQuery: () => "firefox.desktop", listCacheEntries: list, isExecutableFile: isExecutable
    })).toBe(executable(100));
    expect(list).toHaveBeenCalledExactlyOnceWith(root);
    expect(isExecutable).toHaveBeenCalledWith(executable(999));
    expect(isExecutable).not.toHaveBeenCalledWith(executable(90));
  });

  it("honors the explicit disabled switch even when a browser exists", () => {
    expect(discoverBrowserExecutable({
      JOKO_BROWSER_ENABLED: "0",
      JOKO_BROWSER_EXECUTABLE: "C:\\Browser\\chrome.exe"
    }, {
      platform: "win32",
      isExecutableFile: () => true
    })).toBeUndefined();
  });
});

async function writeBrowserLink(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await symlink(process.execPath, path, "file");
}
