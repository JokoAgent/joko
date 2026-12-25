import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { OperationalStore } from "@joko/store";
import type { ExtensionCatalogManager } from "../extension-catalog.js";
import { BROWSER_PAGE_CONTROL_PERMISSION_ID, EXTENSION_NODE_PERMISSION_ID, type BrowserPageControlDeclaration } from "../extension-surface-manifest.js";
import { inspectPiPackageCatalog } from "../pi-package-compatibility.js";
import type { PiInstalledPackageLeaseInput, PiResourceManager } from "../resource-manager.js";
import { BrowserExtensionBridge, type BrowserLaunchHint } from "./bridge.js";
import { createBrowserNativeBinding, type BrowserNativeBinding } from "./native-binding.js";
import type { UserBrowserPageControl } from "./user-browser-backend.js";

interface PageControlPlugin {
  readonly key: string;
  readonly extensionId: string;
  readonly name: string;
  readonly version: string;
}
interface Candidate extends PageControlPlugin {
  readonly approvalRevision: bigint;
  readonly lease: PiInstalledPackageLeaseInput;
  readonly entry: string;
  readonly declaration: BrowserPageControlDeclaration;
}
export interface NativeHostConflict {
  readonly reviewId: string;
  readonly pageControlKey: string;
  readonly hostName: string;
}
interface PendingReview {
  readonly conflict: NativeHostConflict;
  readonly registration: string;
  readonly candidate: Candidate;
}

function sameApproval(candidate: Candidate, latest: Candidate | undefined): boolean {
  return latest?.key === candidate.key && latest.approvalRevision === candidate.approvalRevision
    && latest.lease.expectedResourceVersion === candidate.lease.expectedResourceVersion;
}
interface Connection extends UserBrowserPageControl {
  readonly candidate: Candidate;
  readonly binding: BrowserNativeBinding;
}
interface Options {
  readonly hostId: string;
  readonly directory: string;
  readonly store?: Pick<OperationalStore, "findSetting" | "setSetting" | "deleteSetting">;
  readonly catalog: Pick<ExtensionCatalogManager, "snapshot" | "onAuthorityChanged">;
  readonly resources: Pick<PiResourceManager, "get" | "acquireInstalledPackage">;
  readonly createBinding?: typeof createBrowserNativeBinding;
  readonly createBridge?: (options: ConstructorParameters<typeof BrowserExtensionBridge>[0]) => BrowserExtensionBridge;
  readonly onChange?: () => void;
  readonly onOpenTask?: (taskId: string, current: () => boolean) => Promise<boolean>;
}

async function retire(connection: Connection): Promise<void> {
  try { await connection.bridge.close(); }
  finally { await connection.binding.close(); }
}

/** Only an approved, installed plugin can supply a page-control identity and executable. */
export class BrowserPageControlHost {
  readonly #unsubscribe: () => void;
  #selection: string | null = null;
  #active?: Connection;
  #opening?: AbortController;
  #tail: Promise<void> = Promise.resolve();
  #closed = false;
  #failed = false;
  #review?: PendingReview;
  #generation = 0;

  constructor(private readonly options: Options) {
    this.#unsubscribe = options.catalog.onAuthorityChanged(ids => {
      if (this.#selection === null || this.#closed) return;
      if (this.#active && !ids.includes(this.#active.pluginId) && this.current()) return;
      void this.configure(this.#selection).then(() => options.onChange?.()).catch(() => undefined);
    });
  }

  #candidates(): Candidate[] {
    const candidates: Candidate[] = [];
    for (const plugin of this.options.catalog.snapshot().entries) {
      const owner = plugin.owner;
      if (owner.kind !== "resource" || !plugin.installed || !plugin.enabled || plugin.setup.state !== "ready"
        || !plugin.runtime?.node || !plugin.runtime.browserExtension
        || ![EXTENSION_NODE_PERMISSION_ID, BROWSER_PAGE_CONTROL_PERMISSION_ID].every(id =>
          plugin.permissions.some(permission => permission.id === id && permission.granted))) continue;
      try {
        const resource = this.options.resources.get(owner.resourceId);
        const { extensionEntry, browserExtension } = plugin.runtime;
        if (!resource.enabled || resource.kind !== "package" || resource.scope !== "managed" || !resource.packageIdentity
          || !["installed", "loaded", "update_available"].includes(resource.state)
          || resource.versionNumber !== owner.resourceVersion || resource.discoveredRevision !== owner.discoveredRevision
          || resource.resourceDetails.filter(detail => detail.kind === "extension" && detail.entryPath === extensionEntry
            && JSON.stringify(detail.runtime?.browserExtension) === JSON.stringify(browserExtension)).length !== 1) continue;
        const key = createHash("sha256").update(JSON.stringify([plugin.id, resource.backendId, resource.id,
          resource.packageIdentity, resource.discoveredRevision, extensionEntry])).digest("hex");
        candidates.push({ key, extensionId: plugin.id, name: plugin.name, version: plugin.version ?? "",
          declaration: browserExtension, entry: extensionEntry, approvalRevision: plugin.revision,
          lease: { resourceId: resource.id, backendId: resource.backendId, expectedResourceVersion: resource.versionNumber,
            expectedPackageIdentity: resource.packageIdentity, expectedPackageVersion: resource.version,
            expectedDiscoveredRevision: owner.discoveredRevision } });
      } catch { /* The package may already have retired before catalog reconciliation. */ }
    }
    return candidates;
  }

  plugins(): PageControlPlugin[] {
    return this.#candidates().map(({ key, extensionId, name, version }) => ({ key, extensionId, name, version }));
  }

  #selected(): Candidate | undefined {
    if (this.#selection === null || this.#closed) return undefined;
    const entries = this.#candidates();
    return this.#selection ? entries.find(entry => entry.key === this.#selection) : entries.length === 1 ? entries[0] : undefined;
  }

  current(): UserBrowserPageControl | null {
    const entry = this.#active;
    return entry && sameApproval(entry.candidate, this.#selected()) && entry.binding.status() === "ready" ? entry : null;
  }

  get nativeUnavailable(): boolean {
    return this.#failed || this.#active?.binding.status() === "unavailable";
  }

  get conflict(): NativeHostConflict | undefined {
    const pending = this.#review;
    return pending && sameApproval(pending.candidate, this.#selected()) ? { ...pending.conflict } : undefined;
  }

  async takeOver(selection: string, reviewId: string, assertCurrent: () => void): Promise<void> {
    assertCurrent();
    const review = this.#review;
    if (!review || selection !== this.#selection || this.conflict?.reviewId !== reviewId) {
      throw new Error("The browser host review expired.");
    }
    const attempt = this.#configure(selection, assertCurrent, review);
    const generation = this.#generation;
    await attempt;
    assertCurrent();
    if (generation !== this.#generation || !this.current()) throw new Error("The browser host could not be switched.");
  }

  unavailableReason(): "plugin-missing" | "plugin-updating" | "plugin-selection-required" {
    if (this.#opening) return "plugin-updating";
    return this.#candidates().length ? "plugin-selection-required" : "plugin-missing";
  }

  // null means another automation target. An empty selection allows only one eligible installation.
  configure(selection: string | null, assertCurrent?: () => void): Promise<void> {
    return this.#configure(selection, assertCurrent);
  }

  #configure(selection: string | null, assertCurrent?: () => void, review?: PendingReview): Promise<void> {
    if (this.#closed) return Promise.resolve();
    assertCurrent?.();
    this.#review = undefined;
    this.#selection = selection;
    if (this.current()) return Promise.resolve();
    const generation = ++this.#generation;
    this.#opening?.abort();
    const old = this.#active;
    this.#active = undefined;
    this.#failed = false;
    const retired = old ? retire(old) : undefined;
    this.#tail = Promise.all([this.#tail, retired]).then(async () => {
      const candidate = this.#selected();
      if (!candidate || generation !== this.#generation || (review && !sameApproval(review.candidate, candidate))) return;
      const opening = new AbortController();
      this.#opening = opening;
      const guard = () => {
        opening.signal.throwIfAborted();
        assertCurrent?.();
        if (generation !== this.#generation || !sameApproval(candidate, this.#selected())) throw new Error("Browser plugin authorization changed.");
      };
      try {
        const active = await this.#install(candidate, opening.signal, guard, review);
        try { guard(); }
        catch (error) { await retire(active); throw error; }
        this.#active = active;
      } catch {
        if (generation === this.#generation) this.#failed = true;
      } finally {
        if (this.#opening === opening) this.#opening = undefined;
      }
    }).catch(() => { if (generation === this.#generation) this.#failed = true; });
    return this.#tail;
  }

  async #install(candidate: Candidate, signal: AbortSignal, guard: () => void, review?: PendingReview): Promise<Connection> {
    const { resources, hostId, directory } = this.options;
    const { nativeHost, extensionIds } = candidate.declaration;
    guard();
    const lease = await resources.acquireInstalledPackage(candidate.lease);
    let temporary: string | undefined;
    let connection: Connection | undefined;
    try {
      try {
        guard();
        await mkdir(directory, { recursive: true, mode: 0o700 });
        temporary = await mkdtemp(join(directory, "registration-"));
        await lease.snapshotTo(temporary, signal);
        const catalog = await inspectPiPackageCatalog(temporary);
        const runtime = catalog.extensions.find(entry => entry.relativePath === candidate.entry)?.runtime;
        if (!runtime?.node || JSON.stringify(runtime.browserExtension) !== JSON.stringify(candidate.declaration)) {
          throw new Error("The packaged browser extension declaration changed.");
        }
        await lease.assertCurrent(signal);
        guard();
        const binding = (this.options.createBinding ?? createBrowserNativeBinding)({
          hostName: nativeHost.name, binaryDir: join(temporary, nativeHost.binary),
          registrationKey: createHash("sha256").update(JSON.stringify([hostId, candidate.extensionId, nativeHost.name])).digest("hex"),
          assertCurrent: guard,
          confirmTakeover: async registration => {
            guard();
            return review !== undefined && review.registration === registration;
          }
        });
        const store = this.options.store;
        const key = "browser_launch_hint.v1." + candidate.key;
        const source = createHash("sha256").update(JSON.stringify([
          hostId, candidate.key, String(candidate.approvalRevision), String(candidate.lease.expectedResourceVersion)
        ])).digest("hex");
        const bridgeOptions = {
          hostId, installedVersion: candidate.version, extensionIds, nativeToken: binding.token,
          ...(this.options.onOpenTask && {
            onOpenTask: (taskId: string, current: () => boolean): Promise<boolean> => this.options.onOpenTask!(
              taskId, () => this.current()?.bridge === bridge && current())
          }),
          onLaunchHintChanged: (hint: BrowserLaunchHint | null) => {
            if (!store || this.current()?.bridge !== bridge) return;
            try {
              if (hint) store.setSetting("service", "orchestrator", key, { source, hint });
              else store.deleteSetting("service", "orchestrator", key);
            } catch { /* A missing preference must not invalidate a live connection. */ }
          },
          onConnectionChanged: () => {
            if (this.#active?.bridge === bridge && !this.#closed) this.options.onChange?.();
          }
        };
        const bridge = this.options.createBridge?.(bridgeOptions) ?? new BrowserExtensionBridge(bridgeOptions);
        connection = { candidate, pluginId: candidate.extensionId, pluginName: candidate.name, bridge, binding };
        const saved = store?.findSetting<{ source: string; hint: unknown }>("service", "orchestrator", key)?.value;
        if (saved?.source === source) bridge.restoreLaunchHint(saved.hint);
        await bridge.start();
        guard();
        const result = await binding.install(bridge.listeningPort, extensionIds, { takeover: review !== undefined });
        if (!result.ok) {
          guard();
          if (result.reason === "NATIVE_HOST_IN_USE" && result.registration) {
            this.#review = { candidate, registration: result.registration,
              conflict: { reviewId: randomUUID(), pageControlKey: candidate.key, hostName: nativeHost.name } };
          }
          throw new Error(result.reason);
        }
        await lease.assertCurrent(signal);
      } finally {
        try { await lease.release(); }
        finally { if (temporary) await rm(temporary, { recursive: true, force: true, maxRetries: 3 }); }
      }
      guard();
      return connection;
    } catch (error) {
      if (connection) await retire(connection);
      throw error;
    }
  }

  async close(): Promise<void> {
    this.#unsubscribe();
    this.#closed = true;
    this.#review = undefined;
    ++this.#generation;
    this.#opening?.abort();
    const entry = this.#active;
    this.#active = undefined;
    await Promise.all([this.#tail, entry && retire(entry)]);
  }
}
