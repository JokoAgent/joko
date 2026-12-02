import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { BrowserWindowConstructorOptions } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { PartnerNetworkHtmlWindows } from "../src/partner-network-html-preview.js";

const state = vi.hoisted(() => ({ windows: [] as Array<{ options: BrowserWindowConstructorOptions; isDestroyed(): boolean }>,
  partitions: [] as string[] }));
vi.mock("electron", () => ({
  BrowserWindow: class extends EventEmitter {
    destroyed = false;
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, setWebRTCIPHandlingPolicy() {} });
    constructor(readonly options: BrowserWindowConstructorOptions) { super(); state.windows.push(this); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    async loadURL() {}
    show() {}
  },
  session: { fromPartition(id: string) {
    state.partitions.push(id);
    return Object.assign(new EventEmitter(), { enableNetworkEmulation() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
      setDisplayMediaRequestHandler() {}, webRequest: { onBeforeRequest() {} }, protocol: { handle() {}, unhandle() {} }, async clearStorageData() {} });
  } }
}));

afterEach(() => { state.windows.length = 0; state.partitions.length = 0; vi.useRealTimers(); });
it("isolates each document and expires a window unless its original renderer still holds authority", async () => {
  vi.useFakeTimers();
  const views = new PartnerNetworkHtmlWindows(), owner = { id: "original-renderer", isCurrent: () => true };
  const other = { id: "replacement-renderer", isCurrent: () => true }, input = { name: "result.HTM", bytes: new TextEncoder().encode("<p>Result</p>") };
  const first = randomUUID(), second = randomUUID();
  expect(await views.open({ ...input, requestId: first }, owner)).toBe(true);
  expect(await views.open({ ...input, requestId: second }, owner)).toBe(true);
  expect(new Set(state.partitions).size).toBe(2); expect(state.partitions.every(id => !id.startsWith("persist:"))).toBe(true);
  expect(state.windows[0]?.options.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false });
  expect(state.windows[0]?.options.webPreferences?.preload).toBeUndefined();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(views.renew(first, other)).toBe(false); views.close(first, other);
  expect(state.windows[0]?.isDestroyed()).toBe(false);
  expect(views.renew(second, owner)).toBe(true); await vi.advanceTimersByTimeAsync(3_001);
  expect(state.windows[0]?.isDestroyed()).toBe(true); expect(state.windows[1]?.isDestroyed()).toBe(false);
  views.retire(owner.id); expect(state.windows[1]?.isDestroyed()).toBe(true);
  expect(views.renew(second, owner)).toBe(false);
});
