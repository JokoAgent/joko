import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { extensionDraftSdk } from "./extension-draft-sdk.js";
import { PluginViewRetention } from "./plugin-view-retention.js";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
  EXTENSION_APPEARANCE_MAX_BYTES, extensionAppearanceAccepts, extensionSettingsSdkSource, isExtensionSelectedText, isExtensionTaskPageId,
  parseExtensionAppearanceReference, type ExtensionAppearanceReference, type ExtensionAppearanceResourceKind
} from "@joko/contracts";
import { appearanceResourceMediaType } from "./extension-appearance-resource.js";
import type { ExtensionAppearanceAsset } from "./extension-surface-manifest.js";

import { extensionHostUiView, type ExtensionHostUiPlacement, type ExtensionLibraryDescriptor, type ExtensionMainViewDescriptor, type ExtensionTaskViewDescriptor, type ExtensionSettingsDescriptor, type ExtensionRoutineEventsDescriptor, type ExtensionRuntimeDescriptor } from "./extension-surface-manifest.js";
import { hostViewLifecycleScript, EXTENSION_VIEW_LIFECYCLE_ASSET, EXTENSION_VIEW_LIFECYCLE_SCRIPT, MOBILE_SETTINGS_LIFECYCLE_SCRIPT, HOST_SETTINGS_LIFECYCLE_SCRIPT } from "./extension-view-lifecycle.js";
import { inspectPiPackageCatalog } from "./pi-package-compatibility.js";
import { isolatedExtensionDocument } from "./extension-main-view-document.js";
import { MCP_APPS_MAX_BYTES } from "./mcp-apps/protocol.js";
import type { PiInstalledPackageLease, PiResourceManager } from "./resource-manager.js";

export const EXTENSION_MAIN_VIEW_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors *",
  "form-action 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "worker-src 'none'",
  "manifest-src 'none'"
].join("; ");

export interface ExtensionMainViewAuthority {
  readonly extensionId: string;
  readonly form?: true;
  readonly resourceId: string;
  readonly backendId: string;
  readonly backendRevision: bigint;
  readonly backendGeneration: number;
  readonly resourceRevision: bigint;
  readonly discoveredRevision: string;
  readonly packageName: string;
  readonly packageVersion?: string;
  readonly extensionEntry: string;
  readonly mainView: ExtensionMainViewDescriptor;
  readonly taskView?: ExtensionTaskViewDescriptor & { readonly sessionId: string; readonly sessionCreatedAt: number; readonly targetId: string };
  readonly hostUi?: {
    readonly placement: ExtensionHostUiPlacement;
    readonly viewId: string;
    readonly scope: "global" | "task";
    readonly approvalRevision: string;
    readonly acceptsSelection?: true;
    readonly hasSettings?: true;
    readonly taskGeneration?: number;
    readonly contextEnabled?: true;
    readonly draftEnabled?: true;
    readonly visibilityEnabled?: true;
    readonly appearanceFields?: readonly string[];
  };
  readonly settings?: ExtensionSettingsDescriptor;
  readonly mobileSettings?: true;
  readonly library?: ExtensionLibraryDescriptor;
  /** A node-owned resident publisher uses an inspected HTML entry independent of the visible view. */
  readonly routineEvents?: ExtensionRoutineEventsDescriptor;
  readonly runtime?: ExtensionRuntimeDescriptor;
}

export interface ExtensionMainViewSurface {
  readonly id: string;
  readonly extensionId: string;
  readonly authority: ExtensionMainViewAuthority;
  readonly endpoint: string;
  readonly title?: string;
  readonly icon?: ExtensionMainViewDescriptor["icon"];
  readonly expiresAt: number;
}

export interface ExtensionMainViewAsset {
  readonly status: 200;
  readonly mimeType: string;
  readonly contentLength: number;
  readonly body?: Buffer;
  readonly headers: Readonly<Record<string, string>>;
  readonly lifetime?: AbortSignal;
}

export class ExtensionMainViewError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 405 | 410 | 413 | 416 | 429,
    message: string
  ) {
    super(message);
    this.name = "ExtensionMainViewError";
  }
}

export interface ExtensionMainViewManagerOptions {
  readonly retention?: PluginViewRetention;
  readonly resources: Pick<PiResourceManager, "acquireInstalledPackage">;
  readonly rootDirectory: string;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly maximumSurfaces?: number;
  readonly maximumAssetBytes?: number;
  readonly onSurfaceRevoked?: (surfaceId: string, connectionId: string) => void;
}

interface ActiveSurface {
  readonly id: string;
  readonly tokenDigest: Buffer;
  readonly endpoint: string;
  readonly authority: ExtensionMainViewAuthority;
  readonly connectionId: string;
  readonly settingsBridgeScript?: Buffer;
  readonly taskContextScript?: Buffer;
  readonly root: string;
  readonly viewRoot: string;
  readonly appearanceAssets?: readonly ExtensionAppearanceAsset[];
  readonly entryRelativePath: string;
  readonly lease: PiInstalledPackageLease;
  readonly assertAuthorityCurrent: () => void | Promise<void>;
  expiresAt: number;
  background?: { expiresAt: number; release(): void };
  readonly lifetime: AbortController;
}

const SURFACE_ID = /^extension_surface_[a-f0-9]{32}$/u;
const TOKEN = /^[a-f0-9]{64}$/u;
const EXTENSION_ID = /^extension_[a-f0-9]{32}$/u;
const SAFE_CONNECTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_MAXIMUM_SURFACES = 32;
const DEFAULT_MAXIMUM_ASSET_BYTES = 256 * 1024 * 1024;
const LIBRARY_BRIDGE_ASSET = "__joko_extension_library_bridge__.js";
const TASK_CONTEXT_ASSET = "__joko_extension_task_context__.js";
const SETTINGS_BRIDGE_ASSET = "__joko_extension_settings_bridge__.js";
const LIBRARY_BRIDGE_SCRIPT = Buffer.from(String.raw`(() => {
  "use strict";
  const pending = new Map();
  const transportReady = "joko:extension-library-transport-ready";
  const transportMarker = Symbol.for("joko.extension-library-mobile.transport");
  let sequence = 0;
  addEventListener("message", event => {
    if (event.source !== parent) return;
    const data = event.data;
    if (!data || data.type !== "joko:extension-library-response" || data.version !== 1 || typeof data.id !== "string") return;
    const entry = pending.get(data.id);
    if (!entry) return;
    const value = data.ok === true && data.result && typeof data.result === "object"
      ? Object.freeze({ ...data.result, ok: true })
      : data.ok === false && data.error && typeof data.error.code === "string" && typeof data.error.message === "string"
        ? Object.freeze({ ok: false, errorCode: data.error.code, message: data.error.message })
        : null;
    if (!value) return;
    pending.delete(data.id);
    clearTimeout(entry.timer);
    if (entry.ready) removeEventListener(transportReady, entry.ready);
    entry.resolve(value);
  });
  const library = operation => new Promise(resolve => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const id = "library_" + (++sequence).toString(36) + "_" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    const timer = setTimeout(() => {
      const entry = pending.get(id);
      pending.delete(id);
      if (entry && entry.ready) removeEventListener(transportReady, entry.ready);
      resolve(Object.freeze({ ok: false, errorCode: "TIMEOUT", message: "Extension Library request timed out." }));
    }, 60000);
    const send = () => {
      if (pending.has(id)) parent.postMessage({ type: "joko:extension-library-request", version: 1, id, operation }, "*");
    };
    const entry = { resolve, timer };
    pending.set(id, entry);
    if (window.ReactNativeWebView && !window[transportMarker]) {
      entry.ready = () => { removeEventListener(transportReady, entry.ready); send(); };
      addEventListener(transportReady, entry.ready);
    } else send();
  });
  Object.defineProperty(window, "joko", { value: Object.freeze({ library }), writable: false, configurable: false });
})();`, "utf8");

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".ogg": "audio/ogg",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

/** Process-local owner for exact-generation, connection-scoped Extension UI. */
export class ExtensionMainViewManager {
  readonly #resources: ExtensionMainViewManagerOptions["resources"];
  readonly #rootDirectory: string;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #maximumSurfaces: number;
  readonly #maximumAssetBytes: number;
  readonly #onSurfaceRevoked: ExtensionMainViewManagerOptions["onSurfaceRevoked"];
  readonly #retention: PluginViewRetention;
  readonly #surfaces = new Map<string, ActiveSurface>();
  #tail: Promise<void> = Promise.resolve();
  #expirationTimer?: NodeJS.Timeout;
  #initialized = false;
  #closed = false;

  constructor(options: ExtensionMainViewManagerOptions) {
    if (!isAbsolute(options.rootDirectory) || resolve(options.rootDirectory) !== options.rootDirectory) {
      throw new Error("Extension main-view root must be a normalized absolute path.");
    }
    this.#resources = options.resources;
    this.#retention = options.retention ?? new PluginViewRetention();
    this.#rootDirectory = options.rootDirectory;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = positiveInteger(options.ttlMs ?? DEFAULT_TTL_MS, "Extension main-view TTL");
    this.#maximumSurfaces = positiveInteger(options.maximumSurfaces ?? DEFAULT_MAXIMUM_SURFACES, "Extension main-view surface limit");
    this.#maximumAssetBytes = positiveInteger(options.maximumAssetBytes ?? DEFAULT_MAXIMUM_ASSET_BYTES, "Extension main-view asset limit");
    this.#onSurfaceRevoked = options.onSurfaceRevoked;
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return;
    await mkdir(this.#rootDirectory, { recursive: true, mode: 0o700 });
    await assertCanonicalDirectory(this.#rootDirectory, "Extension main-view root");
    for (const entry of await readdir(this.#rootDirectory, { withFileTypes: true })) {
      if (entry.name.includes("/") || entry.name.includes("\\") || entry.name === "." || entry.name === "..") {
        throw new Error("Extension main-view root contains an unsafe entry.");
      }
      await removeOwnedSurfacePath(this.#rootDirectory, join(this.#rootDirectory, entry.name));
    }
    this.#expirationTimer = setInterval(() => { void this.#expire(); }, Math.min(this.#ttlMs, 30_000));
    this.#expirationTimer.unref?.();
    this.#initialized = true;
  }

  async open(input: {
    readonly authority: ExtensionMainViewAuthority;
    readonly selectedText?: string;
    readonly connectionId: string;
    readonly assertAuthorityCurrent: () => void | Promise<void>;
  }): Promise<ExtensionMainViewSurface> {
    this.#assertReady();
    validateAuthority(input.authority);
    const selectedText = input.selectedText;
    if (input.authority.hostUi?.acceptsSelection ? !isExtensionSelectedText(selectedText) : selectedText !== undefined) {
      throw new Error("The view does not match the message selection.");
    }
    if (!SAFE_CONNECTION_ID.test(input.connectionId)) throw new Error("Extension main-view connection ID is invalid.");
    return this.#mutate(async () => {
      await this.#destroyExpired(this.#now());
      const isMainView = input.authority.runtime === undefined && input.authority.routineEvents === undefined
        && input.authority.taskView === undefined && input.authority.hostUi === undefined;
      const previousViews = isMainView && input.authority.mainView.multiple !== true ? [...this.#surfaces.values()].filter(surface =>
        surface.connectionId === input.connectionId && surface.authority.extensionId === input.authority.extensionId
        && (surface.authority.settings !== undefined) === (input.authority.settings !== undefined)
        && surface.authority.runtime === undefined && surface.authority.routineEvents === undefined
        && surface.authority.taskView === undefined && surface.authority.hostUi === undefined) : [];
      if (this.#surfaces.size - previousViews.length >= this.#maximumSurfaces) {
        throw new ExtensionMainViewError(429, "Extension main-view surface limit reached.");
      }
      await input.assertAuthorityCurrent();
      const lease = await this.#resources.acquireInstalledPackage({
        resourceId: input.authority.resourceId,
        backendId: input.authority.backendId,
        expectedResourceVersion: input.authority.resourceRevision,
        expectedDiscoveredRevision: input.authority.discoveredRevision,
        expectedPackageIdentity: input.authority.packageName,
        ...(input.authority.packageVersion === undefined ? {} : { expectedPackageVersion: input.authority.packageVersion })
      });
      const id = `extension_surface_${randomUUID().replaceAll("-", "")}`;
      const token = randomBytes(32).toString("hex");
      const root = join(this.#rootDirectory, id);
      try {
        await mkdir(root, { recursive: false, mode: 0o700 });
        const packageRoot = join(root, "package");
        await mkdir(packageRoot, { recursive: false, mode: 0o700 });
        const snapshot = await lease.snapshotTo(packageRoot);
        if (snapshot.discoveredRevision !== input.authority.discoveredRevision) {
          throw new Error("Extension main-view snapshot does not match its Resource generation.");
        }
        const catalog = await inspectPiPackageCatalog(packageRoot);
        const extension = catalog.extensions.find((entry) => entry.relativePath === input.authority.extensionEntry);
        const publisher = input.authority.routineEvents;
        const runtime = input.authority.runtime;
        const hostUi = input.authority.hostUi;
        const placement = hostUi?.placement;
        const contribution = placement?.kind === "contribution"
          ? extension?.hostUi?.contributions.find(item => item.id === placement.id) : undefined;
        const remoteStatus = placement?.kind === "contribution" ? placement.remoteStatus : undefined;
        if (remoteStatus && (!input.authority.taskView || !contribution?.remoteSessions || contribution.kind !== "button"
          || contribution.presentation !== "popover" || contribution.position !== "statusbar" && contribution.position !== "statusbar.trailing"
          || !extension?.hostUi?.capabilities?.includes("history") || hostUi?.draftEnabled || hostUi?.contextEnabled))
          throw new Error("The paired task status page is unavailable.");
        if ((contribution?.position === "message.selection") !== !!hostUi?.acceptsSelection)
          throw new Error("The original plugin selection control changed.");
        const hostView = hostUi === undefined ? undefined : hostUi.placement.kind === "page"
          ? extension?.hostUi?.views.find(view => view.id === hostUi.viewId && view.scope === "task" && extension.runtime?.tasks)
          : extensionHostUiView(extension?.hostUi, hostUi.placement);
        const declarationMatches = input.authority.settings !== undefined
          ? sameSettings(extension?.settings, input.authority.settings)
          : hostUi !== undefined ? hostView?.id === hostUi.viewId && hostView.scope === hostUi.scope
            && hostView.html === input.authority.mainView.html && hostView.assetRoot === input.authority.mainView.assetRoot
            && hostView.title === input.authority.mainView.title
          : input.authority.taskView !== undefined
          ? extension?.taskView?.html === input.authority.taskView.html && extension.taskView.assetRoot === input.authority.taskView.assetRoot && extension.taskView.title === input.authority.taskView.title
          : runtime !== undefined ? extension?.runtime?.html === input.authority.mainView.html && JSON.stringify(extension.runtime) === JSON.stringify(runtime) : publisher === undefined
          ? sameMainView(extension?.mainView, input.authority.mainView) && sameLibrary(extension?.library, input.authority.library)
          : extension?.routineEvents?.html === input.authority.mainView.html && JSON.stringify(extension.routineEvents) === JSON.stringify(publisher);
        if (extension === undefined || !declarationMatches
          || catalog.name !== input.authority.packageName
          || catalog.version !== input.authority.packageVersion) {
          throw new Error("Extension main-view declaration changed while its surface was opening.");
        }
        await lease.assertCurrent();
        await input.assertAuthorityCurrent();
        const declaredAssetRoot = input.authority.settings !== undefined
          ? input.authority.settings.assetRoot
          : input.authority.taskView !== undefined
            ? input.authority.taskView.assetRoot
            : input.authority.mainView.assetRoot;
        const rootRelative = declaredAssetRoot ?? dirname(input.authority.mainView.html);
        const entryRelativePath = posix.relative(rootRelative, input.authority.mainView.html);
        if (entryRelativePath === "" || entryRelativePath === ".." || entryRelativePath.startsWith("../") || posix.isAbsolute(entryRelativePath)) {
          throw new Error("Extension main-view entry escapes its declared asset root.");
        }
        const viewRoot = resolve(packageRoot, ...rootRelative.split("/"));
        await assertContainedCanonicalDirectory(packageRoot, viewRoot, "Extension main-view directory");
        const expiresAt = this.#now() + this.#ttlMs;
        const endpoint = `/v1/extensions/main-views/${id}/${token}/${entryRelativePath.split("/").map(encodeURIComponent).join("/")}`;
        const settingsBridgeScript = input.authority.settings === undefined ? undefined : Buffer.from(extensionSettingsSdkSource(
          (extension.runtime?.network?.secrets ?? []).filter(secret => secret.source !== "oauth" && secret.check !== undefined).map(secret => secret.key)
        ), "utf8");
        const authority = copyAuthority(input.authority);
        const draft = hostUi?.draftEnabled ? extensionDraftSdk(id) : "";
        const installedAuthority = extension.form ? { ...authority, form: true as const } : authority;
        for (const previous of previousViews) await this.#destroy(previous);
        this.#surfaces.set(id, {
          id,
          tokenDigest: tokenDigest(token),
          endpoint,
          authority: installedAuthority,
          connectionId: input.connectionId,
          ...(settingsBridgeScript === undefined ? {} : { settingsBridgeScript }),
          ...(selectedText !== undefined ? { taskContextScript: selectionScript(selectedText, contribution?.arguments,
            hostUi?.scope === "task" ? input.authority.taskView?.sessionId : undefined, draft) }
          : hostUi?.placement.kind === "composerPet" ? { taskContextScript: Buffer.from(`(() => {
            addEventListener("load", () => parent.postMessage({ type: "joko:composer-pet-ready", surfaceId: ${JSON.stringify(id)} }, "*"), { once: true });
          })();`, "utf8") }
          : hostUi?.placement.kind === "page" ? { taskContextScript: Buffer.from(`(() => {
            const taskContext = Object.freeze({ sessionId: ${JSON.stringify(hostUi.placement.id)} });
            Object.defineProperty(window, "joko", { value: Object.freeze({ taskContext }), writable: false, configurable: false });
          })();`, "utf8") }
          : remoteStatus ? { taskContextScript: Buffer.from(`(() => {
            const taskContext = Object.freeze(${JSON.stringify({ sessionId: input.authority.taskView!.sessionId, deviceId: remoteStatus.targetDeviceId })});
            Object.defineProperty(window, "joko", { value: Object.freeze({ taskContext }), writable: false, configurable: false });
          })();`, "utf8") }
          : input.authority.taskView === undefined || hostUi?.scope === "global" ? {}
          : hostUi?.contextEnabled ? { taskContextScript: Buffer.from(`(() => {
            const channel = new MessageChannel();
            const presentation = new Promise(resolve => {
              channel.port1.onmessage = event => { channel.port1.close(); resolve(event.data); };
            });
            const taskContext = Object.freeze({ ${draft} sessionId: ${JSON.stringify(input.authority.taskView.sessionId)}, presentation });
            Object.defineProperty(window, "joko", { value: Object.freeze({ taskContext }), writable: false, configurable: false });
            addEventListener("load", () => parent.postMessage({ type: "joko:host-presentation-ready", surfaceId: ${JSON.stringify(id)} },
              "*", [channel.port2]), { once: true });
          })();`, "utf8") } : { taskContextScript: Buffer.from(`(() => {
            const taskContext = Object.freeze({ ${draft} sessionId: ${JSON.stringify(input.authority.taskView.sessionId)} });
            Object.defineProperty(window, "joko", { value: Object.freeze({ taskContext }), writable: false, configurable: false });
          })();`, "utf8") }),
          root,
          viewRoot,
          ...(hostUi?.appearanceFields?.length && extension.hostUi?.appearance?.resources
            && { appearanceAssets: extension.hostUi.appearance.resources }),
          entryRelativePath,
          lease,
          assertAuthorityCurrent: input.assertAuthorityCurrent,
          expiresAt,
          lifetime: new AbortController()
        });
        return {
          id,
          extensionId: input.authority.extensionId,
          authority: copyAuthority(installedAuthority),
          endpoint,
          ...(input.authority.mainView.title === undefined ? {} : { title: input.authority.mainView.title }),
          ...(input.authority.mainView.icon === undefined ? {} : { icon: input.authority.mainView.icon }),
          expiresAt
        };
      } catch (error) {
        await lease.release().catch(() => undefined);
        await removeOwnedSurfacePath(this.#rootDirectory, root).catch(() => undefined);
        throw error;
      }
    });
  }

  /** Resolve the exact declared UI in the runtime's existing inspected package
   * snapshot. The App never learns its runtime endpoint or package directory. */
  #appPage(surfaceId: string, connectionId: string, uri: string, signal: AbortSignal, assertSession: () => void) {
    const surface = this.#surfaces.get(surfaceId);
    const page = surface?.authority.runtime?.mcpApps?.ui.resources.find(resource => resource.uri === uri);
    if (!surface || !page || surface.connectionId !== connectionId) throw new Error("MCP_APP_RESOURCE_UNAVAILABLE");
    const lifetime = AbortSignal.any([signal, surface.lifetime.signal]);
    const assertCurrent = async () => {
      lifetime.throwIfAborted(); assertSession();
      await surface.lease.assertCurrent();
      await surface.assertAuthorityCurrent();
      lifetime.throwIfAborted(); assertSession();
      if (this.#closed || this.#surfaces.get(surfaceId) !== surface || surface.expiresAt <= this.#now()) throw new Error("MCP_APP_VIEW_UNAVAILABLE");
    };
    const root = join(surface.root, "package");
    const limit = Math.min(this.#maximumAssetBytes, MCP_APPS_MAX_BYTES);
    const readAsset = async (path: string) => {
      if (!page.assetRoot || !isPluginAssetPath(path)) throw new Error("MCP_APP_RESOURCE_UNAVAILABLE");
      const directory = safeAssetPath(root, page.assetRoot);
      const mimeType = MIME_TYPES[posix.extname(path).toLowerCase()];
      if (!mimeType) throw new Error("MCP_APP_RESOURCE_UNAVAILABLE");
      await assertCurrent();
      await assertContainedCanonicalDirectory(root, directory, "Extension App asset root");
      const asset = await readStableAsset(directory, safeAssetPath(directory, path), limit, false, true);
      await assertCurrent();
      return { body: asset.body!, mimeType };
    };
    return { root, limit, page, lifetime, assertCurrent, readAsset };
  }

  async readAppAsset(surfaceId: string, connectionId: string, uri: string, path: string, signal: AbortSignal, assertSession: () => void) {
    return this.#appPage(surfaceId, connectionId, uri, signal, assertSession).readAsset(path);
  }

  async readAppResource(surfaceId: string, connectionId: string, uri: string, signal: AbortSignal, assertSession: () => void,
    nativeAssets = false): Promise<string> {
    const { root, limit, page, lifetime, assertCurrent, readAsset } = this.#appPage(surfaceId, connectionId, uri, signal, assertSession);
    await assertCurrent();
    const entry = await readStableAsset(root, safeAssetPath(root, page.file), limit, false, true);
    await assertCurrent();
    let html = entry.body!;
    if (page.assetRoot !== undefined && !nativeAssets) {
      const assets = new Map<string, Promise<{ body: Buffer; mimeType: string }>>();
      let total = entry.size;
      html = await isolatedExtensionDocument({ html, mcpApp: true, signal: lifetime, assertCurrent,
        entry: posix.relative(page.assetRoot, page.file), read: async path => {
          let pending = assets.get(path);
          if (!pending) {
            if (assets.size >= 1024) throw new Error("MCP_APP_RESOURCE_TOO_LARGE");
            pending = (async () => {
              const asset = await readAsset(path);
              total += asset.body.length;
              if (total > 32 * 1024 * 1024) throw new Error("MCP_APP_RESOURCE_TOO_LARGE");
              return asset;
            })();
            assets.set(path, pending);
          }
          return pending;
        } });
    }
    await assertCurrent();
    if (html.length > limit) throw new Error("MCP_APP_RESOURCE_TOO_LARGE");
    return new TextDecoder("utf-8", { fatal: true }).decode(html);
  }

  async getSurface(surfaceId: string, connectionId: string, renew?: "publisher" | "visible" | "hidden" | "resume", signal?: AbortSignal, interactionAgeMs?: number): Promise<ExtensionMainViewSurface> {
    this.#assertReady();
    if (!SURFACE_ID.test(surfaceId) || !SAFE_CONNECTION_ID.test(connectionId)) {
      throw new ExtensionMainViewError(404, "Extension main view not found.");
    }
    return this.#mutate(async () => {
      signal?.throwIfAborted();
      await this.#destroyExpired(this.#now());
      const surface = this.#surfaces.get(surfaceId);
      if (surface === undefined || surface.connectionId !== connectionId) {
        throw new ExtensionMainViewError(404, "Extension main view not found.");
      }
      try {
        await surface.lease.assertCurrent();
        await surface.assertAuthorityCurrent();
      } catch {
        await this.#destroy(surface);
        throw new ExtensionMainViewError(410, "Extension main view was revoked.");
      }
      signal?.throwIfAborted();
      const publisher = surface.authority.routineEvents !== undefined || surface.authority.runtime !== undefined;
      const now = this.#now();
      if (this.#closed || surface.expiresAt <= now || (surface.background && surface.background.expiresAt <= now)) {
        await this.#destroy(surface);
        throw new ExtensionMainViewError(410, "Extension main view was revoked.");
      }
      if (publisher && (renew === "hidden" || renew === "resume")) {
        throw new ExtensionMainViewError(404, "Extension main view not found.");
      }
      if (renew === "hidden") {
        if (!surface.background) {
          // A repeated transition or a late foreground probe cannot extend the deadline.
          const expiresAt = Math.min(now + 60_000, surface.expiresAt);
          const timer = setTimeout(() => { void this.#expire(); }, expiresAt - now);
          timer.unref();
          const entry = {
            since: now, lastInteraction: interactionAgeMs === undefined ? 0 : now - interactionAgeMs,
            close: () => {
              // Expiration runs after the current surface mutation releases its turn.
              if (surface.background) surface.background.expiresAt = 0;
              void this.#expire();
            }
          };
          surface.background = { expiresAt, release: () => { clearTimeout(timer); this.#retention.release(entry); } };
          const oldest = this.#retention.retain(entry);
          if (oldest === entry) {
            await this.#destroy(surface);
            throw new ExtensionMainViewError(410, "Extension main view was released.");
          }
          if (oldest) await oldest.close();
        }
      } else if (surface.background) {
        if (renew !== "resume") throw new ExtensionMainViewError(404, "Extension main view not found.");
        surface.background.release();
        delete surface.background;
      }
      if ((renew === "visible" || renew === "resume") && !publisher && surface.authority.settings === undefined) {
        surface.expiresAt = Math.max(surface.expiresAt, now + this.#ttlMs);
      } else if (renew === "publisher" && publisher) {
        surface.expiresAt = this.#now() + this.#ttlMs;
      }
      return {
        id: surface.id,
        extensionId: surface.authority.extensionId,
        authority: copyAuthority(surface.authority),
        endpoint: surface.endpoint,
        ...(surface.authority.mainView.title === undefined ? {} : { title: surface.authority.mainView.title }),
        ...(surface.authority.mainView.icon === undefined ? {} : { icon: surface.authority.mainView.icon }),
        expiresAt: surface.expiresAt
      };
    });
  }

  async readAppearanceResource(surfaceId: string, connectionId: string, field: string, reference: string, signal: AbortSignal,
    readOwnedFile: (view: ExtensionMainViewSurface, file: Exclude<ExtensionAppearanceReference, { kind: "asset" }>) => Promise<Buffer>) {
    const view = await this.getSurface(surfaceId, connectionId, undefined, signal);
    const surface = this.#surfaces.get(surfaceId);
    const denied = new ExtensionMainViewError(404, "Extension appearance resource unavailable.");
    const file = parseExtensionAppearanceReference(reference);
    if (!surface || surface.connectionId !== connectionId || surface.background || !file
      || !surface.authority.hostUi?.appearanceFields?.includes(field) || field === "reading") throw denied;
    let body: Buffer | undefined;
    let declared: ExtensionAppearanceResourceKind | undefined;
    if (file.kind === "asset") {
      const resource = surface.appearanceAssets?.find(item => file.id === item.id);
      if (!resource || !extensionAppearanceAccepts(field, resource.kind)) throw denied;
      declared = resource.kind;
      const root = join(surface.root, "package");
      const path = resolve(root, ...resource.path.split("/"));
      ({ body } = await readStableAsset(root, path, EXTENSION_APPEARANCE_MAX_BYTES[resource.kind], false, true));
    } else {
      if (file.kind === "media" && (!surface.authority.taskView || surface.authority.hostUi.scope !== "task")) throw denied;
      try { body = await readOwnedFile(view, file); }
      catch { signal.throwIfAborted(); throw denied; }
    }
    const mediaType = body && appearanceResourceMediaType(body, declared ?? (field === "wallpaper" ? "wallpaper" : "font"));
    if (!body || !mediaType) throw denied;
    await this.getSurface(surfaceId, connectionId, undefined, signal);
    if (surface.background || surface.lifetime.signal.aborted) throw denied;
    return { body, mediaType, sha256: createHash("sha256").update(body).digest("hex") };
  }

  surfaceLifetime(surfaceId: string, connectionId: string): AbortSignal | undefined {
    const surface = this.#surfaces.get(surfaceId);
    return surface?.connectionId === connectionId ? surface.lifetime.signal : undefined;
  }

  isSurfaceCurrent(surfaceId: string, connectionId: string): boolean {
    const surface = this.#surfaces.get(surfaceId);
    return !this.#closed && surface !== undefined && surface.connectionId === connectionId
      && !surface.background && !surface.lifetime.signal.aborted && surface.expiresAt > this.#now();
  }

  async serve(input: {
    readonly surfaceId: string;
    readonly token: string;
    readonly assetPath: string;
    readonly method: string;
    readonly rangeRequested?: boolean;
    readonly isolatedDocument?: boolean;
    readonly materializeAsset?: "script" | "module" | "style";
    readonly inlineStyle?: string;
    readonly signal?: AbortSignal;
  }): Promise<ExtensionMainViewAsset> {
    this.#assertReady();
    return this.#mutate(async () => {
      const now = this.#now();
      await this.#destroyExpired(now);
      if (!SURFACE_ID.test(input.surfaceId) || !TOKEN.test(input.token)) throw new ExtensionMainViewError(404, "Extension main view not found.");
      const surface = this.#surfaces.get(input.surfaceId);
      if (surface === undefined || surface.background || !timingSafeEqual(surface.tokenDigest, tokenDigest(input.token))) {
        throw new ExtensionMainViewError(404, "Extension main view not found.");
      }
      if (surface.lifetime.signal.aborted) throw new ExtensionMainViewError(410, "Extension main view was revoked.");
      const lifecycleScript = surface.authority.mobileSettings ? MOBILE_SETTINGS_LIFECYCLE_SCRIPT
        : surface.authority.hostUi?.visibilityEnabled || surface.authority.hostUi?.appearanceFields?.length
          ? hostViewLifecycleScript(surface.id, surface.authority.hostUi.hasSettings === true,
            !!surface.authority.hostUi.visibilityEnabled, !!surface.authority.hostUi.appearanceFields?.length)
        : surface.authority.hostUi?.hasSettings ? HOST_SETTINGS_LIFECYCLE_SCRIPT : EXTENSION_VIEW_LIFECYCLE_SCRIPT;
      const inlineStyle = input.method === "POST" && input.materializeAsset === "style" && input.inlineStyle !== undefined;
      if (input.method !== "GET" && input.method !== "HEAD" && !inlineStyle) throw new ExtensionMainViewError(405, "Extension main views allow only read requests.");
      if (input.inlineStyle !== undefined && !inlineStyle) throw new ExtensionMainViewError(405, "Inline stylesheet transforms require POST.");
      if (input.inlineStyle !== undefined && Buffer.byteLength(input.inlineStyle) > Math.min(this.#maximumAssetBytes, 16 * 1024 * 1024)) throw new ExtensionMainViewError(413, "Inline stylesheet is too large.");
      if (input.rangeRequested === true) throw new ExtensionMainViewError(416, "Extension main views do not support byte ranges.");
      try {
        await surface.lease.assertCurrent();
        await surface.assertAuthorityCurrent();
      } catch {
        await this.#destroy(surface);
        throw new ExtensionMainViewError(410, "Extension main view was revoked.");
      }
      if (surface.lifetime.signal.aborted) throw new ExtensionMainViewError(410, "Extension main view was revoked.");
      if (input.assetPath === EXTENSION_VIEW_LIFECYCLE_ASSET && surface.authority.runtime === undefined && surface.authority.routineEvents === undefined) {
        if (input.isolatedDocument === true || input.materializeAsset === "style" || input.inlineStyle !== undefined) throw new ExtensionMainViewError(404, "Extension transform type does not match its asset.");
        return { status: 200, mimeType: MIME_TYPES[".js"]!, contentLength: lifecycleScript.byteLength,
          ...(input.method === "HEAD" ? {} : { body: Buffer.from(lifecycleScript) }), headers: surfaceHeaders(), lifetime: surface.lifetime.signal };
      }
      if (input.assetPath === LIBRARY_BRIDGE_ASSET && surface.authority.library !== undefined) {
        if (input.isolatedDocument === true || input.materializeAsset === "style" || input.inlineStyle !== undefined) throw new ExtensionMainViewError(404, "Extension transform type does not match its asset.");
        return {
          status: 200,
          mimeType: MIME_TYPES[".js"]!,
          contentLength: LIBRARY_BRIDGE_SCRIPT.byteLength,
          ...(input.method === "HEAD" ? {} : { body: Buffer.from(LIBRARY_BRIDGE_SCRIPT) }),
          headers: surfaceHeaders(),
          lifetime: surface.lifetime.signal
        };
      }
      if (input.assetPath === TASK_CONTEXT_ASSET && surface.taskContextScript !== undefined) {
        if (input.isolatedDocument === true || input.materializeAsset === "style" || input.inlineStyle !== undefined) throw new ExtensionMainViewError(404, "Extension transform type does not match its asset.");
        return { status: 200, mimeType: MIME_TYPES[".js"]!, contentLength: surface.taskContextScript.byteLength,
          ...(input.method === "HEAD" ? {} : { body: surface.taskContextScript }), headers: surfaceHeaders(), lifetime: surface.lifetime.signal };
      }
      if (input.assetPath === SETTINGS_BRIDGE_ASSET && surface.settingsBridgeScript !== undefined) {
        if (input.method !== "GET" && input.method !== "HEAD" || input.isolatedDocument === true || input.materializeAsset === "style") throw new ExtensionMainViewError(404, "Settings asset transform is invalid.");
        return { status: 200, mimeType: MIME_TYPES[".js"]!, contentLength: surface.settingsBridgeScript.byteLength,
          ...(input.method === "HEAD" ? {} : { body: Buffer.from(surface.settingsBridgeScript) }), headers: surfaceHeaders(), lifetime: surface.lifetime.signal };
      }
      const candidate = safeAssetPath(surface.viewRoot, input.assetPath);
      const mimeType = MIME_TYPES[extname(candidate).toLowerCase()];
      if (mimeType === undefined) throw new ExtensionMainViewError(404, "Extension main-view asset type is not allowed.");
      if (input.materializeAsset === "style" && !inlineStyle && !mimeType.startsWith("text/css")
        || input.materializeAsset !== undefined && input.materializeAsset !== "style" && !mimeType.startsWith("text/javascript") && !(input.materializeAsset === "module" && mimeType.startsWith("application/json"))
        || inlineStyle && !mimeType.startsWith("text/html") && !mimeType.startsWith("text/css")) throw new ExtensionMainViewError(404, "Extension transform type does not match its asset.");
      const entrypoint = resolve(surface.viewRoot, ...surface.entryRelativePath.split("/"));
      const candidateRelative = relative(surface.viewRoot, candidate).split(sep).join("/");
      const injectLibrary = samePath(candidate, entrypoint) && mimeType.startsWith("text/html")
        && surface.authority.library !== undefined;
      const injectSettings = mimeType.startsWith("text/html") && surface.authority.settings !== undefined;
      const injectTaskContext = samePath(candidate, entrypoint) && mimeType.startsWith("text/html") && surface.taskContextScript !== undefined;
      const injectLifecycle = samePath(candidate, entrypoint) && mimeType.startsWith("text/html")
        && surface.authority.runtime === undefined && surface.authority.routineEvents === undefined;
      const materialize = input.isolatedDocument === true || input.materializeAsset !== undefined;
      const file = await readStableAsset(surface.viewRoot, candidate, this.#maximumAssetBytes, inlineStyle || input.method === "HEAD" && !injectLibrary && !injectSettings && !injectTaskContext && !injectLifecycle && !materialize);
      input.signal?.throwIfAborted();
      try {
        await surface.lease.assertCurrent(); await surface.assertAuthorityCurrent();
        if (this.#closed || surface.lifetime.signal.aborted || surface.expiresAt <= this.#now()) throw new Error("Extension main view expired.");
      } catch {
        await this.#destroy(surface);
        throw new ExtensionMainViewError(410, "Extension main view was revoked while reading its asset.");
      }
      input.signal?.throwIfAborted();
      let transformed = inlineStyle ? Buffer.from(input.inlineStyle!) : injectLibrary && file.body !== undefined ? injectLibraryBridge(file.body, LIBRARY_BRIDGE_ASSET, candidateRelative) : file.body;
      if (injectSettings && transformed !== undefined && !inlineStyle) transformed = injectLibraryBridge(transformed, SETTINGS_BRIDGE_ASSET, candidateRelative);
      if (injectLifecycle && transformed !== undefined && !inlineStyle) transformed = injectLibraryBridge(transformed, EXTENSION_VIEW_LIFECYCLE_ASSET, candidateRelative);
      if (injectTaskContext && transformed !== undefined && !inlineStyle) transformed = injectLibraryBridge(transformed, TASK_CONTEXT_ASSET, candidateRelative);
      if (materialize) {
        if (input.isolatedDocument === true && !mimeType.startsWith("text/html") || transformed === undefined) {
          throw new ExtensionMainViewError(404, "Only an allowed HTML asset can be materialized.");
        }
        const read = new Map<string, Promise<{ body: Buffer; mimeType: string }>>();
        let total = transformed.byteLength;
        const assertCurrent = async () => {
          input.signal?.throwIfAborted();
          if (this.#closed || surface.lifetime.signal.aborted || this.#surfaces.get(surface.id) !== surface || surface.expiresAt <= this.#now()) throw new ExtensionMainViewError(410, "Extension main view was revoked.");
          await surface.lease.assertCurrent(); await surface.assertAuthorityCurrent();
          input.signal?.throwIfAborted();
        };
        transformed = await isolatedExtensionDocument({ html: transformed, entry: candidateRelative,
          resourceRoot: `/v1/extensions/main-views/${surface.id}/${input.token}/`,
          ...(input.materializeAsset === undefined ? {} : { output: input.materializeAsset }),
          assertCurrent, ...(input.signal === undefined ? {} : { signal: input.signal }), read: async path => {
            if (path === LIBRARY_BRIDGE_ASSET && surface.authority.library !== undefined) return { body: LIBRARY_BRIDGE_SCRIPT, mimeType: MIME_TYPES[".js"]! };
            if (path === SETTINGS_BRIDGE_ASSET && surface.settingsBridgeScript !== undefined) return { body: surface.settingsBridgeScript, mimeType: MIME_TYPES[".js"]! };
            if (path === TASK_CONTEXT_ASSET && surface.taskContextScript !== undefined) return { body: surface.taskContextScript, mimeType: MIME_TYPES[".js"]! };
            if (path === EXTENSION_VIEW_LIFECYCLE_ASSET && injectLifecycle) return { body: lifecycleScript, mimeType: MIME_TYPES[".js"]! };
            let pending = read.get(path);
            if (pending === undefined) {
              if (read.size >= 1024) throw new ExtensionMainViewError(413, "Extension asset graph is too large.");
              pending = (async () => {
                const assetPath = safeAssetPath(surface.viewRoot, path), assetMime = MIME_TYPES[extname(assetPath).toLowerCase()];
                if (assetMime === undefined) throw new ExtensionMainViewError(404, "Extension asset type is not allowed.");
                const bytes = await readStableAsset(surface.viewRoot, assetPath, this.#maximumAssetBytes, false);
                total += bytes.body!.byteLength;
                if (total > this.#maximumAssetBytes) throw new ExtensionMainViewError(413, "Extension asset graph is too large.");
                return { body: bytes.body!, mimeType: assetMime };
              })(); read.set(path, pending);
            }
            return pending;
          } });
        await assertCurrent();
        if (transformed.byteLength > this.#maximumAssetBytes) throw new ExtensionMainViewError(413, "Materialized Extension document is too large.");
      }
      return {
        status: 200,
        mimeType: input.materializeAsset === "style" ? MIME_TYPES[".css"]! : input.materializeAsset !== undefined ? MIME_TYPES[".js"]! : mimeType,
        contentLength: transformed?.byteLength ?? file.size,
        ...(input.method === "HEAD" || transformed === undefined ? {} : { body: transformed }),
        headers: surfaceHeaders(), lifetime: surface.lifetime.signal
      };
    });
  }

  async closeSurface(surfaceId: string, connectionId: string): Promise<boolean> {
    this.#assertReady();
    if (!SURFACE_ID.test(surfaceId) || !SAFE_CONNECTION_ID.test(connectionId)) return false;
    const current = this.#surfaces.get(surfaceId);
    if (current?.connectionId === connectionId) current.lifetime.abort();
    return this.#mutate(async () => {
      const surface = this.#surfaces.get(surfaceId);
      if (surface === undefined || surface.connectionId !== connectionId) return false;
      await this.#destroy(surface);
      return true;
    });
  }

  async closeConnection(connectionId: string): Promise<void> {
    if (!this.#initialized || this.#closed || !SAFE_CONNECTION_ID.test(connectionId)) return;
    for (const surface of this.#surfaces.values()) if (surface.connectionId === connectionId) surface.lifetime.abort();
    await this.#mutate(async () => {
      for (const surface of [...this.#surfaces.values()]) {
        if (surface.connectionId === connectionId) await this.#destroy(surface);
      }
    });
  }

  async close(): Promise<void> {
    if (!this.#initialized || this.#closed) return;
    this.#closed = true;
    for (const surface of this.#surfaces.values()) surface.lifetime.abort();
    if (this.#expirationTimer !== undefined) clearInterval(this.#expirationTimer);
    await this.#mutate(async () => {
      for (const surface of [...this.#surfaces.values()]) await this.#destroy(surface);
    });
  }

  async #expire(): Promise<void> {
    if (!this.#initialized || this.#closed) return;
    await this.#mutate(async () => this.#destroyExpired(this.#now()));
  }

  async #destroyExpired(now: number): Promise<void> {
    for (const surface of [...this.#surfaces.values()]) {
      if (surface.expiresAt <= now || (surface.background && surface.background.expiresAt <= now)) await this.#destroy(surface);
    }
  }

  async #destroy(surface: ActiveSurface): Promise<void> {
    surface.background?.release();
    surface.lifetime.abort();
    if (this.#surfaces.get(surface.id) === surface) {
      this.#surfaces.delete(surface.id);
      this.#onSurfaceRevoked?.(surface.id, surface.connectionId);
    }
    await surface.lease.release().catch(() => undefined);
    await removeOwnedSurfacePath(this.#rootDirectory, surface.root).catch(() => undefined);
  }

  async #mutate<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  #assertReady(): void {
    if (!this.#initialized || this.#closed) throw new Error("Extension main-view manager is unavailable.");
  }
}

export function surfaceHeaders(): Readonly<Record<string, string>> {
  return {
    "access-control-allow-origin": "null",
    "accept-ranges": "none",
    "cache-control": "no-store",
    "content-disposition": "inline",
    "content-security-policy": EXTENSION_MAIN_VIEW_CONTENT_SECURITY_POLICY,
    "cross-origin-resource-policy": "cross-origin",
    "permissions-policy": "accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff"
  };
}

function validateAuthority(authority: ExtensionMainViewAuthority): void {
  if (!EXTENSION_ID.test(authority.extensionId) || authority.resourceId.trim() === "" || authority.backendId.trim() === ""
    || authority.backendRevision < 1n || !Number.isSafeInteger(authority.backendGeneration) || authority.backendGeneration < 0
    || authority.resourceRevision < 1n || !/^sha256:[a-f0-9]{64}$/u.test(authority.discoveredRevision)
    || authority.packageName.trim() === "" || authority.extensionEntry.trim() === "") {
    throw new Error("Extension main-view authority is invalid.");
  }
  if (authority.library !== undefined && authority.library.schemaVersion !== 1) {
    throw new Error("Extension main-view Library authority is invalid.");
  }
  if (authority.taskView !== undefined && (authority.library !== undefined || authority.settings !== undefined || authority.runtime !== undefined || authority.routineEvents !== undefined
    || authority.mainView.html !== authority.taskView.html || authority.mainView.title !== authority.taskView.title
    || !/^[A-Za-z0-9._:-]{1,512}$/u.test(authority.taskView.sessionId) || !/^[A-Za-z0-9._:-]{1,512}$/u.test(authority.taskView.targetId)
    || !Number.isSafeInteger(authority.taskView.sessionCreatedAt) || authority.taskView.sessionCreatedAt < 0)) throw new Error("Extension task-view authority is invalid.");
  if (authority.settings !== undefined && (authority.library !== undefined || authority.runtime !== undefined || authority.routineEvents !== undefined
    || authority.mainView.html !== (authority.mobileSettings ? authority.settings.mobileHtml ?? authority.settings.html : authority.settings.html)
    || authority.mainView.title !== authority.settings.title)
    || authority.mobileSettings !== undefined && authority.settings === undefined) throw new Error("Extension settings authority is invalid.");
  if (authority.hostUi && (authority.settings || authority.runtime || authority.routineEvents || authority.library || authority.form
    || authority.hostUi.draftEnabled && (!authority.taskView || authority.hostUi.scope !== "task"
      || !["contribution", "command"].includes(authority.hostUi.placement.kind))
    || authority.hostUi.acceptsSelection && (!authority.taskView || authority.hostUi.placement.kind !== "contribution" || authority.hostUi.contextEnabled)
    || (authority.hostUi.placement.kind === "page"
      ? !isExtensionTaskPageId(authority.hostUi.placement.id) || authority.hostUi.scope !== "task"
        || authority.taskView !== undefined || authority.hostUi.contextEnabled
      : authority.hostUi.scope === "task" && !authority.taskView)
    || (authority.hostUi.taskGeneration === undefined) !== (authority.taskView === undefined)
    || authority.hostUi.taskGeneration !== undefined && (!Number.isSafeInteger(authority.hostUi.taskGeneration) || authority.hostUi.taskGeneration < 0))) {
    throw new Error("Extension host view authority is invalid.");
  }
}

/** Only this isolated surface receives the click input. Never put selected
 * text in the surface descriptor, asset URL, task context or package. */
function selectionScript(selection: string, args: Readonly<Record<string, unknown>> | undefined, sessionId: string | undefined, draft: string) {
  const input = JSON.stringify({ ...args, selection }).replaceAll("<", "\\u003c");
  return Buffer.from(`(() => {
    const input = Object.freeze(JSON.parse(${JSON.stringify(input)}));
    const api = { input };
    ${sessionId === undefined ? "" : `api.taskContext = Object.freeze({ ${draft} sessionId: ${JSON.stringify(sessionId)} });`}
    Object.defineProperty(window, "joko", { value: Object.freeze(api), writable: false, configurable: false });
  })();`, "utf8");
}

function copyAuthority(authority: ExtensionMainViewAuthority): ExtensionMainViewAuthority {
  return { ...authority, mainView: { ...authority.mainView }, ...(authority.library === undefined ? {} : { library: { ...authority.library } }),
    ...(authority.taskView === undefined ? {} : { taskView: { ...authority.taskView } }),
    ...(authority.hostUi === undefined ? {} : { hostUi: structuredClone(authority.hostUi) }),
    ...(authority.settings === undefined ? {} : { settings: { ...authority.settings } }),
    ...(authority.routineEvents === undefined ? {} : { routineEvents: structuredClone(authority.routineEvents) }),
    ...(authority.runtime === undefined ? {} : { runtime: structuredClone(authority.runtime) }) };
}

function sameMainView(left: ExtensionMainViewDescriptor | undefined, right: ExtensionMainViewDescriptor): boolean {
  return left?.html === right.html && left.assetRoot === right.assetRoot && left.title === right.title && left.icon === right.icon
    && left.open === right.open && left.side === right.side && left.multiple === right.multiple;
}

function sameSettings(left: ExtensionSettingsDescriptor | undefined, right: ExtensionSettingsDescriptor): boolean {
  return left !== undefined && left.html === right.html && left.mobileHtml === right.mobileHtml && left.assetRoot === right.assetRoot && left.title === right.title && left.height === right.height;
}

function sameLibrary(left: ExtensionLibraryDescriptor | undefined, right: ExtensionLibraryDescriptor | undefined): boolean {
  return left?.schemaVersion === right?.schemaVersion && (left === undefined) === (right === undefined);
}

function injectLibraryBridge(html: Buffer, asset = LIBRARY_BRIDGE_ASSET, entryRelativePath = "index.html"): Buffer {
  const source = html.toString("utf8");
  if (!Buffer.from(source, "utf8").equals(html)) {
    throw new ExtensionMainViewError(410, "Extension main-view entry HTML is not valid UTF-8.");
  }
  const entryDir = posix.dirname(entryRelativePath);
  const prefix = entryDir === "." ? "." : posix.relative(entryDir, ".");
  const tag = `<script src="${prefix}/${asset}"></script>`;
  const head = /<head(?:\s[^>]*)?>/iu.exec(source);
  if (head !== null && head.index !== undefined) {
    const offset = head.index + head[0].length;
    return Buffer.from(`${source.slice(0, offset)}${tag}${source.slice(offset)}`, "utf8");
  }
  const htmlTag = /<html(?:\s[^>]*)?>/iu.exec(source);
  if (htmlTag !== null && htmlTag.index !== undefined) {
    const offset = htmlTag.index + htmlTag[0].length;
    return Buffer.from(`${source.slice(0, offset)}<head>${tag}</head>${source.slice(offset)}`, "utf8");
  }
  return Buffer.from(`${tag}${source}`, "utf8");
}

function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function safeAssetPath(root: string, value: string): string {
  const stripped = value.replace(/[?#][\s\S]*$/u, "");
  if (stripped.length === 0 || stripped.length > 2_048 || stripped.includes("\\") || stripped.includes("\0") || stripped.startsWith("/")) {
    throw new ExtensionMainViewError(404, "Extension main-view asset not found.");
  }
  let segments: string[];
  try {
    segments = stripped.split("/").map((segment) => decodeURIComponent(segment));
  } catch {
    throw new ExtensionMainViewError(404, "Extension main-view asset not found.");
  }
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\") || /[\u0000-\u001f\u007f]/u.test(segment))) {
    throw new ExtensionMainViewError(404, "Extension main-view asset not found.");
  }
  const candidate = resolve(root, ...segments);
  if (!within(root, candidate)) throw new ExtensionMainViewError(404, "Extension main-view asset not found.");
  return candidate;
}

function isPluginAssetPath(path: string): boolean {
  if (path.length > 256 || !/\.(?:m?js|css|json|wasm|woff2?|ttf|otf|png|jpe?g|webp|svg|gif|avif|ico)$/iu.test(path)) return false;
  return path.split("/").every(segment => segment.length <= 64 && /^[\p{L}\p{Nd}_][\p{L}\p{M}\p{Nd} ._-]*$/u.test(segment)
    && !/[. ]$|\p{Default_Ignorable_Code_Point}/u.test(segment)
    && !/^(?:MAIN\.JS|PACKAGE\.JSON|GHOST\.JSON)$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) *(?:\.|$)/u.test(segment.normalize("NFKC").toUpperCase()));
}

async function readStableAsset(root: string, path: string, maximumBytes: number, head: boolean, singleLink = false): Promise<{ readonly size: number; readonly body?: Buffer }> {
  let before;
  try {
    before = await lstat(path);
  } catch {
    throw new ExtensionMainViewError(404, "Extension main-view asset not found.");
  }
  if (!before.isFile() || before.isSymbolicLink() || singleLink && before.nlink !== 1) throw new ExtensionMainViewError(404, "Extension main-view asset not found.");
  if (before.size > maximumBytes) throw new ExtensionMainViewError(413, "Extension main-view asset is too large.");
  const canonical = await realpath(path);
  if (!within(root, canonical) || !samePath(path, canonical)) throw new ExtensionMainViewError(404, "Extension main-view asset not found.");
  const handle = await open(canonical, constants.O_RDONLY);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || singleLink && opened.nlink !== 1 || opened.size !== before.size || opened.mtimeMs !== before.mtimeMs || !sameIdentity(before, opened)) {
      throw new ExtensionMainViewError(410, "Extension main-view asset changed.");
    }
    const body = head ? undefined : await handle.readFile();
    const after = await handle.stat();
    if (singleLink && after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || !sameIdentity(opened, after)
      || body !== undefined && body.length !== opened.size) throw new ExtensionMainViewError(410, "Extension main-view asset changed.");
    return { size: opened.size, ...(body === undefined ? {} : { body }) };
  } finally {
    await handle.close();
  }
}

async function assertCanonicalDirectory(path: string, label: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(path, await realpath(path))) throw new Error(`${label} is unsafe.`);
}

async function assertContainedCanonicalDirectory(root: string, path: string, label: string): Promise<void> {
  if (!within(root, path)) throw new Error(`${label} escapes its package boundary.`);
  await assertCanonicalDirectory(path, label);
}

async function removeOwnedSurfacePath(root: string, path: string): Promise<void> {
  if (!within(root, path) || samePath(root, path)) throw new Error("Extension main-view cleanup escaped its owner.");
  await rm(path, { recursive: true, force: true, maxRetries: 3 });
}

function within(root: string, candidate: string): boolean {
  const suffix = relative(resolve(root), resolve(candidate));
  return suffix === "" || suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sameIdentity(left: { readonly dev: number | bigint; readonly ino: number | bigint }, right: { readonly dev: number | bigint; readonly ino: number | bigint }): boolean {
  return left.dev === right.dev && (left.ino === 0 || right.ino === 0 || left.ino === right.ino);
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} is invalid.`);
  return value;
}
