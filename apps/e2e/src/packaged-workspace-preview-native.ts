import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { ElectronApplication, Page } from "playwright-core";

const execFileAsync = promisify(execFile);

interface PreviewObserver {
  opened(path: string): Promise<boolean>;
  closed(): Promise<boolean>;
  diagnostics?(): Promise<unknown>;
}

interface MacWindow {
  id: number;
  width: number;
  height: number;
  layer: number;
  alpha: number;
}

export async function observeNativeWorkspacePreview(application: ElectronApplication, page: Page, profilePath: string):
  Promise<PreviewObserver> {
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
struct Surface: Encodable {
  let id: UInt32
  let width: CGFloat
  let height: CGFloat
  let layer: Int
  let alpha: Double
}
let surfaces = windows.compactMap { window -> Surface? in
  guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.intValue == ${pid},
    let id = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
    let bounds = window[kCGWindowBounds as String] as? [String: Any],
    let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
    frame.width > 96 && frame.height > 96 else { return nil }
  return Surface(id: id, width: frame.width, height: frame.height,
    layer: (window[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
    alpha: (window[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1)
}
print(String(decoding: try JSONEncoder().encode(surfaces), as: UTF8.self))
`);
  await execFileAsync("/usr/bin/xcrun", ["swiftc", source, "-o", probe], { timeout: 25_000 });
  const windows = async (): Promise<MacWindow[]> =>
    JSON.parse((await execFileAsync(probe, [], { timeout: 5_000 })).stdout) as MacWindow[];
  const original = await windows();
  const baseline = new Set(original.map(surface => surface.id));
  if (baseline.size === 0) throw new Error("The focused packaged Desktop window is missing from the macOS window server.");
  await owner.evaluate(window => {
    const calls = { opened: 0, closed: 0, events: [] as string[] };
    Reflect.set(window, "testQuickLookCalls", calls);
    window.on("close", () => { calls.events.push("owner-close"); });
    window.on("hide", () => { calls.events.push("owner-hide"); });
    window.on("minimize", () => { calls.events.push("owner-minimize"); });
    const preview = window.previewFile.bind(window);
    const close = window.closeFilePreview.bind(window);
    window.previewFile = (file: string, displayName?: string) => {
      preview(file, displayName);
      calls.events.push("preview-returned");
      calls.opened++;
      Reflect.set(window, "testOriginalQuickLookPath", file);
    };
    window.closeFilePreview = () => {
      calls.events.push("close-requested");
      close();
      calls.events.push("close-returned");
      calls.closed = calls.opened;
    };
  });
  const readCalls = () => owner.evaluate(window => Reflect.get(window, "testQuickLookCalls") as {
    opened: number; closed: number; events: string[];
  });
  let previous: MacWindow[] = [], previousPath: string | undefined;
  let last: MacWindow[] = [];
  const panels: MacWindow[][] = [];
  return {
    opened: async path => {
      const currentPath = await owner.evaluate(window => Reflect.get(window, "testOriginalQuickLookPath") as string | undefined);
      last = await windows();
      const added = last.filter(surface => !baseline.has(surface.id) && surface.alpha > 0);
      // Require the same visible surface twice, outside the opening animation.
      const stable = added.filter(surface => previous.some(row => row.id === surface.id && row.width === surface.width
        && row.height === surface.height && row.alpha === surface.alpha));
      const ready = path === currentPath && path === previousPath && stable.length > 0;
      previousPath = currentPath;
      previous = added;
      if (ready) panels.push(stable);
      return ready;
    },
    closed: async () => {
      const calls = await readCalls();
      last = await windows();
      return calls.opened > 0 && calls.closed === calls.opened && last.every(surface => baseline.has(surface.id));
    },
    diagnostics: async () => ({ original, panels, last, calls: await readCalls() })
  };
}
