import { spawn } from "node:child_process";
import type { BrowserWindow } from "electron";
import { resolveHashedNativeHelper } from "./native-helper-module.js";
import type { NativeWorkspacePreviewHandle } from "./native-workspace-file-source.js";

let currentMacPreview: NativeWorkspacePreviewHandle | undefined;

export async function showNativeWorkspaceSystemPreview(path: string, owner: BrowserWindow, windowsHelperDirectory: string,
  assertCurrent: () => Promise<void>): Promise<NativeWorkspacePreviewHandle> {
  if (process.platform === "darwin") {
    await assertCurrent();
    currentMacPreview?.close();
    const preview = { ready: Promise.resolve(true), close: () => {
      if (currentMacPreview !== preview) return;
      currentMacPreview = undefined;
      if (!owner.isDestroyed()) owner.closeFilePreview();
    } };
    owner.previewFile(path);
    currentMacPreview = preview;
    return preview;
  }
  const executable = process.platform === "win32" ? resolveHashedNativeHelper({ directory: windowsHelperDirectory,
    platform: process.platform, architecture: process.arch }, "joko-windows-file-preview.exe", 2 * 1024 * 1024) : undefined;
  if (!executable) return { ready: Promise.resolve(false), close: () => undefined };
  await assertCurrent();
  const hwnd = owner.getNativeWindowHandle().readBigUInt64LE().toString();
  const child = spawn(executable, [hwnd, String(process.pid), path], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 750);
    timer.unref();
    child.once("exit", () => clearTimeout(timer));
  };
  child.stdin.on("error", () => undefined);
  const ready = new Promise<boolean>(resolve => {
    const finish = (ok: boolean) => { clearTimeout(timeout); resolve(ok); };
    const timeout = setTimeout(() => { close(); finish(false); }, 12_000);
    timeout.unref();
    let response = "";
    child.stdout.on("data", (part: Buffer) => {
      response += part.subarray(0, 64).toString("ascii");
      if ((response === "preview-ready\n" || response === "preview-ready\r\n") && !closed) { finish(true); return; }
      if (!"preview-ready\n".startsWith(response) && !"preview-ready\r\n".startsWith(response)) { close(); finish(false); }
    });
    child.once("error", () => finish(false));
    child.once("exit", () => { closed = true; finish(false); });
  });
  return { ready, close };
}
