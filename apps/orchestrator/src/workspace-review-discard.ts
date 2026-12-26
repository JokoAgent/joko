import { spawn } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

type DiscardResult = "discarded" | "changed" | "blocked" | "failed";

/** The caller already checked the Git path, file type and explicit confirmation. */
export async function discardReviewedFile(absolute: string, reviewed: Stats, revalidate: () => Promise<void>): Promise<DiscardResult> {
  const identity = await lstat(absolute, { bigint: true });
  if (!identity.isFile() || Number(identity.dev) !== reviewed.dev || Number(identity.ino) !== reviewed.ino
    || Number(identity.size) !== reviewed.size) return "changed";
  if (process.platform === "win32") {
    // FILETIME is the number of 100 ns ticks since 1601.
    const written = identity.mtimeNs / 100n + 116444736000000000n;
    return discardWindowsFile(absolute, [identity.dev, identity.ino, identity.size, written].join(":"), revalidate);
  }
  if (!(await lstat(dirname(absolute))).isDirectory()) return "changed";
  const parent = process.platform === "linux" ? await open(dirname(absolute), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
  try {
    await revalidate();
    const path = parent ? join("/proc/self/fd", String(parent.fd), basename(absolute)) : absolute;
    const current = await lstat(path, { bigint: true });
    if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino
      || current.mtimeNs !== identity.mtimeNs || current.ctimeNs !== identity.ctimeNs || current.size !== identity.size) return "changed";
    await unlink(path);
    return "discarded";
  } finally { await parent?.close(); }
}

// Hold every directory without delete sharing while the service rechecks Git.
// Only the checked leaf handle can be disposed. Never chmod a sibling hard link.
const discardCommand = String.raw`
$ErrorActionPreference = 'Stop'
Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class JokoReviewDiscard {
  [StructLayout(LayoutKind.Sequential)]
  struct Info {
    public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WrittenLow, WrittenHigh;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref uint flags, uint size);
  static int Failure(int error) { return error == 5 || error == 32 || error == 33 ? 2 : 1; }
  static ulong Pair(uint high, uint low) { return ((ulong)high << 32) | low; }
  static SafeFileHandle Open(string path, bool directory) {
    string full = path.StartsWith(@"\\") ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
    return CreateFileW(full, directory ? 0x80u : 0x10080u, directory ? 3u : 1u,
      IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
  }
  public static int Run(string path) {
    var dirs = new Stack<string>();
    for (string p = Path.GetDirectoryName(path); p != null; p = Path.GetDirectoryName(p)) dirs.Push(p);
    var pins = new List<SafeFileHandle>();
    try {
      Info info;
      foreach (string dir in dirs) {
        var pin = Open(dir, true);
        pins.Add(pin);
        if (pin.IsInvalid || !GetFileInformationByHandle(pin, out info) || (info.Attributes & 0x410) != 0x10) return 3;
      }
      Console.Out.Write("?");
      Console.Out.Flush();
      string expected = Console.ReadLine();
      if (String.IsNullOrEmpty(expected)) return 3;
      using (var file = Open(path, false)) {
        if (file.IsInvalid) return Failure(Marshal.GetLastWin32Error());
        if (!GetFileInformationByHandle(file, out info) || (info.Attributes & 0x410) != 0) return 3;
        var observed = String.Join(":", info.Volume, Pair(info.IndexHigh, info.IndexLow),
          Pair(info.SizeHigh, info.SizeLow), Pair(info.WrittenHigh, info.WrittenLow));
        if (observed != expected) return 3;
        uint flags = 0x13; // DELETE | POSIX_SEMANTICS | IGNORE_READONLY_ATTRIBUTE
        if (SetFileInformationByHandle(file, 21, ref flags, 4)) return 0;
        int error = Marshal.GetLastWin32Error();
        if (error != 1 && error != 50 && error != 87) return Failure(error);
        uint remove = 1;
        if (SetFileInformationByHandle(file, 4, ref remove, 1)) return 0;
        return Failure(Marshal.GetLastWin32Error());
      }
    } finally { foreach (var pin in pins) pin.Dispose(); }
  }
}
'@
exit [JokoReviewDiscard]::Run($env:JOKO_REVIEW_FILE)
`;

function discardWindowsFile(absolute: string, identity: string, revalidate: () => Promise<void>): Promise<DiscardResult> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || resolve(systemRoot) !== systemRoot) return Promise.resolve("failed");
  return new Promise((resolveResult, reject) => {
    const child = spawn(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", discardCommand], {
        windowsHide: true, shell: false, cwd: systemRoot, stdio: ["pipe", "pipe", "ignore"],
        env: { SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, JOKO_REVIEW_FILE: absolute }
      });
    let confirmed = false;
    const timeout = setTimeout(() => child.kill(), 40_000);
    child.stdin.on("error", () => undefined);
    child.once("error", () => { clearTimeout(timeout); resolveResult("failed"); });
    child.once("close", code => {
      clearTimeout(timeout);
      resolveResult(code === 0 && confirmed ? "discarded" : code === 2 ? "blocked" : code === 3 ? "changed" : "failed");
    });
    child.stdout.once("data", (chunk: Buffer) => {
      if (chunk.toString() !== "?") { child.stdin.end(); return; }
      void revalidate().then(() => {
        if (child.exitCode !== null || child.killed) return;
        confirmed = true;
        child.stdin.end(identity + "\n");
      }, error => { child.stdin.end(); reject(error); });
    });
  });
}
