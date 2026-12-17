import { randomUUID } from "node:crypto";
import type { DesktopAppearanceReply, DesktopAppearanceValues, RendererPreferenceValues } from "@joko/contracts";
import type { BrowserContext, Page } from "playwright-core";
import { expect, vi } from "vitest";
import { nativeRunTimeoutMs } from "./test-deadlines.js";

type Counts = { appliedFields: number; retainedFields: number };
interface Endpoint { isDestroyed(): boolean; send(channel: string, value: unknown): void }
export interface AppearancePort {
  read(check: () => void): Promise<{ clientStoreId: string; values: DesktopAppearanceValues } | undefined>;
  apply(clientStoreId: string, action: { kind: "apply"; operationKey: string; bodyHash: string; values: DesktopAppearanceValues }, check: () => void): Promise<Counts>;
  readPreferences(check: () => void): Promise<{ clientStoreId: string; values: RendererPreferenceValues } | undefined>;
  applyPreferences(clientStoreId: string, action: { kind: "applyPreferences"; operationKey: string; bodyHash: string; values: RendererPreferenceValues },
    check: () => void): Promise<Counts | { rendererReviewRejected: true }>;
}
interface Host extends AppearancePort {
  ready(endpoint: Endpoint, occurrence: string, id: unknown): void;
  authorize(endpoint: Endpoint, occurrence: string, id: unknown): boolean;
  reply(endpoint: Endpoint, occurrence: string, id: unknown, result: unknown): void;
  retire(): void;
}

/** Mount the actual preload, Main request owner, and production Web app in an isolated Chromium profile.
 * The four Electron IPC channels are carried over Playwright, including the synchronous authorization
 * immediately before the renderer commits its own real IndexedDB transaction. */
export async function mountAppearanceRenderer(context: BrowserContext, origin: string, managed?: {
  connection: { profileId: string; deviceId: string; serverId: string; name: string; origin: string }; credentials: Map<string, string>;
}) {
  const { DesktopSetupAppearanceHost } = await vi.importActual<{ DesktopSetupAppearanceHost: new(
    current: () => { contents: Endpoint; occurrence: string } | undefined
  ) => Host }>("../../desktop/src/setup-appearance-host.js");
  const { compiledPreloadSource } = await vi.importActual<{ compiledPreloadSource(): string }>("../../desktop/test/support/preload-source.js");
  const page = await context.newPage(), occurrence = randomUUID();
  const document: Endpoint = { isDestroyed: () => page.isClosed(), send(channel, value) {
    void page.evaluate(data => window.dispatchEvent(new CustomEvent("fixture-electron-message", { detail: data })), { channel, value }).catch(() => {});
  } };
  const host = new DesktopSetupAppearanceHost(() => page.isClosed() ? undefined : { contents: document, occurrence });
  if (managed) await page.exposeBinding("managedSetupFixtureIpc", (sender, channel: string, id?: string, value?: string) => {
    if (sender.frame !== page.mainFrame() || new URL(sender.frame.url()).origin !== origin) throw new Error("Wrong local application document.");
    if (channel === "joko:app:get-info") return { name: managed.connection.name, version: "0.1.0", defaultDeviceName: managed.connection.name,
      platform: process.platform, electronVersion: "39.0.0", persistentCredentialStorage: true };
    if (channel === "joko:discovery:scan") return [];
    if (channel === "joko:managed-orchestrator:get-connection") return managed.connection;
    if (channel === "joko:managed-orchestrator:get-status") return { state: "ready", connection: managed.connection };
    if (channel === "joko:credential:get" && id) return managed.credentials.get(id);
    if (channel === "joko:credential:set" && id && value) { managed.credentials.set(id, value); return; }
    if (channel === "joko:credential:delete" && id) { managed.credentials.delete(id); return; }
    throw new Error("Unknown managed setup IPC channel.");
  });
  let storeId: string | undefined;
  await page.exposeBinding("appearanceFixtureIpc", (sender, channel: string, claimed: string, id: unknown, reply?: DesktopAppearanceReply) => {
    if (sender.frame !== page.mainFrame() || new URL(sender.frame.url()).origin !== origin ||
      claimed !== occurrence) throw new Error("Wrong fixture document.");
    if (channel === "joko:setup-appearance:ready") {
      host.ready(document, occurrence, id); storeId = typeof id === "string" ? id : undefined;
    } else if (channel === "joko:setup-appearance:reply") host.reply(document, occurrence, id, reply);
    else throw new Error("Unknown appearance IPC channel.");
  });
  const authorize = origin + "/__fixture-appearance-authorize/";
  await page.route(authorize + "*", route => {
    const request = route.request(), allowed = request.frame() === page.mainFrame() &&
      host.authorize(document, occurrence, request.url().slice(authorize.length));
    return route.fulfill({ contentType: "text/plain", body: String(allowed) });
  });
  await page.addInitScript({ content: `(() => {
    const module = { exports: {} }, exports = module.exports, process = { platform: ${JSON.stringify(process.platform)}, argv: [] };
    const listeners = new Map(), occurrence = ${JSON.stringify(occurrence)}, authorize = ${JSON.stringify(authorize)};
    window.addEventListener("fixture-electron-message", e => listeners.get(e.detail.channel)?.({}, e.detail.value));
    const require = () => ({
      contextBridge: { exposeInMainWorld(name, api) {
        Object.defineProperty(window, name, { value: Object.freeze({ platform: api.platform, capabilities: [],
          setupAppearance: api.setupAppearance, appInfo: api.appInfo, applicationMenu: api.applicationMenu, window: api.window,
          ...(typeof window.managedSetupFixtureIpc === "function" ? { managedOrchestrator: api.managedOrchestrator, credentials: api.credentials,
            discovery: api.discovery, runtimeProcessMonitor: api.runtimeProcessMonitor, setTrayIcon: api.setTrayIcon } : {}) }) });
      } },
      ipcRenderer: {
        sendSync(channel, captured, id) {
          if (channel === "joko:main-document:occurrence:get") return occurrence;
          if (channel === "joko:setup-appearance:authorize" && captured === occurrence) {
            const xhr = new XMLHttpRequest();
            xhr.open("GET", authorize + encodeURIComponent(id), false); xhr.send(); return xhr.responseText === "true";
          }
          return false;
        },
        invoke(channel, ...args) {
          if (channel.startsWith("joko:setup-appearance:")) return window.appearanceFixtureIpc(channel, ...args);
          if (typeof window.managedSetupFixtureIpc === "function" && (channel === "joko:app:get-info" || channel === "joko:discovery:scan"
            || channel.startsWith("joko:managed-orchestrator:") || channel.startsWith("joko:credential:"))) {
            return window.managedSetupFixtureIpc(channel, ...args);
          }
          return Promise.resolve();
        },
        on(channel, fn) { listeners.set(channel, fn); },
        removeListener(channel, fn) { if (listeners.get(channel) === fn) listeners.delete(channel); }
      }
    });
    ${compiledPreloadSource()}
  })();` });
  const startupErrors: string[] = [];
  const observeStartupError = (error: Error) => {
    if (startupErrors.length < 8) startupErrors.push(error.message.slice(0, 300));
  };
  page.on("pageerror", observeStartupError);
  try {
    await page.bringToFront();
    const navigation = await page.goto(origin + "/#/tasks");
    expect(navigation?.ok(), `Appearance renderer at ${origin} returned HTTP ${navigation?.status() ?? "none"}`).toBe(true);
    await expect.poll(() => ({ registered: storeId !== undefined, startupErrors }), {
      message: `Appearance renderer at ${origin} must register its IndexedDB identity`,
      timeout: Math.max(20_000, nativeRunTimeoutMs)
    }).toMatchObject({ registered: true });
  } catch (error) {
    host.retire();
    await page.close().catch(() => undefined);
    throw error;
  } finally { page.off("pageerror", observeStartupError); }
  return { page, host, get storeId() { return storeId; }, async close() { host.retire(); await page.close(); } };
}

/** Seed an older durable UI row or inspect the receiving renderer's committed row independently of its receipt. */
export function appearanceRow(page: Page, patch?: Record<string, unknown>) {
  return page.evaluate(async changes => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("joko-ui");
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction("preferences", changes ? "readwrite" : "readonly"), store = tx.objectStore("preferences");
      const done = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const request = store.get("ui"); request.onsuccess = () => resolve(request.result ?? {}); request.onerror = () => reject(request.error);
      });
      if (changes) store.put({ ...result, ...changes }, "ui");
      await done;
      return result;
    } finally { db.close(); }
  }, patch);
}
