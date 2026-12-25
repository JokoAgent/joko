import { describe, expect, it, vi } from "vitest";
import { createUserBrowserLauncher } from "./user-browser-launcher.js";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";

function fixture(platform: NodeJS.Platform) {
  const mock = {
    preferred: undefined as "edge" | "chrome" | undefined,
    lines: "",
    windows: '{"height":1080,"windows":[]}',
    handler: "",
    installed: new Set<string>(),
    reject: false
  };
  const launch = vi.fn(async (_file: string, _args: string[]) => {});
  const query = vi.fn(async (file: string, _args: string[]) => {
    if (file.endsWith("osascript")) return mock.windows;
    if (file === "/bin/ps" || file.endsWith("powershell.exe")) {
      if (mock.reject) throw new Error("sensitive command line");
      return mock.lines;
    }
    return mock.handler;
  });
  const create = () => createUserBrowserLauncher({ preferredLaunchBrowser: () => mock.preferred }, {
    platform, home: "/home/test", env: { LOCALAPPDATA: "C:\\Users\\Me\\AppData\\Local" },
    executable: async file => mock.installed.has(file), query, launch
  });
  return { mock, query, launch, create };
}

describe("approved user browser startup", () => {
  it("uses the verified installation for both probes and launch without consulting the configured browser or copying profile data", async () => {
    const { mock, create, query, launch } = fixture("darwin");
    mock.installed.add(chrome).add(edge);
    mock.preferred = "edge";
    mock.handler = "com.google.chrome";
    mock.lines = ["20 " + chrome, "21 " + edge + " Helper --type=renderer", "22 " + edge + " --user-data-dir=/tmp/owned"].join("\n");
    const launcher = create();
    expect(await launcher.inspectBrowserState()).toEqual({ running: false });
    expect(query).toHaveBeenCalledTimes(1);
    expect(await launcher.inspectBrowserState()).toEqual({ running: false });
    await launcher.startBrowser();
    expect(launch).toHaveBeenCalledWith("/usr/bin/open", ["-g", "-n", "-a", "/Applications/Microsoft Edge.app"]);
    await expect(launcher.startBrowser()).rejects.toThrow();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { title: "empty", windows: [], hasWindow: false, visible: false },
    { title: "tiny", windows: [{ width: 40 }], hasWindow: false, visible: false },
    { title: "placeholder", windows: [{ width: 500, height: 500, y: 581 }], hasWindow: false, visible: false },
    { title: "blank", windows: [{ blank: true }], hasWindow: false, visible: false },
    { title: "minimized", windows: [{}], hasWindow: true, visible: false },
    { title: "second display", windows: [{}, { visible: true, x: -1200 }], hasWindow: true, visible: true }
  ])("examines only normal main process windows on macOS ($title)", async ({ windows, hasWindow, visible }) => {
    const { mock, create, query, launch } = fixture("darwin");
    mock.installed.add(chrome);
    mock.lines = ['10 "' + chrome + '" --user-data-dir="/home/test/Library/Application Support/Google/Chrome"',
      "11 " + chrome + " --type=gpu-process", "12 " + chrome + " --user-data-dir=/tmp/owned",
      "13 " + chrome + " Helper", "14 /usr/bin/unrelated"].join("\n");
    mock.windows = JSON.stringify({ height: 1080, windows: windows.map(win =>
      ({ width: 900, height: 600, x: 0, y: 50, visible: false, ...win })) });
    const launcher = create();
    expect(await launcher.inspectBrowserState()).toEqual({ running: true, hasWindow, hasVisibleWindow: visible });
    expect(query.mock.calls.find(([file]) => file.endsWith("osascript"))?.[1].slice(4)).toEqual(["10"]);
    if (visible) {
      await expect(launcher.startBrowser()).rejects.toThrow();
      expect(launch).not.toHaveBeenCalled();
    } else {
      await launcher.startBrowser();
      expect(launch).toHaveBeenCalledWith("/usr/bin/open", ["-g", "-a", "/Applications/Google Chrome.app"]);
    }
  });

  it("does not interpret unavailable window geometry or a failed process query as a missing window", async () => {
    const { mock, create, launch } = fixture("darwin");
    mock.installed.add(edge);
    mock.lines = "200 " + edge;
    mock.windows = "unknown";
    const launcher = create();
    expect(await launcher.inspectBrowserState()).toEqual({ running: true });
    mock.reject = true;
    await expect(launcher.inspectBrowserState()).rejects.toThrow(/^Could not check the running browser/u);
    await expect(launcher.startBrowser()).rejects.toThrow();
    expect(launch).not.toHaveBeenCalled();
  });

  it("uses Windows system discovery, ignores child processes and recognizes a quoted default directory", async () => {
    const { mock, query, create, launch } = fixture("win32");
    const path = "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe";
    mock.installed.add("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe").add(path);
    mock.handler = "ProgId REG_SZ MSEdgeHTM";
    mock.lines = '41 "' + path + '" --type=renderer\n42 ' + path + ' --user-data-dir="D:\\External Profiles\\Web"';
    const launcher = create();
    expect(await launcher.inspectBrowserState()).toEqual({ running: false });
    expect(query.mock.calls[1]?.[1].at(-1)).toContain("Name='msedge.exe'");
    mock.lines += '\n45 "' + path.toUpperCase() + '" "--user-data-dir=C:\\Users\\Me\\AppData\\Local\\Microsoft\\Edge\\User Data"';
    expect(await launcher.inspectBrowserState()).toEqual({ running: true });
    await expect(launcher.startBrowser()).rejects.toThrow();
    mock.lines = "";
    expect(await launcher.inspectBrowserState()).toEqual({ running: false });
    await launcher.startBrowser();
    expect(launch).toHaveBeenCalledWith(path, ["--start-minimized"]);
  });

  it("falls back to the installed Linux default, discards a stale plan and recognizes the real binary behind a wrapper", async () => {
    const { mock, create, launch } = fixture("linux");
    mock.preferred = "edge";
    mock.installed.add("/usr/bin/google-chrome").add("/usr/bin/brave-browser");
    mock.handler = "brave-browser.desktop";
    mock.lines = "8 /opt/brave.com/brave/brave --user-data-dir /tmp/render\n10 /opt/google/chrome/chrome";
    const launcher = create();
    expect(await launcher.inspectBrowserState()).toEqual({ running: false });
    mock.preferred = "chrome";
    await expect(launcher.startBrowser()).rejects.toThrow(/selection changed/u);
    mock.preferred = "edge";
    mock.lines += "\n55 /opt/brave.com/brave/brave";
    expect(await launcher.inspectBrowserState()).toEqual({ running: true });
    expect(launch).not.toHaveBeenCalled();
    mock.lines = "";
    await launcher.inspectBrowserState();
    await launcher.startBrowser();
    expect(launch).toHaveBeenCalledWith("/usr/bin/brave-browser", ["--start-minimized"]);
  });

  it("does not use a relative installation or launch an unrelated executable", async () => {
    const { create, query, launch } = fixture("win32");
    const launcher = create();
    await expect(launcher.inspectBrowserState()).rejects.toThrow(/Install Chrome/u);
    expect(query).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });
});
