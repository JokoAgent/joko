import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { ElectronApplication, Page } from "playwright-core";

const execFileAsync = promisify(execFile);

export async function observeNativeWorkspacePreview(application: ElectronApplication, page: Page, profilePath: string):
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
  const source = join(profilePath, "preview-windows.swift");
  const probe = join(profilePath, "preview-windows");
  // Read the window server directly. JavaScript for Automation leaves the
  // returned CFArray bridged as a reference on some macOS runners.
  await writeFile(source, `
import CoreGraphics
import Foundation

enum ProbeError: Error { case noWindowServer }
guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
  kCGNullWindowID) as? [[String: Any]] else { throw ProbeError.noWindowServer }
let windowNumbers = windows.compactMap { window -> UInt32? in
  guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.intValue == ${pid},
    let bounds = window[kCGWindowBounds as String] as? [String: Any],
    let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
    frame.width > 96 && frame.height > 96 else { return nil }
  return (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value
}
print(String(decoding: try JSONEncoder().encode(windowNumbers), as: UTF8.self))
`);
  await execFileAsync("/usr/bin/xcrun", ["swiftc", source, "-o", probe], { timeout: 25_000 });
  const windows = async (): Promise<readonly number[]> =>
    JSON.parse((await execFileAsync(probe, [], { timeout: 5_000 })).stdout) as number[];
  const baseline = new Set(await windows());
  if (baseline.size === 0) throw new Error("The focused packaged Desktop window is missing from the macOS window server.");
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
