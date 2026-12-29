import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StdioJsonRpcTransport } from "@joko/adapter-codex";
import type { AdapterContext, BlobRef, ProviderModel, TargetDescriptor } from "@joko/core";
import { createChildRuntimeEnvironment, DurableProcessOwner, type ProcessIdentitySupervisor } from "@joko/runtime-governance";
import type { OperationalStore } from "@joko/store";
import type { BackendInstanceRegistry } from "./backend-instance-registry.js";
import type { StartVerification } from "./antigravity-verification.js";
import { AcpContextSnapshots } from "./extension-acp-context.js";
import { ACP_ENGINE_KIND, ExtensionAcpAdapter, type AcpAccountSelection, type ExtensionAcpProcess } from "./extension-acp-adapter.js";
import type { ResolveAcpFile } from "./extension-acp-input.js";
import { ExtensionEngineAccountPool, taskEngineAccountBinding } from "./extension-engine-accounts.js";
import { ExtensionEngineAccountWorker } from "./extension-engine-account-worker.js";
import { engineId, readPluginEnginePreferences } from "./plugin-engine-preferences.js";
import { openAcpWorkspaceMcp } from "./extension-acp-workspace.js";
import type { HostedAgentBackendCreation, HostedAgentRuntime } from "./hosted-agent-runtime.js";
import type { CredentialManager } from "./credential-manager.js";
import type { ApprovedExtensionTaskEngine, ExtensionCatalogManager } from "./extension-catalog.js";
import { inspectPiPackageCatalog } from "./pi-package-compatibility.js";
import type { PiResourceDescriptor, PiResourceManager } from "./resource-manager.js";
import type { SessionHost } from "./session-host.js";

const MAXIMUM_PLUGIN_PROCESSES = 4;
const ACP_CATALOG_SETTING_KEY = "plugin-acp.catalog.v1";

interface EngineSlot {
  readonly id: string;
  readonly name: string;
  approval?: ApprovedExtensionTaskEngine;
  adapter?: ExtensionAcpAdapter;
  accounts?: ExtensionEngineAccountPool;
  unregisterHosted?: () => void;
  readonly hostedAdapters: Set<ExtensionAcpAdapter>;
  readonly contextSnapshots: AcpContextSnapshots;
  mustStop: boolean;
}

interface ExtensionAcpEngineOptions {
  readonly localMcp?: Pick<import("./remote-codex-mcp-bridge.js").CodexMcpBridgeManager, "openAcp" | "shutdown">;
  readonly openModel?: (grant: import("./extension-model-relay.js").EngineModelGrant) => import("./extension-model-relay.js").EngineModelProcess;
  readonly store: OperationalStore;
  readonly catalog: ExtensionCatalogManager;
  readonly resources: PiResourceManager;
  readonly registry: BackendInstanceRegistry;
  readonly host: SessionHost;
  readonly directories: string;
  readonly supervisor: ProcessIdentitySupervisor;
  readonly credentials: CredentialManager;
  readonly workspace: { readonly id: string; readonly root: string; readonly trusted: boolean };
  readonly globalSkillDirs?: readonly string[];
  readonly startVerification?: (context: AdapterContext, ...input: Parameters<StartVerification>) => ReturnType<StartVerification>;
  readonly allowContextSnapshot?: (context: AdapterContext) => boolean;
  readonly readBlob: (blob: BlobRef) => Promise<Uint8Array>;
  readonly resolveFile: ResolveAcpFile;
  readonly hosted: HostedAgentRuntime;
  readonly remoteModels: (backendId: string) => readonly ProviderModel[];
}

/** Publishes approved task engines without opening any native process. */
export class ExtensionAcpEngines {
  private readonly slots = new Map<string, EngineSlot>();
  private readonly launches = new Map<string, number>();
  private readonly stopAuthorityListener: () => void;
  private work: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly recoveryFailures = new Set<string>();
  private readonly failedLaunchCleanups = new Set<() => Promise<void>>();
  private launchCleanupFlight?: Promise<void>;
  private launchCleanupTimer?: NodeJS.Timeout;

  constructor(private readonly options: ExtensionAcpEngineOptions) {
    this.stopAuthorityListener = options.catalog.onAuthorityChanged(() => {
      this.fenceLostApprovals();
      void this.reconcile().catch(() => this.reportUnavailable());
    });
  }

  reconcile(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const pending = this.work.catch(() => undefined).then(() => this.applyCatalog());
    this.work = pending;
    return pending;
  }

  async recoverProcesses(): Promise<void> {
    for (const { descriptor } of this.options.store.listBackends()) {
      if (descriptor.adapterKind !== ACP_ENGINE_KIND || !/^plugin-acp-[a-f0-9]{32}$/u.test(descriptor.id)) continue;
      const parent = join(this.options.directories, "processes", descriptor.id);
      try {
        const children = await readdir(parent, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        for (const child of children) {
          if (!child.isDirectory() || child.isSymbolicLink() || !/^[a-f0-9]{64}$/u.test(child.name)) {
            throw new Error("Task engine process storage is invalid.");
          }
          await new DurableProcessOwner({
            rootDirectory: join(parent, child.name), instanceId: `${descriptor.id}-${child.name}`,
            generation: descriptor.instanceGeneration, recoverStale: true, supervisor: this.options.supervisor
          }).prepare(5_000);
        }
      } catch {
        this.recoveryFailures.add(descriptor.id);
        this.reportUnavailable();
      }
      this.options.store.publishBackendInstanceDescriptor({
        expectedCurrentGeneration: descriptor.instanceGeneration,
        descriptor: { ...descriptor, health: "unavailable", authenticationState: "error", models: [], capabilities: new Map() }
      });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.launchCleanupTimer);
    this.launchCleanupTimer = undefined;
    this.stopAuthorityListener();
    this.fenceLostApprovals();
    await this.work.catch(() => undefined);
    const results = await Promise.allSettled([...this.slots.values()].flatMap(slot => [slot.adapter?.dispose(), slot.accounts?.close(), ...[...slot.hostedAdapters].map(adapter => adapter.dispose())]));
    await this.options.localMcp?.shutdown();
    await this.launchCleanupFlight;
    await this.retryFailedLaunchCleanups();
    if (results.some(result => result.status === "rejected")) throw new Error("A plugin task engine has not confirmed exit.");
    if (this.failedLaunchCleanups.size > 0) throw new Error("A plugin task engine still has launch resources to release.");
  }

  private scheduleLaunchCleanup(): void {
    if (this.closed || this.failedLaunchCleanups.size === 0 || this.launchCleanupTimer !== undefined) return;
    this.launchCleanupTimer = setTimeout(() => {
      this.launchCleanupTimer = undefined;
      void this.retryFailedLaunchCleanups();
    }, 1_000).unref();
  }

  private retryFailedLaunchCleanups(): Promise<void> {
    if (this.launchCleanupFlight !== undefined) return this.launchCleanupFlight;
    if (this.failedLaunchCleanups.size === 0) return Promise.resolve();
    this.launchCleanupFlight = Promise.allSettled([...this.failedLaunchCleanups].map(async cleanup => {
      await cleanup();
      this.failedLaunchCleanups.delete(cleanup);
    })).then(() => {}).finally(() => {
      this.launchCleanupFlight = undefined;
      this.scheduleLaunchCleanup();
    });
    return this.launchCleanupFlight;
  }

  private fenceLostApprovals(): void {
    for (const slot of this.slots.values()) {
      if (slot.approval === undefined || (!this.closed && current(slot.approval))) continue;
      slot.approval = undefined;
      slot.contextSnapshots.clear();
      slot.mustStop = true;
      const unregister = slot.unregisterHosted;
      delete slot.unregisterHosted;
      try { unregister?.(); } catch { this.reportUnavailable(); }
    }
  }

  private async applyCatalog(): Promise<void> {
    if (this.closed) return;
    this.fenceLostApprovals();
    const retired = await Promise.allSettled([...this.slots.values()].filter(slot => slot.mustStop).map(slot => this.stopSlot(slot)));
    if (retired.some(result => result.status === "rejected")) this.reportUnavailable();
    const approved = this.options.catalog.approvedTaskEngines();
    for (const grant of approved) {
      if (this.closed || !current(grant)) continue;
      const id = engineId(grant);
      if (this.recoveryFailures.has(id)) continue;
      const existing = this.slots.get(id);
      if (existing?.mustStop || existing?.approval !== undefined) continue;
      const slot: EngineSlot = existing ?? { id, name: grant.engine.name, mustStop: false, hostedAdapters: new Set(), contextSnapshots: new AcpContextSnapshots() };
      slot.approval = grant;
      this.slots.set(id, slot);
      try {
        if (grant.accountAuthority && grant.engine.accountWorker) {
          const worker = new ExtensionEngineAccountWorker(signal => this.openProcess(slot, this.options.registry.get(id).generation, signal, "account-worker"));
          slot.accounts = new ExtensionEngineAccountPool({
            capacity: this.options.host.subscriptionCapacity,
            backendId: id, harnessId: grant.engine.id, authority: grant.accountAuthority, declaration: grant.engine.accountWorker,
            directory: join(this.options.directories, "accounts", id), store: this.options.store, credentials: this.options.credentials, worker,
            engineName: grant.engine.name, onProvidersChanged: () => { void this.refresh(slot).catch(() => this.reportUnavailable()); },
            assertCurrent: () => {
              if (this.closed || slot.approval !== grant) throw new Error("The engine account authority changed.");
              grant.assertCurrent();
              this.assertResourceTarget(this.options.resources.get(grant.binding.resourceId));
            }
          });
        }
        if (slot.adapter === undefined) {
          const snapshot = await this.options.registry.add({
            instanceId: id, adapterKind: ACP_ENGINE_KIND, displayName: slot.name,
            create: ({ generation }) => {
              const adapter = new ExtensionAcpAdapter({
                id, generation, name: slot.name, approved: () => !this.closed && slot.approval !== undefined && current(slot.approval),
                preferences: () => readPluginEnginePreferences(this.options.store, id).value,
                accounts: () => slot.accounts,
                openLocalMcp: this.options.localMcp?.openAcp.bind(this.options.localMcp),
                ...(this.options.globalSkillDirs === undefined ? {} : { globalSkillDirs: this.options.globalSkillDirs }),
                contextSnapshots: slot.contextSnapshots,
                allowContextSnapshot: context => this.options.allowContextSnapshot?.(context) !== false,
                resolveManagedSkills: (context, signal) => this.options.resources.approvedSkillBriefings(context.target.id, signal),
                remoteWorkspace: () => this.remoteWorkspace(slot),
                open: (context, selection) => this.open(slot, generation, context, selection), readBlob: this.options.readBlob,
                resolveFile: this.options.resolveFile,
                emitBackground: (sessionId, binding, payload, attemptId) =>
                  this.options.host.recordAcpBackgroundEvent(id, generation, sessionId, binding, payload, attemptId),
                sessionCatalogChanged: (sessionId, binding, models, manual) => this.options.host.recordAcpSessionCatalog(id, sessionId, binding, models, manual),
                catalogChanged: observed => {
                  const approval = slot.approval;
                  if (this.closed || approval === undefined || !current(approval)) return;
                  this.options.store.setSetting("backend", slot.id, ACP_CATALOG_SETTING_KEY, {
                    contentRevision: approval.binding.discoveredRevision, observed
                  });
                  void this.refresh(slot).catch(() => this.reportUnavailable());
                }
              });
              this.restoreCatalog(adapter, grant);
              return adapter;
            }
          });
          const adapter = this.options.registry.adapter(id);
          if (!(adapter instanceof ExtensionAcpAdapter) || snapshot.state !== "available") throw new Error("Task engine registration is unavailable.");
          this.options.host.installBackendInstance(adapter, snapshot.descriptor);
          slot.adapter = adapter;
        } else {
          this.restoreCatalog(slot.adapter, grant);
          await this.options.registry.refresh(id);
          this.options.host.wakeBackendQueues(id);
        }
        if (slot.approval === grant && current(grant)) {
          await this.ensureDefaultTarget(slot, grant);
          if (this.remoteWorkspace(slot)) {
            const descriptor = () => this.options.store.getBackend(id).descriptor;
            slot.unregisterHosted = this.options.hosted.registerTaskEngine({
              backendId: id, get displayName() { return descriptor().displayName; }, ordinaryTasksOnly: true, describe: descriptor,
              providerDisplayName: () => descriptor().displayName,
              version: () => descriptor().version, capabilities: () => new Map(descriptor().capabilities)
                .set("tool.mcp", { key: "tool.mcp", supported: true })
                .set("provider.engine_accounts", { key: "provider.engine_accounts", supported: false, reason: "not_implemented" })
                .set("provider.engine_account_usage", { key: "provider.engine_account_usage", supported: false, reason: "not_implemented" }),
              isolatedGuests: () => slot.approval === grant && this.remoteWorkspace(slot)?.isolatedGuests === true,
              hostToolsOnly: () => slot.approval === grant && this.remoteWorkspace(slot)?.hostToolsOnly === true,
              providerIds: () => slot.approval === grant && this.remoteWorkspace(slot) ? [id] : [],
              models: () => slot.approval === grant && this.remoteWorkspace(slot) ? this.options.remoteModels(id).filter(model => model.providerId === id) : [],
              readEngineAccount: async (sessionId, route, model, signal) => {
                if (slot.approval !== grant || !this.remoteWorkspace(slot)) throw new Error("The paired task engine approval changed.");
                return await slot.accounts?.readHostedAccountState(sessionId, route, model, signal) ?? null;
              },
              create: creation => this.createHosted(slot, grant, creation)
            });
          }
        }
      } catch {
        this.reportUnavailable();
      }
    }
  }

  private async stopSlot(slot: EngineSlot): Promise<void> {
    const results = await Promise.allSettled([
      slot.adapter?.revoke(), ...[...slot.hostedAdapters].map(adapter => adapter.dispose()), slot.accounts?.close()
    ]);
    if (slot.adapter !== undefined) await this.options.registry.refresh(slot.id);
    if (results.some(result => result.status === "rejected")) throw new Error("A plugin task engine has not confirmed exit.");
    slot.accounts = undefined;
    slot.mustStop = false;
  }

  private async refresh(slot: EngineSlot): Promise<void> {
    if (this.closed || slot.adapter === undefined || slot.approval === undefined || !current(slot.approval)) return;
    await this.options.registry.refresh(slot.id);
  }

  private remoteWorkspace(slot: EngineSlot) {
    const grant = slot.approval;
    if (this.closed || !grant?.engine.remoteWorkspace || !current(grant)) return undefined;
    const resource = this.options.resources.get(grant.binding.resourceId);
    if (resource.targetId !== undefined || resource.scope === "project") return undefined;
    return {
      toolsOnSource: true as const,
      isolatedGuests: grant.engine.guestWorkspace === true,
      hostToolsOnly: grant.engine.hostToolsOnly === true
    };
  }

  private async createHosted(slot: EngineSlot, grant: ApprovedExtensionTaskEngine, creation: HostedAgentBackendCreation): Promise<ExtensionAcpAdapter> {
    let adapter: ExtensionAcpAdapter | undefined, context: AdapterContext | undefined;
    const hostToolsOnly = creation.hostToolsOnly === true;
    const approved = () => slot.approval === grant && this.remoteWorkspace(slot) !== undefined &&
      (creation.trust === "owner" || grant.engine.guestWorkspace === true) &&
      (!hostToolsOnly || grant.engine.hostToolsOnly === true);
    const assertCurrent = () => {
      creation.execution.assertCurrent();
      if (!approved()) throw new Error("The hosted task engine approval changed.");
      adapter?.assertHostedModelCurrent();
    };
    assertCurrent();
    const workspace = hostToolsOnly ? undefined : await openAcpWorkspaceMcp({ ...creation.execution, assertCurrent }, creation.signal);
    const generation = this.options.registry.get(slot.id).generation;
    let routes: ReturnType<NonNullable<HostedAgentBackendCreation["sourceMcp"]>["acp"]> | undefined;
    const release = async () => {
      try { await routes?.release(); } finally { await workspace?.close(); }
      if (adapter) slot.hostedAdapters.delete(adapter);
    };
    try {
      assertCurrent();
      routes = creation.sourceMcp?.acp(creation.nativeOwner, creation.signal, assertCurrent);
      const servers = hostToolsOnly
        ? [...(routes?.servers ?? [])]
        : [workspace!.server, ...(routes?.servers ?? [])];
      adapter = new ExtensionAcpAdapter({
        id: slot.id, name: slot.name, generation, approved, remoteWorkspace: () => this.remoteWorkspace(slot), accounts: () => slot.accounts,
        contextSnapshots: slot.contextSnapshots,
        hosted: {
          execution: creation.execution,
          servers,
          release,
          assertModelAllowed: creation.assertModelAllowed,
          ...(hostToolsOnly ? {
            hostToolsOnly: {
              storageDirectory: creation.home,
              allowedServerNames: servers.map(server => server.name)
            }
          } : {})
        },
        open: (owner, selection) => {
          if (owner.sessionId !== creation.nativeOwner.sessionId || owner.target.id !== creation.nativeOwner.targetId || owner.hostedExecution !== creation.execution) {
            throw new Error("The hosted task engine session owner changed.");
          }
          context = owner;
          return this.open(slot, generation, owner, selection);
        },
        readBlob: creation.readBlob,
        catalogChanged: observed => {
          if (!approved()) return;
          slot.adapter?.restoreCatalog(observed);
          this.options.store.setSetting("backend", slot.id, ACP_CATALOG_SETTING_KEY, { contentRevision: grant.binding.discoveredRevision, observed });
          void this.refresh(slot).catch(() => this.reportUnavailable());
        },
        sessionCatalogChanged: () => {},
        emitBackground: async (id, binding, payload) => {
          assertCurrent();
          if (!context || context.sessionId !== id || context.generation !== binding.generation) throw new Error("The hosted task engine output owner changed.");
          await context.emit(payload);
        }
      });
      this.restoreCatalog(adapter, grant);
      slot.hostedAdapters.add(adapter);
      return adapter;
    } catch (error) { await release(); throw error; }
  }

  private restoreCatalog(adapter: ExtensionAcpAdapter, grant: ApprovedExtensionTaskEngine): void {
    const saved = this.options.store.findSetting<{ readonly contentRevision: string; readonly observed: unknown }>("backend", adapter.id, ACP_CATALOG_SETTING_KEY)?.value;
    if (saved?.contentRevision === grant.binding.discoveredRevision) adapter.restoreCatalog(saved.observed);
  }

  private async ensureDefaultTarget(slot: EngineSlot, approval: ApprovedExtensionTaskEngine): Promise<void> {
    const resource = this.options.resources.get(approval.binding.resourceId);
    const targetId = `target-${slot.id}`;
    if (this.options.store.listTargets().some(target => target.descriptor.id === targetId)) return;
    const base = resource.targetId === undefined ? undefined : this.options.store.getTarget(resource.targetId);
    if (base?.descriptor.remoteWorkspace !== undefined) return;
    const workspaceId = base === undefined ? this.options.workspace.id : value(base.metadata, "workspaceId");
    if (typeof workspaceId !== "string" || workspaceId.length === 0) return;
    approval.assertCurrent();
    const target: TargetDescriptor = {
      id: targetId, backendId: slot.id, displayName: base?.descriptor.displayName ?? this.options.workspace.root.split(/[\\/]/u).filter(Boolean).at(-1) ?? slot.name,
      workspaceRoot: base?.descriptor.workspaceRoot ?? this.options.workspace.root,
      trusted: base?.descriptor.trusted ?? this.options.workspace.trusted, managed: false
    };
    await this.options.host.registerTarget(target, { workspaceId });
  }

  private async open(slot: EngineSlot, generation: number, context: AdapterContext, selection: AcpAccountSelection): Promise<ExtensionAcpProcess> {
    const previous = taskEngineAccountBinding(this.options.store, slot.id, context.sessionId);
    if (previous !== undefined && !slot.accounts) throw new Error("The task's original engine account approval is unavailable.");
    const route = context.modelSelection ?? (selection.modelId ? { modelId: selection.modelId, providerId: selection.providerId ?? slot.id } : undefined);
    const reservation = await slot.accounts?.acquire(context.sessionId, selection.modelId, selection.resuming, context.signal,
      selection.providerId, selection.excluded, selection.handoff, route && context.resolveModelReservePercent?.(route));
    try {
      reservation?.assertCurrent();
      const owner = await this.openProcess(slot, generation, context.signal, context.sessionId, context, reservation?.directory);
      return { transport: owner.transport, account: reservation, modelRelay: owner.modelRelay, startVerification: owner.startVerification, assertCurrent: () => { owner.assertCurrent(); reservation?.assertCurrent(); },
        release: async () => { try { await owner.release(); } finally { reservation?.release(); } } };
    } catch (error) {
      try { reservation?.clearRefusedStart(); } catch { /* Preserve the original launch failure. */ }
      finally { reservation?.release(); }
      throw error;
    }
  }

  private async openProcess(slot: EngineSlot, generation: number, signal: AbortSignal, ownerName: string, context?: AdapterContext, accountDirectory?: string): Promise<ExtensionAcpProcess> {
    const approval = slot.approval;
    if (approval === undefined || this.closed) throw new Error("The task engine is unavailable.");
    const resourceId = approval.binding.resourceId;
    const authorize = () => {
      if (this.closed || slot.approval !== approval) throw new Error("The task engine approval changed.");
      approval.assertCurrent();
      if (context?.hostedExecution) {
        context.hostedExecution.assertCurrent();
        const remote = this.remoteWorkspace(slot);
        if (!remote || context.hostedExecution.trust === "guest" && !remote.isolatedGuests) throw new Error("The task engine's virtual workspace is unavailable.");
      }
    };
    signal.throwIfAborted();
    authorize();
    const count = this.launches.get(resourceId) ?? 0;
    if (context && count >= MAXIMUM_PLUGIN_PROCESSES) throw new Error("This plugin has reached its task engine process limit.");
    if (context) this.launches.set(resourceId, count + 1);
    let limitHeld = context !== undefined;
    const releaseLimit = () => {
      if (!limitHeld) return;
      limitHeld = false;
      const remaining = (this.launches.get(resourceId) ?? 1) - 1;
      if (remaining === 0) this.launches.delete(resourceId); else this.launches.set(resourceId, remaining);
    };
    let directory: string | undefined;
    let modelRelay: ExtensionAcpProcess["modelRelay"];
    let lease: Awaited<ReturnType<PiResourceManager["acquireInstalledPackage"]>> | undefined;
    const release = async () => {
      modelRelay?.close();
      try {
        await lease?.release();
        lease = undefined;
      } finally {
        releaseLimit();
        if (directory !== undefined) {
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
          directory = undefined;
        }
      }
    };
    try {
      const resource = this.options.resources.get(resourceId);
      if (resource.packageIdentity === undefined || resource.approvedAt === undefined) throw new Error("The plugin installation is unapproved.");
      this.assertResourceTarget(resource, context);
      lease = await this.options.resources.acquireInstalledPackage({
        resourceId, backendId: resource.backendId, expectedResourceVersion: resource.versionNumber,
        expectedDiscoveredRevision: approval.binding.discoveredRevision, expectedPackageIdentity: resource.packageIdentity,
        ...(resource.version === undefined ? {} : { expectedPackageVersion: resource.version })
      });
      const snapshots = join(this.options.directories, "snapshots");
      await mkdir(snapshots, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(join(snapshots, "engine-"));
      const packageRoot = join(directory, "package");
      await mkdir(packageRoot, { mode: 0o700 });
      await lease.snapshotTo(packageRoot, signal);
      const catalog = await inspectPiPackageCatalog(packageRoot);
      const inspected = catalog.extensions.find(extension => extension.relativePath === approval.extensionEntry)
        ?.taskEngines?.find(engine => engine.id === approval.engine.id);
      if (JSON.stringify(inspected) !== JSON.stringify(approval.engine)) throw new Error("The approved task engine entry changed.");
      await lease.assertCurrent(signal);
      signal.throwIfAborted();
      authorize();
      const entry = context ? approval.engine.entry : approval.accountAuthority && approval.engine.accountWorker?.entry;
      if (!entry) throw new Error("The packaged account worker is unapproved.");
      const sessionOwner = createHash("sha256").update(ownerName).digest("hex");
      if (approval.modelRoute && context && !context.hostedExecution && !context.target.remoteWorkspace
        && !context.runtimePolicy && context.target.trusted && this.options.allowContextSnapshot?.(context)) {
        if (!this.options.openModel) throw new Error("The approved local model is unavailable.");
        modelRelay = this.options.openModel({
          model: approval.modelRoute,
          owner: { backendId: slot.id, backendInstanceGeneration: generation, targetId: context.target.id,
            sessionId: context.sessionId, sessionGeneration: context.generation },
          assertCurrent: () => {
            authorize();
            this.assertResourceTarget(this.options.resources.get(resourceId), context);
            if (!this.options.allowContextSnapshot?.(context)) throw new Error("The local task changed.");
          }
        });
      }
      const transport = new StdioJsonRpcTransport({
        command: process.execPath,
        args: [resolve(packageRoot, ...entry.split("/")), ...(context?.hostedExecution ? ["--joko-remote-workspace"] : []),
          ...(context?.hostedExecution?.trust === "guest" ? ["--joko-guest-workspace"] : []),
          ...(accountDirectory ? ["--joko-account-dir", accountDirectory] : [])],
        cwd: packageRoot,
        env: createChildRuntimeEnvironment({ sensitiveKeys: ["JOKO_ACP_MODEL_TOKEN"], overrides: {
          JOKO_ACP_MODEL_URL: undefined, JOKO_ACP_MODEL_TOKEN: undefined, JOKO_ACP_MODEL_ID: undefined,
          ...modelRelay?.environment,
          ...(process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
          SSH_AUTH_SOCK: undefined, WSL_INTEROP: undefined, HTTP_PROXY: undefined, HTTPS_PROXY: undefined,
          ALL_PROXY: undefined, http_proxy: undefined, https_proxy: undefined, all_proxy: undefined
        } }).environment,
        processOwner: {
          rootDirectory: join(this.options.directories, "processes", slot.id, sessionOwner),
          instanceId: `${slot.id}-${sessionOwner}`, generation, recoverStale: true, supervisor: this.options.supervisor
        }
      });
      const show = this.options.startVerification;
      const startVerification: StartVerification | undefined = context && !context.hostedExecution && !context.target.remoteWorkspace
        && !context.runtimePolicy && catalog.packageNameDeclared && catalog.name === "cindy-antigravity-acp"
        && approval.engine.id === "agy" && show
        ? (challenge, signal) => { authorize(); return show(context, challenge, signal); } : undefined;
      return { transport, modelRelay, startVerification, assertCurrent: () => { authorize(); this.assertResourceTarget(this.options.resources.get(resourceId), context); }, release };
    } catch (error) {
      try { await release(); }
      catch {
        // The adapter never received a process owner, so retain this cleanup here.
        this.failedLaunchCleanups.add(release);
        this.scheduleLaunchCleanup();
      }
      throw error;
    }
  }

  private assertResourceTarget(resource: PiResourceDescriptor, context?: AdapterContext): void {
    if (resource.targetId === undefined) return;
    const original = this.options.store.getTarget(resource.targetId).descriptor;
    const requested = context ? this.options.store.getTarget(context.target.id).descriptor : original;
    const pathKey = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
    if (original.remoteWorkspace !== undefined || !original.trusted || pathKey(original.workspaceRoot) !== pathKey(requested.workspaceRoot)) {
      throw new Error("The task engine belongs to another project.");
    }
  }

  private reportUnavailable(): void {
    if (!this.closed) this.options.store.appendDiagnostic({
      severity: "warning", component: "plugin-acp", code: "PLUGIN_TASK_ENGINE_UNAVAILABLE",
      message: "A plugin task engine could not finish updating its process authority."
    });
  }
}

function current(approval: ApprovedExtensionTaskEngine): boolean {
  try { approval.assertCurrent(); return true; } catch { return false; }
}

function value(item: unknown, key: string): unknown {
  return item !== null && typeof item === "object" ? Reflect.get(item, key) : undefined;
}
