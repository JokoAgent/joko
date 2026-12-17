import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { ElectronApplication, Page } from "playwright-core";

const execFileAsync = promisify(execFile);

export async function observeNativeWorkspacePreview(application: ElectronApplication, page: Page):
  Promise<{ opened: (path: string) => Promise<boolean>; closed: () => Promise<boolean> }> {
  const owner = await application.browserWindow(page);
  if (process.platform === "win32") {
    const handle = await owner.evaluate(window => window.getNativeWindowHandle().readBigUInt64LE().toString());
    if (!/^\d+$/u.test(handle)) throw new Error("Missing packaged Desktop owner window.");
    const command = Buffer.from(`
      $ErrorActionPreference = 'Stop'
      Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class JokoPreviewWindows {
  private delegate bool Visit(IntPtr window, IntPtr context);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Visit callback, IntPtr context);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint relationship);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder value, int capacity);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder value, int capacity);
  public static string[] Titles(IntPtr owner) {
    var titles = new List<string>();
    EnumWindows((window, ignored) => {
      if (GetWindow(window, 4) != owner || !IsWindowVisible(window)) return true;
      var value = new StringBuilder(1024);
      GetClassName(window, value, value.Capacity);
      if (value.ToString() != "JokoFilePreview") return true;
      value.Clear();
      GetWindowText(window, value, value.Capacity);
      titles.Add(value.ToString());
      return true;
    }, IntPtr.Zero);
    return titles.ToArray();
  }
}
'@
      [JokoPreviewWindows]::Titles([IntPtr][long]${handle})
    `, "utf16le").toString("base64");
    const titles = async () => (await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", command],
      { windowsHide: true, timeout: 5_000 })).stdout.trim().split(/\r?\n/u).filter(Boolean);
    return { opened: async path => (await titles()).includes(basename(path)), closed: async () => (await titles()).length === 0 };
  }

  const pid = await application.evaluate(({ app }) => {
    if (!app.isPackaged) throw new Error("Quick Look requires the packaged Desktop test.");
    return process.pid;
  });
  const windows = async (): Promise<readonly number[]> => JSON.parse((await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", `
    ObjC.import('CoreGraphics');
    const windows = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(1, 0));
    JSON.stringify(windows.filter(window => window.kCGWindowOwnerPID === ${pid}
      && window.kCGWindowBounds.Width > 96 && window.kCGWindowBounds.Height > 96).map(window => window.kCGWindowNumber));
  `], { timeout: 5_000 })).stdout) as number[];
  const baseline = new Set(await windows());
  await owner.evaluate(window => {
    const preview = window.previewFile.bind(window);
    window.previewFile = (file: string, displayName?: string) => {
      preview(file, displayName);
      Reflect.set(window, "testOriginalQuickLookPath", file);
    };
  });
  const macPanelVisible = async () => (await windows()).some(id => !baseline.has(id));
  return {
    opened: async path => await owner.evaluate(window => Reflect.get(window, "testOriginalQuickLookPath") as string | undefined) === path
      && await macPanelVisible(),
    closed: async () => !await macPanelVisible()
  };
}
