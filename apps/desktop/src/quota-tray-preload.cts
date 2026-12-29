import type { IpcRendererEvent } from "electron";
import type { QuotaTrayFrame, QuotaTrayAction } from "@joko/contracts";

const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");

// Installed only in the isolated local panel. No general IPC, filesystem,
// connection or ordinary desktop window bridge is exposed.
if (process.isMainFrame) contextBridge.exposeInMainWorld("jokoQuotaTray", Object.freeze({
  subscribe(listener: (frame: QuotaTrayFrame | null) => void) {
    if (typeof listener !== "function") throw new TypeError("Expected a quota view listener.");
    const receive = (_event: IpcRendererEvent, frame: QuotaTrayFrame | null) => listener(frame);
    ipcRenderer.on("joko:quota-tray:view", receive);
    return () => ipcRenderer.removeListener("joko:quota-tray:view", receive);
  },
  send(revision: number, action: QuotaTrayAction) {
    ipcRenderer.send("joko:quota-tray:action", revision, action);
  }
}));
