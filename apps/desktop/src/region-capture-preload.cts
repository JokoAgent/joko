const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("jokoRegionCapture", Object.freeze({
    read: () => ipcRenderer.invoke("joko:region-capture:read"),
    pin: (action: string, value?: number | boolean, x?: number, y?: number) =>
      ipcRenderer.invoke("joko:region-capture:pin", action, value, x, y),
    onPinChanged: (listener: (state: unknown) => void) => {
      const changed = (_event: unknown, state: unknown) => listener(state);
      ipcRenderer.on("joko:region-capture:pin:changed", changed);
      return () => { ipcRenderer.removeListener("joko:region-capture:pin:changed", changed); };
    },
    setTranslation: (preference: string) => ipcRenderer.invoke("joko:region-capture:translation:set", preference),
    onTranslationChanged: (listener: (menu: unknown) => void) => {
      const changed = (_event: unknown, menu: unknown) => listener(menu);
      ipcRenderer.on("joko:region-capture:translation:changed", changed);
      return () => { ipcRenderer.removeListener("joko:region-capture:translation:changed", changed); };
    },
    select: (rectangle: { left: number; top: number; right: number; bottom: number }) =>
      ipcRenderer.invoke("joko:region-capture:select", rectangle),
    copyColor: (x: number, y: number, format: "hex" | "rgb") => ipcRenderer.invoke("joko:region-capture:color", x, y, format),
    clear: () => ipcRenderer.invoke("joko:region-capture:clear"),
    listWindows: () => ipcRenderer.invoke("joko:region-capture:list-windows"),
    elements: (x: number, y: number) => ipcRenderer.invoke("joko:region-capture:elements", x, y),
    selectWindow: (id: string) => ipcRenderer.invoke("joko:region-capture:select-window", id),
    action: (name: "copy" | "save" | "attach" | "ask" | "pin" | "translate" | "explain" | "extract", bytes: Uint8Array, language?: string) =>
      ipcRenderer.invoke("joko:region-capture:action", name, bytes, language),
    startLive: (mode: "scroll" | "gif" | "video" | "mp4", microphone: boolean, systemAudio: boolean) =>
      ipcRenderer.invoke("joko:region-capture:live:start", mode, microphone, systemAudio),
    showLive: () => ipcRenderer.invoke("joko:region-capture:live:show"),
    moveLive: (expanded: boolean, x: number, y: number) => ipcRenderer.invoke("joko:region-capture:live:move", expanded, x, y),
    pauseLive: (paused: boolean) => ipcRenderer.invoke("joko:region-capture:live:pause", paused),
    readSystemAudio: (grant: string) => ipcRenderer.invoke("joko:region-capture:live:audio", grant),
    autoScroll: (command: "start" | "stop" | "step") => ipcRenderer.invoke("joko:region-capture:live:scroll", command),
    endLive: (keepOutput: boolean, bytes?: Uint8Array) => ipcRenderer.invoke("joko:region-capture:live:end", keepOutput, bytes),
    recordingAction: (name: "copy" | "save") => ipcRenderer.invoke("joko:region-capture:recording:action", name),
    minimizeRecording: () => ipcRenderer.invoke("joko:region-capture:recording:minimize"),
    minimizeEditor: () => ipcRenderer.invoke("joko:region-capture:editor:minimize"),
    onShortcutStop: (listener: () => void) => {
      const receive = () => listener();
      ipcRenderer.on("joko:region-capture:live:stop", receive);
      return () => { ipcRenderer.removeListener("joko:region-capture:live:stop", receive); };
    },
    cancel: () => ipcRenderer.invoke("joko:region-capture:cancel")
  }));
}
