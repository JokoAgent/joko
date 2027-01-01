import { createHash, randomUUID } from "node:crypto";
import type { Browser, BrowserContext, Page } from "playwright-core";
import type { ExtensionUsageSubject, OperationalStore, PersistedEvent } from "@joko/store";
import { ExtensionMemorySearch } from "../extension-memory-search.js";
import { extensionTaskAttachmentLimits } from "../extension-message-attachments.js";
import { ExtensionTaskInvocations } from "./task-invocations.js";
import type { ExtensionCatalogManager } from "../extension-catalog.js";
import { parseExtensionRoutingData } from "../extension-settings.js";
import type { PiResourceManager } from "../resource-manager.js";
import type { ExtensionMainViewAuthority, ExtensionMainViewManager, ExtensionMainViewSurface } from "../extension-main-view-manager.js";
import type { BridgeToolProvider, BridgeToolCallContext, BridgeToolCallResult } from "../mcp-router.js";
import type { PluginAppConfig } from "../mcp-apps/plugin.js";
import { toolVisibleTo, uiToolUri } from "../mcp-apps/protocol.js";
import { EXTENSION_NODE_PERMISSION_ID, type ExtensionMessageHook, type ExtensionMessageTopic, type ExtensionRuntimeDescriptor } from "../extension-surface-manifest.js";
import type { ExtensionCardAuthority, ExtensionCardAction, ExtensionCardsManager } from "./manager.js";
import type { ExtensionCardScope } from "./service.js";
import { withExtensionCardToken } from "./service.js";
import { EXTENSION_CARD_HEIGHT_DEFAULT, EXTENSION_CARD_HEIGHT_MAX, EXTENSION_CARD_HEIGHT_MIN } from "./protocol.js";
import { sanitizeExtensionCardHtml } from "./sanitizer.js";
import { MAIL_COMPOSE_RUNTIME_SOURCE } from "./mail-runtime-source.js";
import type { CredentialVault, EncryptedCredential } from "../credential-vault.js";
import { ExtensionNetwork } from "./network.js";
import { projectReadRegistration } from "./project-read.js";
import type { ProjectExtensionQuery } from "../project-extension-query.js";
import type { ExtensionNetworkConnections } from "./network-connections.js";
import type { ExtensionOAuthAccounts } from "./oauth-accounts.js";
import { createExtensionMailReader, type ExtensionMailPreview, type ExtensionMailPreviewRequest } from "./mail-reader.js";
import type { ExtensionCardMedia } from "./media.js";
import { EXTENSION_CARD_RUNTIME_BOOTSTRAP_SOURCE } from "./runtime-bootstrap.js";
import { launchExtensionBrowser } from "../extension-browser.js";
import type { WorkspaceService } from "../workspace-service.js";
import { captureExtensionFileWorkspace, ExtensionFileDeposits, extensionFileToolSchema } from "./files.js";
import type { RemoteExecutionRouter } from "../remote-execution-router.js";
import type { ExtensionOAuthCards } from "./oauth-cards.js";
import type { ExtraDirectoryManager } from "../extra-directory-manager.js";
import type { ExtensionTaskOwner, ExtensionTasks } from "../extension-tasks.js";
import type { ExtensionTargets } from "../extension-targets.js";
import type { ExtensionText } from "../extension-text.js";
import type { ExtensionProjectPolicies } from "../extension-project-policy.js";
import type { ExtensionDeviceSync } from "../extension-device-sync.js";
import type { ExtensionProviderUsage } from "../extension-provider-usage.js";
import { quoteExtensionModels } from "../extension-model-prices.js";
import type { ExtensionFormHost } from "../extension-form-host.js";
import { decodeExtensionFormValues, EXTENSION_LIVE_SCREEN_PERMISSION, EXTENSION_HOST_UI_PERMISSION, parseExtensionForm, parsePluginSettingRequest } from "@joko/contracts";
import { extensionTaskViewInstallation, type ExtensionTaskViewDispatcher } from "../extension-task-view-dispatcher.js";
import type { ExtensionLiveScreenProvider } from "../extension-live-screens.js";
import type { ExtensionNodeWorkers } from "./node-workers.js";
import { composerResult, type ComposerReply, type ComposerTransfer } from "../extension-composer.js";
import { hostActionItems, resolveHostAction, type ExtensionHostAction, type ExtensionHostItems } from "../extension-host-actions.js";
import { ExtensionStatusSubscriptions, type StatusWatch } from "../extension-status-subscriptions.js";
import { statusWatchControls } from "../extension-remote-status.js";
import { projectMessageDisplay } from "../extension-message-actions.js";

interface Authority extends ExtensionCardAuthority {
  readonly surface: ExtensionMainViewAuthority;
  readonly installationKey: string;
  readonly taskViewInstallation?: string;
  readonly approvedAt: number;
  readonly nodeApproved: boolean;
  readonly liveScreensApproved: boolean;
  readonly usageApproved: boolean;
  readonly revision: bigint;
}
interface SubscriptionQueue {
  readonly items: { readonly event: SubscriptionEvent; readonly assertCurrent: () => void }[];
  dropped: number;
}
interface CallGuard {
  composer?: ComposerTransfer;
  readonly sourceInput?: BridgeToolCallContext["inputQueueItem"];
  readonly signal: AbortSignal;
  readonly workerSignal?: AbortSignal;
  readonly assertCurrent: () => void;
  readonly actionAuthorities?: Set<() => void>;
  usage?: { nonce: string; record: () => void };
}

function captureCallAuthority(guard: CallGuard): () => void {
  const actions = [...(guard.actionAuthorities ?? [])];
  return () => { guard.assertCurrent(); for (const assertAction of actions) assertAction(); };
}

interface Instance {
  readonly projectRead?: { owner: Instance; query: ProjectExtensionQuery; assertCurrent: () => void };
  readonly authority: Authority; readonly connectionId: string; readonly abort: AbortController;
  unregister: () => void; current: boolean; context?: BrowserContext; page?: Page; surface?: ExtensionMainViewSurface;
  opening?: Promise<Page>; readonly tickets: Map<string, { scope: ExtensionCardScope; assertCurrent: () => void }>;
  readonly calls: Set<string>; pending: number;
  readonly taskViewGestures: Map<string, { connectionId: string; observedAt: number; sourceSessionId: string; assertCurrent: () => void }>;
  readonly callGuards: Map<string, CallGuard>;
  messageHookFailures: number;
  messageHooksPending: number;
  readonly subscriptions: SubscriptionQueue;
  publishingSubscriptions: boolean;
}

function createInstance(authority: Authority, subscriptions: SubscriptionQueue, projectRead?: Instance["projectRead"]): Instance {
  return { authority, connectionId: "extension_runtime_" + randomUUID().replaceAll("-", ""), current: true,
    abort: new AbortController(), unregister: () => {}, tickets: new Map(), calls: new Set(), callGuards: new Map(),
    taskViewGestures: new Map(), pending: 0, messageHookFailures: 0, messageHooksPending: 0,
    subscriptions, publishingSubscriptions: false, ...(projectRead && { projectRead }) };
}

type SessionSubscription = "did-session-created" | "did-session-archived" | "did-session-switched";
type SubscriptionEvent = {
  readonly type: "event";
  readonly name: SessionSubscription | "did-turn-start" | "did-turn-end";
  readonly sessionId: string;
  readonly backendId: string;
  readonly runId?: string;
  readonly modelId?: string;
  readonly state?: string;
  readonly durationMs?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
};

export type ExtensionMessageVerdict =
  | { readonly action: "allow" }
  | { readonly action: "block"; readonly extensionName: string; readonly reason?: string }
  | { readonly action: "rewrite"; readonly text: string; readonly assertAuthorized: () => void }
  | { readonly action: "render"; readonly extensionId: string; readonly extensionName: string; readonly text: string;
      readonly html: string; readonly height: number; readonly assertAuthorized: () => void };
interface Options {
  readonly catalog: Pick<ExtensionCatalogManager, "get" | "snapshot" | "onAuthorityChanged">;
  readonly resources: Pick<PiResourceManager, "get">;
  readonly store: OperationalStore; readonly vault: CredentialVault;
  readonly projects?: Pick<ExtensionProjectPolicies, "enabledForTarget" | "assertEnabledForSession">
    & Partial<Pick<ExtensionProjectPolicies, "captureForTarget">>;
  readonly subscriptionTarget?: (sessionId: string, generation: bigint, archived?: boolean) => string | undefined;
  readonly subscriptionRun?: (sessionId: string, runId: string) => { readonly modelId?: string; readonly assertCurrent: () => void } | undefined;
  readonly surfaces: ExtensionMainViewManager; readonly cards: ExtensionCardsManager;
  readonly authorizeHostAction?: (sessionId: string, serverId: string, tool: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<void>;
  readonly taskViews?: ExtensionTaskViewDispatcher;
  readonly registerProvider: (provider: BridgeToolProvider) => () => void;
  readonly redact: (text: string) => string;
  readonly locale?: () => string;
  readonly imageModels?: () => readonly { readonly id: string; readonly providerId: string }[];
  readonly fetch?: typeof fetch;
  readonly resolveCredential?: (reference: string) => string;
  readonly media?: ExtensionCardMedia;
  readonly workspaces?: Pick<WorkspaceService, "listRegistrations">;
  readonly remoteFiles?: RemoteExecutionRouter["files"];
  readonly oauthCards?: ExtensionOAuthCards;
  readonly tasks?: Pick<ExtensionTasks, "installation" | "request" | "drain">;
  readonly targets?: Pick<ExtensionTargets, "request" | "drain">;
  readonly deviceSync?: Pick<ExtensionDeviceSync, "request" | "setActive" | "invalidatePlugin">;
  readonly providerUsage?: Pick<ExtensionProviderUsage, "request">;
  readonly forms?: ExtensionFormHost;
  readonly declaredSettings?: import("../extension-host-settings.js").ExtensionHostSettings;
  readonly nodeWorkers?: ExtensionNodeWorkers;
  readonly text?: Pick<ExtensionText, "oneshot">;
  readonly extraDirectories?: Pick<ExtraDirectoryManager, "resolveSelection" | "listForTarget">;
  readonly connections?: Pick<ExtensionNetworkConnections, "hosts" | "token" | "identity" | "list">;
  readonly oauth?: Pick<ExtensionOAuthAccounts, "fresh" | "invalidate" | "identity" | "get" | "capture" | "reportInsufficientScopes">;
  readonly continueTask: (scope: ExtensionCardScope, text: string, guard: (() => Promise<void>) & { readonly signal: AbortSignal }) => Promise<void>;
  readonly executablePath?: string; readonly launch?: () => Promise<Browser>;
}

/** Approved logic has a private browser context and a source-bound host bridge.
 * No plugin page is given a Node global, ordinary Connection bearer or UI bridge. */
export function extensionRuntimeProviderId(extensionId: string): string { return `${extensionId}-runtime`; }

export class ExtensionCardRuntime {
  readonly #instances = new Map<string, Instance>();
  readonly #projectInstances = new Set<Instance>();
  readonly #pendingSubscriptions = new Map<string, { readonly authorityKey: string; readonly queue: SubscriptionQueue }>();
  #browser?: Browser; #browserOpening?: Promise<Browser>; #stopped = true; #generation = 0;
  #desktopLocale?: { readonly value: string; readonly sequence: bigint };
  #tail = Promise.resolve(); #unsubscribe?: () => void; #timer?: NodeJS.Timeout;
  #stopSubscriptionEvents?: () => void;
  readonly #observedTurns = new Set<string>();
  readonly #assistantHooks = new Set<string>();
  readonly #network: ExtensionNetwork | undefined;
  readonly #files = new ExtensionFileDeposits();
  readonly #taskInvocations: ExtensionTaskInvocations;
  readonly statuses: ExtensionStatusSubscriptions;
  readonly memorySearch: ExtensionMemorySearch;
  constructor(private readonly options: Options) {
    this.#taskInvocations = new ExtensionTaskInvocations(options.store);
    this.statuses = new ExtensionStatusSubscriptions(options.redact);
    this.memorySearch = new ExtensionMemorySearch(options.store, (id, generation) => options.subscriptionTarget?.(id, generation),
      targetId => this.#messageHookAuthorities("will-search-memory", targetId).map(authority => {
        const { extensionId, resourceId, discoveredRevision, extensionEntry, packageName, packageVersion } = authority.surface;
        const installationId = createHash("sha256").update(JSON.stringify([targetId, extensionId, resourceId, discoveredRevision,
          extensionEntry, packageName, packageVersion, authority.approvedAt, authority.runtime])).digest("hex");
        return { extensionId, name: authority.name, installationId,
          assertCurrent: () => {
            if (this.#capture(extensionId).key !== authority.key || options.projects?.enabledForTarget(extensionId, targetId) === false)
              throw new Error("The selected memory search plugin changed.");
          },
          search: async (search, deadline, assertCurrent) => {
            const instance = await this.#prepareMessageHook(authority, deadline);
            if (!instance || deadline.aborted || instance.messageHooksPending >= 8) return;
            const guard = () => { this.#assert(instance); assertCurrent(); };
            guard();
            const result = await this.#invokeHook(instance, deadline, guard, { type: "will-search-memory", search });
            guard();
            if (result && typeof result === "object" && "action" in result && result.action === "memories" && "entries" in result)
              return result.entries;
          }
        };
      }), options.redact);
    if (options.fetch && options.resolveCredential) this.#network = new ExtensionNetwork({ fetch: options.fetch, resolveCredential: options.resolveCredential, redact: options.redact,
      files: this.#files, ...(options.connections ? { connections: options.connections } : {}), ...(options.oauth ? { oauth: options.oauth } : {}), ...(options.media ? { media: options.media } : {}) });
  }
  authority(id: string): ExtensionCardAuthority | undefined {
    try { return this.#capture(id); } catch { return; }
  }

  #installedHostUi(extensionId: string, sessionId: string) {
    const extension = this.options.catalog.get(extensionId);
    this.options.projects?.assertEnabledForSession(extensionId, sessionId);
    if (!extension.hostUi) throw new Error("The control is unavailable.");
    const { extensionEntry, ...host } = extension.hostUi;
    if (extension.owner.kind !== "resource" || !this.options.resources.get(extension.owner.resourceId).resourceDetails.some(detail =>
      detail.kind === "extension" && detail.entryPath === extensionEntry && JSON.stringify(detail.hostUi) === JSON.stringify(host)))
      throw new Error("The inspected package no longer owns this action.");
    return extension;
  }
  async *observeStatus(input: StatusWatch) {
    const read = () => {
      input.signal.throwIfAborted(); input.assertCurrent();
      return statusWatchControls(this.options.store, this.#installedHostUi(input.extensionId, input.sessionId), input);
    };
    const ids = read();
    const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]);
    const instance = await this.#prepareMessageHook(this.#capture(input.extensionId), deadline);
    if (!instance) throw new Error("The original plugin is unavailable.");
    const page = await this.#ensure(instance);
    deadline.throwIfAborted();
    yield* this.statuses.observe(input, instance.connectionId, ids, instance.abort.signal, () => {
      this.#assert(instance);
      if (page !== instance.page || page.isClosed() || JSON.stringify(ids) !== JSON.stringify(read()))
        throw new Error("The current status owner changed.");
    }, consumers => {
      if (instance.current && page === instance.page && !page.isClosed()) this.#postHostEvent(page, "ui-consumers", { consumers });
    });
  }

  async hostAction(input: ExtensionHostAction): Promise<ExtensionHostItems | ComposerReply
    | { message: import("@joko/contracts").ExtensionMessageDisplay } | undefined> {
    const read = () => {
      const extension = this.#installedHostUi(input.extensionId, input.sessionId);
      const action = resolveHostAction(input, extension, this.options.store);
      const live = input.kind === "contribution" && extension.hostUi?.contributions.find(item => item.id === input.id)?.liveStatus;
      if (live) this.statuses.requireEnabled(input.statusSubscriptionId, input.connectionId, input.extensionId, input.sessionId, input.id, input.remoteStatus);
      else if (input.statusSubscriptionId) throw new Error("The control does not receive live updates.");
      return action;
    };
    const selected = read();
    const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]);
    const instance = await this.#prepareMessageHook(this.#capture(input.extensionId), deadline);
    if (!instance) throw new Error("The original plugin is unavailable.");
    const guard = () => {
      this.#assert(instance);
      const latest = read();
      if (latest.session.targetId !== selected.session.targetId || latest.tool !== selected.tool
        || latest.policyGeneration !== selected.policyGeneration || latest.session.permissionMode !== selected.session.permissionMode
        || latest.session.planMode !== selected.session.planMode
        || JSON.stringify(latest.args) !== JSON.stringify(selected.args)) throw new Error("The plugin control changed.");
    };
    guard();
    const choices = async () => {
      const readSignal = AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]);
      const raw = await this.#invokeHook(instance, readSignal, guard, { id: input.id, sessionId: input.sessionId }, "hostUi");
      guard(); readSignal.throwIfAborted(); validateExtensionEnvelope(raw);
      return hostActionItems(input, instance.connectionId, raw, selected.visible, this.options.redact);
    };
    if (input.list) return choices();
    const display = (raw: unknown) => {
      if (!selected.message) throw new Error("Missing message action.");
      return { message: projectMessageDisplay(input, this.options.catalog.get(input.extensionId),
        selected.message, raw, this.options.redact) };
    };
    if (selected.message && input.message?.refreshVersion !== undefined) {
      const { version, clientId } = selected.message;
      const next = await this.#invokeHook(instance, deadline, guard, { id: input.id, sessionId: input.sessionId,
        version, clientId }, "hostUi");
      guard(); deadline.throwIfAborted(); validateExtensionEnvelope(next);
      return display(next);
    }
    if (selected.message?.blocks.some(block => this.options.redact(block.text) !== block.text))
      throw new Error("The message contains a protected value.");
    if (!this.options.authorizeHostAction) throw new Error("Plugin tool approval is unavailable.");
    if (selected.dynamic) await choices();
    // A connected caller may keep its RPC open after the plugin is withdrawn.
    // Retire that instance's pending permission with the instance itself.
    const approval = AbortSignal.any([input.signal, instance.abort.signal]);
    await this.options.authorizeHostAction(input.sessionId, extensionRuntimeProviderId(input.extensionId), selected.tool, selected.args, approval);
    guard();
    if (selected.dynamic) await choices();
    guard();
    // The provider deadline starts after the user's original tool approval.
    const signal = input.composer ? AbortSignal.any([input.signal,
      AbortSignal.timeout(input.composer.type === "completion" ? 2_000 : 30 * 60_000)]) : input.signal;
    const response = await this.#call(instance, selected.tool, selected.args, signal, {
      sessionId: input.sessionId, targetId: selected.session.targetId, generation: selected.session.binding.generation, assertCurrent: guard
    }, input.composer?.type === "attachment" ? input.composer.transfer : undefined, input.remoteStatus?.targetDeviceId);
    signal.throwIfAborted(); guard();
    if (response.isError || response.structuredContent?.setup_required) throw new Error("The declared plugin action did not complete.");
    if (selected.message && response.structuredContent?.message !== undefined) return display(response.structuredContent.message);
    if (input.composer) return composerResult(input.composer, response, () => { signal.throwIfAborted(); guard(); });
  }

  get desktopHostLocale(): string | undefined { return this.#desktopLocale?.value; }

  setDesktopHostLocale(value: string, sequence: bigint): void {
    if (sequence <= (this.#desktopLocale?.sequence ?? 0n)) return;
    const previous = this.#contextLocale();
    this.#desktopLocale = { value, sequence };
    if (previous === value) return;
    for (const instance of this.#instances.values()) {
      if (!instance.page || instance.page.isClosed()) continue;
      try { this.#assert(instance); } catch { continue; }
      this.#postHostEvent(instance.page, "host-context-changed", { ok: true, context: { locale: this.#contextLocale() } });
    }
  }

  #contextLocale(): string { return this.desktopHostLocale ?? this.options.locale?.() ?? "en"; }

  captureDirectorySelection(extensionId: string) {
    const authority = this.#capture(extensionId);
    if (!authority.runtime.pick) throw new Error("This plugin has not declared directory selection.");
    const assertCurrent = () => {
      if (this.#capture(extensionId).key !== authority.key) throw new Error("Directory selection plugin authority changed.");
    };
    return { authorityKey: authority.key, assertCurrent };
  }

  preparePickedDirectory(input: { readonly extensionId: string; readonly authorityKey: string; readonly selectionId: string;
    readonly directory: string; readonly assertDirectoryCurrent: () => Promise<void>; readonly assertSelectionCurrent?: () => void; readonly signal?: AbortSignal }) {
    const captured = this.captureDirectorySelection(input.extensionId);
    if (captured.authorityKey !== input.authorityKey) throw new Error("Directory selection plugin authority changed.");
    return this.#files.preparePickedDirectory({ ...input, assertCurrent: captured.assertCurrent });
  }
  pickedDirectoryToken(extensionId: string, selectionId: string): string | undefined {
    const authority = this.captureDirectorySelection(extensionId);
    return this.#files.pickedDirectoryToken(extensionId, authority.authorityKey, selectionId);
  }
  async previewMail(request: ExtensionMailPreviewRequest, signal: AbortSignal, assertCaller: () => void): Promise<ExtensionMailPreview> {
    const { sessionId, url, read, opened, readerSelectionId } = request;
    const task = this.options.store.getSession(sessionId).descriptor;
    const current = () => {
      assertCaller(); signal.throwIfAborted();
      const selected = this.options.store.getSession(sessionId).descriptor;
      if (this.#stopped || selected.createdAt !== task.createdAt || selected.targetId !== task.targetId || selected.binding.generation !== task.binding.generation
        || selected.archived || selected.deletedAt !== undefined || this.options.store.findPendingSessionLifecycleCleanup(sessionId)) throw new Error("Mail task changed.");
    };
    const selectionOf = (instance: Instance) => createHash("sha256").update(JSON.stringify([
      instance.connectionId, request.connectionId, sessionId, task.createdAt, task.targetId, task.binding.generation, url
    ])).digest("hex");
    const reader = createExtensionMailReader({ authorize: current, captureScope: () => current,
      plugins: () => [...this.#instances.values()].flatMap(instance => {
        const id = instance.authority.surface.extensionId, reader = instance.authority.runtime.mailReader;
        if (reader === undefined) return [];
        try {
          this.#assert(instance); this.options.projects?.assertEnabledForSession(id, sessionId);
          return [{ id, reader, displayName: instance.authority.name, selectionId: selectionOf(instance) }];
        } catch { return []; }
      }),
      call: async (plugin, url, markRead) => {
        current(); const instance = this.#instances.get(plugin.id);
        if (!instance || selectionOf(instance) !== plugin.selectionId) throw new Error("Mail source changed.");
        const result = await this.#call(instance, plugin.reader.tool, { url, ...(markRead ? { markRead: true } : {}) }, signal,
          { sessionId, targetId: task.targetId, generation: task.binding.generation, assertCurrent: current });
        current(); return { ok: !result.isError, result: result.structuredContent };
      } });
    return reader(url, read, opened && this.options.store.findSessionRuntimePolicy(sessionId)?.policy !== "review_read_only", readerSelectionId);
  }
  #capture(id: string): Authority {
    if (this.#stopped) throw new Error("Extension runtime stopped.");
    const extension = this.options.catalog.get(id);
    if (!extension.installed || !extension.enabled || extension.owner.kind !== "resource" || !extension.runtime
      || !["ready", "not_required"].includes(extension.setup.state)) throw new Error("Extension runtime unavailable.");
    const resource = this.options.resources.get(extension.owner.resourceId), descriptor = extension.runtime;
    const { extensionEntry, ...runtime } = descriptor;
    const declarations = resource.resourceDetails.filter(detail => detail.kind === "extension" && detail.entryPath === extensionEntry
      && JSON.stringify(detail.runtime) === JSON.stringify(runtime));
    if (resource.kind !== "package" || resource.scope !== "managed" || !resource.enabled || !resource.packageIdentity
      || !["installed", "loaded", "update_available"].includes(resource.state) || resource.versionNumber !== extension.owner.resourceVersion
      || resource.discoveredRevision !== extension.owner.discoveredRevision || declarations.length !== 1) throw new Error("Extension installation changed.");
    const backend = this.options.store.getBackend(resource.backendId);
    const surface: ExtensionMainViewAuthority = { extensionId: extension.id, resourceId: resource.id, backendId: resource.backendId,
      backendRevision: backend.revision, backendGeneration: backend.descriptor.instanceGeneration, resourceRevision: resource.versionNumber,
      discoveredRevision: resource.discoveredRevision, packageName: resource.packageIdentity,
      ...(resource.version === undefined ? {} : { packageVersion: resource.version }), extensionEntry,
      mainView: { html: runtime.html }, runtime: structuredClone(runtime) };
    const installation = { ...surface, backendRevision: surface.backendRevision.toString(), resourceRevision: surface.resourceRevision.toString() };
    const binding = { ...installation,
      extensionRevision: extension.revision.toString(), connections: runtime.network?.connections?.map(declaration => this.options.connections?.identity(id, declaration) ?? null),
      oauth: runtime.network?.secrets?.filter(secret => secret.source === "oauth").map(secret => this.options.oauth?.identity(id, secret.key) ?? null) };
    const active = this.#instances.get(id);
    const admittedRevision = active?.current ? active.authority.surface.backendRevision.toString() : installation.backendRevision;
    // Keep an admitted key across Backend metadata updates while every other authority input matches.
    const admittedKey = JSON.stringify({ ...binding, backendRevision: admittedRevision });
    const unchanged = active?.current === true && admittedKey === active.authority.key;
    const key = unchanged ? admittedKey : JSON.stringify(binding);
    const installationKey = unchanged ? active.authority.installationKey : JSON.stringify(installation);
    const taskViewInstallation = extensionTaskViewInstallation(extension);
    const nodeApproved = this.options.nodeWorkers !== undefined && runtime.node !== undefined
      && extension.permissions.some(permission => permission.id === EXTENSION_NODE_PERMISSION_ID && permission.granted);
    const liveScreensApproved = runtime.liveScreens === true
      && extension.permissions.some(permission => permission.id === EXTENSION_LIVE_SCREEN_PERMISSION && permission.granted);
    return { key, installationKey, name: extension.name, runtime, surface, approvedAt: resource.approvedAt ?? 0, nodeApproved,
      mobilePreviewApproved: runtime.card?.mobilePreview === true
        && extension.permissions.some(item => item.id === "runtime-card-preview" && item.granted),
      revision: extension.revision, liveScreensApproved,
      usageApproved: !!this.options.providerUsage && runtime.usage === true &&
        extension.permissions.some(item => item.id === "runtime-provider-usage" && item.granted),
      ...(taskViewInstallation === undefined ? {} : { taskViewInstallation }) };
  }
  #assert(instance: Instance): Authority {
    const id = instance.authority.surface.extensionId;
    if (this.#stopped || !instance.current || this.#instances.get(id) !== (instance.projectRead?.owner ?? instance)) throw new Error("Extension runtime changed.");
    instance.projectRead?.assertCurrent();
    const current = this.#capture(id);
    if (current.key !== instance.authority.key) throw new Error("Extension runtime changed.");
    instance.abort.signal.throwIfAborted();
    return current;
  }
  async start(): Promise<void> {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.options.deviceSync?.setActive(true);
    this.#unsubscribe = this.options.catalog.onAuthorityChanged(ids => {
      for (const id of ids) { const instance = this.#instances.get(id); if (instance) this.#retire(instance); }
      void this.#reconcile();
    });
    this.#stopSubscriptionEvents = this.options.store.subscribe(event => this.#observeRun(event));
    this.#timer = setInterval(() => { void this.#reconcile(); }, 15_000); this.#timer.unref();
    await this.#reconcile();
  }

  liveScreenProviders(sessionId: string): ExtensionLiveScreenProvider[] {
    return [...this.#instances.values()].flatMap(instance => {
      const { authority } = instance;
      if (!authority.liveScreensApproved || !instance.current) return [];
      const extensionId = authority.surface.extensionId;
      const assertCurrent = () => {
        this.#assert(instance);
        this.options.projects?.assertEnabledForSession(extensionId, sessionId);
      };
      try { assertCurrent(); } catch { return []; }
      const provider: ExtensionLiveScreenProvider = {
        extensionId, extensionName: authority.name, revision: authority.revision, signal: instance.abort.signal, assertCurrent,
        invoke: (method, input, signal) => this.#invokeHook(instance, signal,
          method === "close" ? () => this.#assert(instance) : assertCurrent, { ...input, type: method }, "liveScreen")
      };
      return [provider];
    });
  }
  #retire(instance: Instance): void {
    if (!instance.current) return;
    instance.current = false; instance.abort.abort(); instance.unregister(); instance.tickets.clear(); instance.taskViewGestures.clear();
    if (instance.projectRead) return;
    instance.subscriptions.items.length = 0;
    this.options.nodeWorkers?.retire(instance.authority.key);
    this.options.deviceSync?.invalidatePlugin(instance.authority.surface.extensionId);
    this.options.cards.revoke(instance.authority.surface.extensionId);
  }
  #reconcile(): Promise<void> {
    const next = this.#tail.then(async () => {
      if (this.#stopped) return;
      const desired = new Map<string, Authority>();
      for (const extension of this.options.catalog.snapshot().entries) {
        try { if (extension.runtime) desired.set(extension.id, this.#capture(extension.id)); } catch { /* No executable authority. */ }
      }
      for (const [id, instance] of this.#instances) {
        if (!instance.current || desired.get(id)?.key !== instance.authority.key || instance.page?.isClosed()) {
          this.#retire(instance); await this.#close(instance); this.#instances.delete(id);
        }
      }
      for (const [id, authority] of desired) {
        if (this.#stopped || this.#instances.has(id) || this.#instances.size >= 64) continue;
        const pending = this.#pendingSubscriptions.get(id);
        const subscriptions = pending?.authorityKey === authority.key ? pending.queue : { items: [], dropped: 0 };
        if (pending?.authorityKey === authority.key) this.#pendingSubscriptions.delete(id);
        const instance = createInstance(authority, subscriptions);
        this.#instances.set(id, instance);
        const providerId = extensionRuntimeProviderId(id), generation = ++this.#generation;
        const ui = authority.runtime.mcpApps?.ui;
        const tools: PluginAppConfig["tools"] = authority.runtime.tools.map(tool => ({
          name: tool.name, description: tool.description,
          inputSchema: { ...(authority.runtime.network ? extensionFileToolSchema(tool.inputSchema) : tool.inputSchema), type: "object" },
          _meta: { ui: ui && Object.hasOwn(ui.tools, tool.name) ? ui.tools[tool.name] : { visibility: ["model"] } }
        }));
        const projectExtension = projectReadRegistration(authority.surface.packageName, authority.runtime);
        const provider: BridgeToolProvider = { id: providerId, generation, activateOnGrant: true, ...(projectExtension && { projectExtension }),
          captureProjectRead: targetId => {
            const check = this.options.projects?.captureForTarget?.(id, targetId);
            return () => { this.#assert(instance); check?.(); };
          },
          get available() { return instance.current; },
          includeForTarget: targetId => this.options.projects?.enabledForTarget(id, targetId) ?? true,
          includeForSession: (sessionId, targetId) => {
            // Native creation snapshots its tool catalog before the Task row is committed.
            const current = this.options.store.findSession(sessionId)?.descriptor;
            return this.options.projects?.enabledForTarget(id, current?.targetId ?? targetId) ?? true;
          },
          ...(ui && { appConfig: (sessionId: string) => this.#appConfig(instance, providerId, sessionId, tools, ui.resources) }),
          tools: tools.flatMap((tool, i) => {
            if (!toolVisibleTo(tool, "model")) return [];
            const appResourceUri = uiToolUri(tool);
            return [{ serverId: providerId, name: tool.name, description: authority.runtime.tools[i]!.description,
              inputSchema: tool.inputSchema, requiresPermission: !authority.runtime.tools[i]!.readOnly || authority.runtime.network !== undefined,
              ...(appResourceUri === undefined ? {} : { appResourceUri }) }];
          }),
          callTool: (name, args, signal, context) => this.#call(instance, name, args, signal, context) };
        try {
          if (provider.tools.length) instance.unregister = this.options.registerProvider(provider);
          if (subscriptions.items.length) void this.#drainSubscriptions(instance);
          if (authority.runtime.tasks || authority.runtime.text || authority.runtime.deviceSync || authority.usageApproved || authority.runtime.form || authority.runtime.subscribe?.hooks.length
            || provider.tools.length === 0 && authority.taskViewInstallation !== undefined) await this.#ensure(instance);
        }
        catch { this.#retire(instance); this.#instances.delete(id); }
      }
    });
    this.#tail = next.catch(() => undefined); return this.#tail;
  }
  #appConfig(instance: Instance, id: string, sessionId: string, tools: PluginAppConfig["tools"], pages: PluginAppConfig["pages"]): PluginAppConfig {
    const { store, projects } = this.options;
    const { targetId, createdAt, binding: { generation } } = store.getSession(sessionId).descriptor;
    const extensionId = instance.authority.surface.extensionId;
    const assertCurrent = () => {
      this.#assert(instance);
      const current = store.getSession(sessionId).descriptor;
      if (current.archived || current.deletedAt !== undefined || current.createdAt !== createdAt || current.targetId !== targetId
        || current.binding.generation !== generation || store.findPendingSessionLifecycleCleanup(sessionId) !== undefined) {
        throw new Error("Extension App task changed.");
      }
      projects?.assertEnabledForSession(extensionId, sessionId);
    };
    assertCurrent();
    return { id, transport: "plugin", tools, pages, assertCredentialsCurrent: assertCurrent,
      revision: JSON.stringify([instance.authority.key, sessionId, createdAt, targetId, generation]),
      read: async (uri, signal, nativeAssets) => {
        assertCurrent(); signal.throwIfAborted();
        await this.#ensure(instance);
        assertCurrent(); signal.throwIfAborted();
        if (!instance.surface) throw new Error("Extension App package unavailable.");
        return this.options.surfaces.readAppResource(instance.surface.id, instance.connectionId, uri, signal, assertCurrent, nativeAssets);
      },
      readAsset: (uri, path, signal) => {
        assertCurrent(); signal.throwIfAborted();
        if (!instance.surface) throw new Error("Extension App package unavailable.");
        return this.options.surfaces.readAppAsset(instance.surface.id, instance.connectionId, uri, path, signal, assertCurrent);
      },
      call: async (name, args, signal) => {
        const result = await this.#call(instance, name, args, signal, { sessionId, targetId, generation, assertCurrent });
        return { ...result, content: [...result.content] };
      }
    };
  }
  async #getBrowser(): Promise<Browser> {
    if (this.#browser?.isConnected()) return this.#browser;
    if (!this.#browserOpening) this.#browserOpening = (this.options.launch ? this.options.launch() : this.options.executablePath
      ? launchExtensionBrowser(this.options.executablePath)
      : Promise.reject(new Error("Extension runtime browser unavailable."))).then(browser => {
      if (this.#stopped) { void browser.close(); throw new Error("Extension runtime stopped."); }
      this.#browser = browser;
      browser.on("disconnected", () => { for (const instance of this.#instances.values()) this.#retire(instance); });
      return browser;
    }).finally(() => { this.#browserOpening = undefined; });
    return this.#browserOpening;
  }
  async #ensure(instance: Instance): Promise<Page> {
    this.#assert(instance);
    if (instance.opening) return instance.opening;
    if (instance.page && !instance.page.isClosed()) {
      if (instance.surface) await this.options.surfaces.getSurface(instance.surface.id, instance.connectionId, "publisher");
      this.#assert(instance); return instance.page;
    }
    instance.opening = this.#open(instance).catch(async error => {
      await this.#close(instance); throw error;
    }).finally(() => { instance.opening = undefined; });
    return instance.opening;
  }
  async #open(instance: Instance): Promise<Page> {
    const browser = await this.#getBrowser();
    const { surface: authority } = this.#assert(instance);
    const surface = await this.options.surfaces.open({ authority, connectionId: instance.connectionId,
      assertAuthorityCurrent: () => { this.#assert(instance); } });
    instance.surface = surface; this.#assert(instance);
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, permissions: [] });
    instance.context = context;
    await context.routeWebSocket("**/*", socket => socket.close());
    const page = await context.newPage(); instance.page = page;
    page.on("close", () => { if (instance.current) this.#retire(instance); });
    page.on("crash", () => this.#retire(instance));
    const url = new URL(surface.endpoint, `https://${instance.authority.surface.extensionId}.joko-extension.invalid`);
    const token = url.pathname.split("/")[5]!, prefix = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
    await context.route("**/*", async route => {
      try {
        this.#assert(instance);
        const request = route.request(), assetUrl = new URL(request.url());
        if (assetUrl.origin !== url.origin || request.frame() !== page.mainFrame()) throw new Error("Extension asset denied.");
        if (assetUrl.pathname === "/kv" || assetUrl.pathname === "/app-context") {
          const result = this.#localRequest(instance, assetUrl.pathname, request.method(), request.postData() ?? "");
          await route.fulfill({ status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(result) }); return;
        }
        if (!assetUrl.pathname.startsWith(prefix) || request.method() !== "GET" || request.isNavigationRequest() && assetUrl.href !== url.href) throw new Error("Extension asset denied.");
        const assetPath = assetUrl.pathname.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
        const asset = await this.options.surfaces.serve({ surfaceId: surface.id, token, assetPath, method: "GET" });
        this.#assert(instance);
        await route.fulfill({ status: asset.status, headers: { ...asset.headers, "content-type": asset.mimeType,
          "content-security-policy": asset.headers["content-security-policy"]?.replace("connect-src 'none'", "connect-src 'self'") ?? "default-src 'none'" }, body: asset.body });
      } catch { await route.abort("blockedbyclient").catch(() => undefined); }
    });
    await page.exposeBinding("__jokoExtensionRequest", async ({ frame }, payload: unknown) => {
      if (frame !== page.mainFrame() || instance.pending >= 16) return { ok: false };
      instance.pending += 1;
      try { this.#assert(instance); validateExtensionRuntimeRequest(payload); return await this.#request(instance, payload); }
      catch { return { ok: false }; }
      finally { instance.pending -= 1; }
    });
    await page.exposeBinding("__jokoExtensionComposerFile", ({ frame }, callId: unknown, request: unknown) => {
      if (frame !== page.mainFrame() || typeof callId !== "string" || !instance.calls.has(callId)) return null;
      const guard = instance.callGuards.get(callId);
      if (!guard?.composer) return null;
      try { guard.assertCurrent(); return guard.composer.request(request); }
      catch { return null; }
    });
    await page.exposeBinding("__jokoExtensionToolAccepted", ({ frame }, callId: unknown, nonce: unknown) => {
      if (frame !== page.mainFrame() || typeof callId !== "string" || !instance.calls.has(callId)) return false;
      const guard = instance.callGuards.get(callId);
      const usage = guard?.usage;
      if (!guard || !usage || usage.nonce !== nonce) return false;
      delete guard.usage;
      guard.assertCurrent();
      try { usage.record(); } catch { /* Usage storage does not own the dispatch outcome. */ }
      return true;
    });
    const extension = this.options.catalog.get(instance.authority.surface.extensionId);
    await page.addInitScript({ content: `(${EXTENSION_CARD_RUNTIME_BOOTSTRAP_SOURCE})(${JSON.stringify(instance.projectRead ? { network: true } : {
      agent: instance.authority.runtime.agent === true, network: instance.authority.runtime.network !== undefined,
      mobilePreview: instance.authority.mobilePreviewApproved,
      node: instance.authority.nodeApproved, downloads: instance.authority.nodeApproved && (instance.authority.runtime.network?.hosts.length ?? 0) > 0,
      form: instance.authority.runtime.form === true, tasks: !!instance.authority.runtime.tasks, targets: instance.authority.runtime.targets === true, text: !!instance.authority.runtime.text, deviceSync: instance.authority.runtime.deviceSync === true, taskView: instance.authority.taskViewInstallation !== undefined, messageHooks: instance.authority.runtime.subscribe?.hooks ?? [],
      hostUi: extension.hostUi?.contributions.filter(item => item.dynamicItems).map(item => item.id),
      liveStatus: extension.hostUi?.contributions.some(item => item.liveStatus) === true,
      usage: instance.authority.usageApproved,
      modelPrices: true,
      messageDisplays: extension.hostUi?.contributions.filter(item => item.messageAccess && item.messageAccess !== "read").map(item => item.id),
      settings: !!this.options.declaredSettings && !!extension.hostUi?.settings?.length
        && extension.permissions.some(item => item.id === EXTENSION_HOST_UI_PERMISSION && item.granted),
      liveScreens: instance.authority.liveScreensApproved })})` });
    if (!instance.projectRead && instance.authority.runtime.mail) await page.addInitScript({ content: `${MAIL_COMPOSE_RUNTIME_SOURCE}\nObject.defineProperty(window, "jokoMail", { value: jokoMail, writable: false, configurable: false });` });
    await page.goto(url.href, { waitUntil: "load", timeout: 15_000 }); this.#assert(instance);
    return page;
  }
  #localRequest(instance: Instance, path: string, method: string, body: string): unknown {
    this.#assert(instance);
    if (path === "/app-context" && method === "GET") return { ok: true, context: { locale: this.#contextLocale() } };
    if (instance.projectRead) throw new Error("The project sandbox cannot access plugin storage.");
    if (path !== "/kv" || !["GET", "PUT"].includes(method)) throw new Error("Extension local request denied.");
    const id = instance.authority.surface.extensionId;
    const parse = (raw: string) => parseExtensionRoutingData(raw, texts => texts.some(text => this.options.redact(text) !== text));
    if (method === "PUT") {
      const value = parse(body);
      this.options.store.setSetting("service", "extension-runtime-kv", id, this.options.vault.seal(JSON.stringify({ version: 1, data: value }), id));
      return { ok: true };
    }
    const sealed = this.options.store.findSetting<EncryptedCredential>("service", "extension-runtime-kv", id)?.value;
    if (!sealed) return {};
    try {
      const value = JSON.parse(this.options.vault.open(sealed, id)) as { version: number; data: unknown };
      return value.version === 1 ? parse(JSON.stringify(value.data) ?? "") : {};
    } catch { return {}; }
  }
  async #request(instance: Instance, payload: unknown): Promise<unknown> {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { ok: false };
    const request = payload as Record<string, unknown>, id = instance.authority.surface.extensionId;
    const current = () => { this.#assert(instance); };
    if (instance.projectRead) {
      const declaration = instance.authority.runtime.network;
      const guard = typeof request.callId === "string" && instance.callGuards.get(request.callId);
      if (!declaration || !guard || !this.#network || request.type !== "fetch-request") return { ok: false };
      return this.#network.request({ extensionId: id, authorityKey: instance.authority.key, declaration,
        readOnly: true, projectRead: instance.projectRead.query, signal: guard.signal,
        assertCurrent: () => { current(); guard.assertCurrent(); } }, request);
    }
    switch (request.type) {
      case "plugin-settings": {
        const settings = this.options.declaredSettings;
        const command = parsePluginSettingRequest(request.command);
        if (!command || Object.keys(request).some(key => !["type", "command", "callId"].includes(key)))
          return { ok: false, errorCode: "INVALID_REQUEST" };
        if (!settings) return { ok: false, errorCode: "UNAVAILABLE" };
        try {
          settings.refresh();
          const owner = this.#requestOwner(instance, request.callId);
          const assertCurrent = () => {
            owner.signal.throwIfAborted();
            owner.assertCurrent();
            if (command.operation !== "get" && owner.sourceSessionId && this.options.store.findSessionRuntimePolicy(owner.sourceSessionId)?.policy === "review_read_only")
              throw new Error("Task access changed.");
          };
          assertCurrent();
          const snapshot = command.operation === "get" ? settings.read(id)
            : settings.plan(id, command.revision, command.operation === "reset" ? undefined : command.patch).commit();
          if (command.operation !== "get") settings.committed(snapshot, assertCurrent);
          assertCurrent();
          const { revision, fields, value, overrides } = snapshot;
          return { ok: true, result: { revision, fields, value, overrides } };
        } catch { return { ok: false, errorCode: "UNAVAILABLE" }; }
      }
      case "form-request": {
        if (!instance.authority.runtime.form) return { ok: false, errorCode: "PERMISSION_DENIED" };
        if (!this.options.forms || "mobilePageId" in request) return { ok: false, errorCode: "UNAVAILABLE" };
        let spec;
        try { spec = parseExtensionForm(request); } catch { return { ok: false, errorCode: "INVALID_REQUEST" }; }
        const owner = this.#requestOwner(instance, request.callId);
        const result = await this.options.forms.request(id, instance.authority.name, spec, owner.signal, owner.assertCurrent);
        if (result.errorCode) return { ok: false, errorCode: result.errorCode };
        return { ok: true, outcome: result.outcome, ...(result.values && { values: decodeExtensionFormValues(result.values) }),
          ...(result.actionId && { action: result.actionId }) };
      }
      case "task-view-request": {
        const installation = instance.authority.taskViewInstallation;
        if (!installation || !this.options.taskViews) return { ok: false, errorCode: "PERMISSION_DENIED" };
        if (Object.keys(request).some(key => key !== "type" && key !== "payload")) return { ok: false, errorCode: "INVALID_REQUEST" };
        const input = request.payload;
        if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, errorCode: "INVALID_REQUEST" };
        const { callId, userActionToken, ...payload } = input as Record<string, unknown>;
        if (userActionToken !== undefined && typeof userActionToken !== "string") return { ok: false, errorCode: "INVALID_REQUEST" };
        const origin = this.#requestOwner(instance, callId);
        const gesture = userActionToken === undefined ? undefined : instance.taskViewGestures.get(userActionToken);
        gesture?.assertCurrent();
        const sourceSessionId = gesture?.sourceSessionId ?? origin.sourceSessionId;
        return this.options.taskViews.request(id, installation, payload, {
          sourceSessionId,
          ...(gesture === undefined || userActionToken === undefined ? {} : { gesture: {
            connectionId: gesture.connectionId, observedAt: gesture.observedAt,
            assertCurrent: () => { origin.assertCurrent(); gesture.assertCurrent(); },
            consume: () => instance.taskViewGestures.delete(userActionToken)
          } })
        });
      }
      case "host-preference": {
        if (request.capability !== "image.generate" || Object.keys(request).length !== 2) return { ok: false, errorCode: "INVALID_REQUEST" };
        if (!instance.authority.runtime.image) return { ok: false, errorCode: "PERMISSION_DENIED" };
        current();
        const model = this.options.imageModels?.()[0];
        if (!model) return { ok: false, errorCode: "NOT_AVAILABLE" };
        return { ok: true, capability: "image.generate", modelId: model.id, providerId: model.providerId };
      }
      case "model-prices":
      case "provider-usage": {
        if (request.type === "model-prices" && !instance.authority.usageApproved) return quoteExtensionModels(request);
        if (!this.options.providerUsage || !instance.authority.usageApproved) return { ok: false, errorCode: "PERMISSION_DENIED" };
        try {
          // A call on a resident page cannot shed its task restrictions by omitting the call ID.
          const callId = request.callId ?? instance.calls.values().next().value;
          if (instance.calls.size > 1 || instance.calls.size && !instance.calls.has(String(callId))) throw new Error("Ambiguous plugin origin.");
          const origin = this.#requestOwner(instance, callId);
          const assertCurrent = () => {
            origin.signal.throwIfAborted(); origin.assertCurrent();
            if (!this.#assert(instance).usageApproved || instance.calls.size > 1 || instance.calls.size && !instance.calls.has(String(callId)))
              throw new Error("Plugin usage permission changed.");
          };
          assertCurrent();
          const reply = await this.options.providerUsage.request({ ...origin, assertCurrent,
            backendId: instance.authority.surface.backendId }, request);
          assertCurrent(); return reply;
        } catch { return { ok: false, errorCode: "PERMISSION_DENIED" }; }
      }
      case "device-sync-request": {
        if (!instance.authority.runtime.deviceSync || !this.options.deviceSync) return { ok: false, errorCode: "SYNC_NOT_ALLOWED" };
        const owner = this.#requestOwner(instance, request.callId);
        return this.options.deviceSync.request(id, request, owner.signal, owner.assertCurrent);
      }
      case "text-oneshot": {
        if (!instance.authority.runtime.text?.oneshot || !this.options.text) return { ok: false, errorCode: "PERMISSION_DENIED" };
        let signal = instance.abort.signal;
        try {
          const owner = this.#requestOwner(instance, request.callId); signal = owner.signal;
          const result = await this.options.text.oneshot({ extensionId: id, resourceId: instance.authority.surface.resourceId, installation: instance.authority.installationKey,
            ...owner }, request);
          owner.assertCurrent(); return result;
        } catch (error) { return { ok: false, errorCode: typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : signal.aborted ? "CANCELLED" : "SOURCE_CHANGED" }; }
      }
      case "tasks-request": {
        if (!instance.authority.runtime.tasks || !this.options.tasks) return { ok: false, errorCode: "PERMISSION_DENIED" };
        try {
          const owner = this.#requestOwner(instance, request.callId);
          let invocation;
          if (request.kind === "send") {
            try {
              invocation = this.#taskInvocations.begin(instance.connectionId, { extensionId: id, packageName: instance.authority.surface.packageName }, request.invocationId);
            } catch (error) {
              if (request.invocationId !== undefined) throw error;
            }
          }
          const result = await this.options.tasks.request({ extensionId: id, resourceId: instance.authority.surface.resourceId, installation: this.options.tasks.installation(id, instance.authority.surface.resourceId),
            ...owner, ...(invocation && { invocation }) }, request);
          owner.assertCurrent(); return { ok: true, result: JSON.parse(JSON.stringify(result, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)) as unknown };
        } catch (error) { return { ok: false, errorCode: typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "INTERNAL", message: "Plugin task request failed. Inspect the original request before retrying." }; }
      }
      case "targets-request": {
        if (!instance.authority.runtime.targets || !instance.authority.runtime.tasks || !this.options.targets || !this.options.tasks) return { ok: false, errorCode: "PERMISSION_DENIED" };
        try {
          const owner = this.#requestOwner(instance, request.callId);
          const result = await this.options.targets.request({ extensionId: id, resourceId: instance.authority.surface.resourceId,
            installation: this.options.tasks.installation(id, instance.authority.surface.resourceId), ...owner }, request);
          owner.assertCurrent(); return { ok: true, result };
        } catch (error) { return { ok: false, errorCode: typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "HOST_NOT_READY",
          message: "Plugin target delivery failed. Inspect the original request before retrying." }; }
      }
      case "oauth-accounts": {
        const declaration = instance.authority.runtime.network?.secrets?.find(value => value.key === request.key && value.source === "oauth");
        if (!declaration || !this.options.oauth) return { ok: false };
        current(); const slot = this.options.oauth.get(id).slots.find(slot => slot.key === declaration.key);
        return { ok: true, accounts: slot?.accounts ?? [] };
      }
      case "oauth-insufficient-scopes": {
        const declaration = instance.authority.runtime.network?.secrets?.find(value => value.key === request.key && value.source === "oauth");
        if (!declaration || !this.options.oauth || !Array.isArray(request.scopes) || !request.scopes.length || request.scopes.length > 320
          || request.scopes.some(scope => typeof scope !== "string" || !declaration.oauth?.scopes.includes(scope))) return { ok: false };
        current(); const capture = this.options.oauth.capture(id, declaration.key, this.options.catalog.get(id).revision);
        const stored = await this.options.oauth.reportInsufficientScopes(capture, request.scopes as string[]); current(); return { ok: stored };
      }
      case "connections-list": {
        const declaration = instance.authority.runtime.network?.connections?.find(value => value.key === request.key);
        if (!declaration || !this.options.connections) return { ok: false };
        current();
        return { ok: true, connections: this.options.connections.list(id, declaration).map(({ id, host, label, isDefault }) => ({ id, host, ...(label ? { label } : {}), default: isDefault })) };
      }
      case "fetch-request": {
        const declaration = instance.authority.runtime.network;
        if (!declaration || !this.#network || typeof request.callId !== "string") return { ok: false };
        const scope = this.options.cards.cards.callInfoOf(request.callId), guard = instance.callGuards.get(request.callId);
        if (!scope || scope.extensionId !== id || scope.authorityKey !== instance.authority.key || !guard) return { ok: false };
        const assertCall = captureCallAuthority(guard);
        return this.#network.request({ extensionId: id, authorityKey: instance.authority.key, declaration,
          readOnly: this.options.store.findSessionRuntimePolicy(scope.sessionId)?.policy === "review_read_only",
          task: scope, signal: guard.signal, assertCurrent: () => { current(); assertCall(); this.options.cards.assertAuthority(scope); } }, request);
      }
      case "node-request":
      case "download-start":
      case "download-cancel": {
        const worker = instance.authority.runtime.node, workers = this.options.nodeWorkers;
        if (!instance.authority.nodeApproved || !worker || !workers) return { ok: false, errorCode: "PERMISSION_DENIED" };
        const { callId, payload: input } = request;
        if (Object.keys(request).some(key => !["type", "callId", "payload"].includes(key)) || typeof callId !== "string"
          || !input || typeof input !== "object" || Array.isArray(input)) return { ok: false, errorCode: "INVALID_REQUEST" };
        const scope = this.options.cards.cards.callInfoOf(callId);
        const workerSignal = instance.callGuards.get(callId)?.workerSignal;
        const origin = this.#requestOwner(instance, callId);
        if (!scope || !workerSignal || !instance.calls.has(callId) || this.options.store.findSessionRuntimePolicy(scope.sessionId)?.policy === "review_read_only") {
          return { ok: false, errorCode: "PERMISSION_DENIED" };
        }
        const signal = AbortSignal.any([origin.signal, workerSignal]);
        const owner = { key: instance.authority.key, signal, worker, installation: instance.authority.surface,
          downloadHosts: instance.authority.runtime.network?.hosts ?? [], assertCurrent: () => {
            origin.assertCurrent();
            this.options.cards.assertAuthority(scope);
            if (this.options.store.findSessionRuntimePolicy(scope.sessionId)?.policy === "review_read_only") throw new Error("Task access changed.");
          } };
        const args = input as Record<string, unknown>;
        try {
          if (request.type === "node-request") return await workers.request(owner, args);
          if (request.type === "download-start") return await workers.download(owner, args);
          if (Object.keys(args).length !== 1) return { ok: false, errorCode: "INVALID_REQUEST" };
          await workers.cancelDownload(owner, args.id);
          return { ok: true };
        } catch {
          return { ok: false, errorCode: signal.aborted ? "CANCELLED" : request.type === "node-request" ? "WORKER_REQUEST_FAILED" : "DOWNLOAD_FAILED" };
        }
      }
      case "card-update": {
        const result = await this.options.cards.cards.handleCardUpdate(id, instance.authority.key, request, current);
        return { ok: result.accepted };
      }
      case "card-action-ack": {
        current();
        return { ok: this.options.cards.acknowledgeAction(id, request) };
      }
      case "host-status": {
        current();
        return this.statuses.publish(instance.connectionId, request);
      }
      case "card-preview-resource": {
        current();
        return { ok: instance.authority.mobilePreviewApproved === true && this.options.cards.stageShortcutResource(id, instance.authority.key, request) };
      }
      case "card-preview": {
        current();
        return { ok: instance.authority.mobilePreviewApproved === true && this.options.cards.offerShortcutPreview(id, instance.authority.key, request) };
      }
      case "mail-draft-update":
        if (!instance.authority.runtime.mail) return { ok: false };
        return this.options.cards.mail.handle(id, instance.authority.key, request, () => { try { current(); return true; } catch { return false; } });
      case "mail-draft-read":
        if (!instance.authority.runtime.mail) return { ok: false };
        return this.options.cards.mail.restore(id, instance.authority.key, request, () => { try { current(); return true; } catch { return false; } });
      case "mail-draft-records":
        if (!instance.authority.runtime.mail) return { ok: false };
        return this.options.cards.mail.handleRecords(id, request, () => { try { current(); return true; } catch { return false; } });
      case "agent-run": {
        if (!instance.authority.runtime.agent) return { ok: false };
        if (typeof request.userActionToken !== "string") return { ok: false };
        const ticket = instance.tickets.get(request.userActionToken); instance.tickets.delete(request.userActionToken);
        if (!ticket || request.mode !== "continue" || typeof request.userMessage !== "string" || request.userMessage.length > 16_000) return { ok: false };
        ticket.assertCurrent(); this.options.cards.assertAuthority(ticket.scope);
        const text = this.options.redact(`${request.userMessage}\n${JSON.stringify(request.event ?? {})}`);
        const guard = Object.assign(async () => { current(); ticket.assertCurrent(); this.options.cards.assertAuthority(ticket.scope); }, { signal: instance.abort.signal });
        await this.options.continueTask(ticket.scope, text, guard); return { ok: true };
      }
      default: return { ok: false };
    }
  }
  #requestOwner(instance: Instance, callId: unknown): Pick<ExtensionTaskOwner, "assertCurrent" | "signal" | "sourceSessionId" | "sourceInput"> {
    const current = () => this.#assert(instance);
    if (callId === undefined) return { assertCurrent: current, signal: instance.abort.signal };
    if (typeof callId !== "string") throw Object.assign(new Error("A source call identifier must be a string."), { code: "INVALID_REQUEST" });
    const call = instance.callGuards.get(callId), scope = this.options.cards.cards.callInfoOf(callId);
    if (!call || !scope || scope.extensionId !== instance.authority.surface.extensionId || scope.authorityKey !== instance.authority.key)
      throw Object.assign(new Error("The source call is unavailable."), { code: "SOURCE_CALL_EXPIRED" });
    const assertCall = captureCallAuthority(call);
    const assertCurrent = () => { current(); assertCall(); };
    assertCurrent(); return { assertCurrent, signal: AbortSignal.any([instance.abort.signal, call.signal]), sourceSessionId: scope.sessionId,
      ...(call.sourceInput && instance.calls.has(callId) && { sourceInput: call.sourceInput }) };
  }
  /** Project reads get a fresh page and a single network-only request token.
   * Never expose another call's page state, card ticket, media or task scope. */
  async #callProject(owner: Instance, name: string, args: Readonly<Record<string, unknown>>, context: BridgeToolCallContext,
    signal: AbortSignal | undefined, assertCurrent: () => void): Promise<BridgeToolCallResult> {
    const query = context.projectExtension;
    const registration = projectReadRegistration(owner.authority.surface.packageName, owner.authority.runtime);
    if (!query || !registration || registration.service !== query.service || !registration.tools.includes(name)
      || (name === "call_tool" ? args.name !== query.name : name !== query.name)
      || this.#projectInstances.size >= 16) throw new Error("Project read unavailable.");
    const instance = createInstance(owner.authority, { items: [], dropped: 0 }, { owner, query, assertCurrent });
    const lifetime = AbortSignal.any([owner.abort.signal, instance.abort.signal, AbortSignal.timeout(120_000),
      ...(signal ? [signal] : [])]);
    const cancel = () => { void instance.context?.close().catch(() => undefined); };
    const guard = () => { lifetime.throwIfAborted(); this.#assert(instance); };
    this.#projectInstances.add(instance);
    lifetime.addEventListener("abort", cancel, { once: true });
    try {
      guard();
      const page = await this.#ensure(instance);
      guard();
      const callId = randomUUID(), usage = this.#captureUsage(owner, context);
      instance.calls.add(callId);
      instance.callGuards.set(callId, { signal: lifetime, assertCurrent: guard, ...(usage && { usage }) });
      const value: unknown = await page.evaluate(async input => {
        return (window as unknown as { __jokoRuntime: { tool(value: unknown): Promise<unknown> } }).__jokoRuntime.tool(input);
      }, { name, arguments: args, callId, sessionId: context.sessionId, readOnly: true,
        ...(usage && { usageNonce: usage.nonce }) });
      guard();
      validateExtensionEnvelope(value);
      if (!value || typeof value !== "object" || Array.isArray(value) || (value as { ok?: unknown }).ok !== true) {
        throw new Error("The project plugin did not return a result.");
      }
      const text = JSON.stringify((value as { result?: unknown }).result);
      if (!text || Buffer.byteLength(text) > 128 * 1024) throw new Error("The inline project result is unavailable.");
      return { content: [{ type: "text", text: this.options.redact(text) }], isError: false };
    } finally {
      lifetime.removeEventListener("abort", cancel);
      this.#retire(instance);
      await this.#close(instance);
      this.#projectInstances.delete(instance);
    }
  }
  async #call(instance: Instance, name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal | undefined,
    context: BridgeToolCallContext, composer?: ComposerTransfer, statusDeviceId?: string): Promise<BridgeToolCallResult> {
    this.#assert(instance); signal?.throwIfAborted(); validateExtensionEnvelope(args);
    if (!instance.authority.runtime.tools.some(tool => tool.name === name) || instance.calls.size >= 16) throw new Error("Extension tool unavailable.");
    const assertCurrent = () => {
      this.#assert(instance); signal?.throwIfAborted(); context.assertCurrent?.();
      const session = this.options.store.getSession(context.sessionId).descriptor;
      if (session.targetId !== context.targetId || session.binding.generation !== context.generation || session.archived || session.deletedAt !== undefined) throw new Error("Extension task changed.");
      if (!!context.projectRead !== !!session.worktree?.checkoutPending) throw new Error("The plugin checkout phase changed.");
      this.options.projects?.assertEnabledForSession(instance.authority.surface.extensionId, context.sessionId);
    };
    assertCurrent();
    const missing = instance.authority.runtime.network?.secrets?.some(secret => secret.source === "oauth") ? this.options.oauthCards?.missing(instance.authority.surface.extensionId) : undefined;
    if (context.projectRead) {
      if (missing) throw new Error("Connect the plugin before issuing a project query.");
      return this.#callProject(instance, name, args, context, signal, assertCurrent);
    }
    if (missing) {
      const callId = this.options.cards.registerCall(instance.authority.surface.extensionId, instance.authority.key, context.sessionId, null), scope = this.options.cards.cards.callInfoOf(callId)!;
      await this.options.oauthCards!.require(callId, scope, missing, assertCurrent); await this.options.cards.finalizeCall(callId);
      return { content: [{ type: "text", text: "Connect the plugin account using the host authorization card to continue this task." }], isError: false,
        structuredContent: { setup_required: true, joko_card_id: callId } };
    }
    const usage = this.#captureUsage(instance, context);
    const page = await this.#ensure(instance); assertCurrent();
    const callId = this.options.cards.registerCall(instance.authority.surface.extensionId, instance.authority.key, context.sessionId, null);
    const callAbort = new AbortController();
    const workerAbort = new AbortController();
    const callSignal = AbortSignal.any([callAbort.signal, instance.abort.signal, ...(signal ? [signal] : [])]);
    const assertCallCurrent = () => { callSignal.throwIfAborted(); assertCurrent(); };
    for (const id of instance.callGuards.keys()) if (!this.options.cards.cards.callInfoOf(id)) instance.callGuards.delete(id);
    instance.callGuards.set(callId, { signal: callSignal, workerSignal: workerAbort.signal, assertCurrent: assertCallCurrent,
      ...(context.inputQueueItem && { sourceInput: context.inputQueueItem }),
      actionAuthorities: new Set(), ...(usage ? { usage } : {}), ...(composer ? { composer } : {}) });
    instance.calls.add(callId);
    let rejectAbort: (reason?: unknown) => void = () => {};
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const cancel = () => {
      callAbort.abort();
      rejectAbort(new Error("Extension tool cancelled."));
      void page.evaluate(id => { (window as unknown as { __jokoRuntime: { cancel(id: string): void } }).__jokoRuntime.cancel(id); }, callId).catch(() => undefined);
    };
    signal?.addEventListener("abort", cancel, { once: true }); instance.abort.signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 30 * 60_000); timer.unref();
    let finalized = false;
    try {
      let preparedArgs = args;
      if (instance.authority.runtime.network && (args.dir !== undefined || args.save_dir !== undefined || args.dir_deposit !== undefined || args.save_deposit !== undefined)) {
        if (!this.options.workspaces) throw new Error("Extension file transfers are unavailable.");
        const scope = this.options.cards.cards.callInfoOf(callId)!;
        preparedArgs = await this.#files.prepare(scope, args, await captureExtensionFileWorkspace(this.options.store, this.options.workspaces, context, this.options.remoteFiles, callSignal, this.options.extraDirectories), assertCallCurrent);
        assertCallCurrent();
      }
      const value: unknown = await Promise.race([page.evaluate(async input => {
        return (window as unknown as { __jokoRuntime: { tool(value: unknown): Promise<unknown> } }).__jokoRuntime.tool(input);
      }, { name, arguments: preparedArgs, callId, sessionId: context.sessionId, ...(composer && { composerFile: true }),
        ...(statusDeviceId && { deviceId: statusDeviceId }),
        ...(usage ? { usageNonce: usage.nonce } : {}),
        ...(usage?.invocationId && { invocationId: usage.invocationId }),
        readOnly: this.options.store.findSessionRuntimePolicy(context.sessionId)?.policy === "review_read_only" }), cancelled]);
      assertCurrent(); validateExtensionEnvelope(value);
      if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as { ok?: unknown }).ok !== "boolean") throw new Error("Extension tool returned an invalid result.");
      const hasCard = await this.options.cards.finalizeCall(callId); finalized = true;
      const result = withExtensionCardToken(value as { ok: boolean; result?: unknown }, hasCard, callId);
      return { content: [{ type: "text", text: this.options.redact(JSON.stringify(result)) }], isError: !result.ok,
        ...(result.result && typeof result.result === "object" && !Array.isArray(result.result) ? { structuredContent: JSON.parse(this.options.redact(JSON.stringify(result.result))) as Record<string, unknown> } : {}) };
    } finally {
      clearTimeout(timer); signal?.removeEventListener("abort", cancel); instance.abort.signal.removeEventListener("abort", cancel);
      workerAbort.abort();
      const guard = instance.callGuards.get(callId);
      if (guard) { delete guard.usage; delete guard.composer; }
      instance.calls.delete(callId); if (!finalized) await this.options.cards.finalizeCall(callId);
    }
  }
  #captureUsage(instance: Instance, context: BridgeToolCallContext): { nonce: string; invocationId?: string; record: () => void } | undefined {
    const { store } = this.options;
    const { extensionId, packageName } = instance.authority.surface;
    const subject: ExtensionUsageSubject = { extensionId, packageName };
    try {
      if (store.getSession(context.sessionId).descriptor.remoteWorkspace || store.getTarget(context.targetId).descriptor.remoteWorkspace
        || store.findSessionRuntimePolicy(context.sessionId)?.policy === "review_read_only") return undefined;
      if (instance.authority.runtime.tasks && !context.projectRead) {
        const invocation = this.#taskInvocations.begin(instance.connectionId, subject);
        return { nonce: randomUUID(), invocationId: invocation.id, record: invocation.accept };
      }
      const generation = store.getExtensionUsageGeneration(subject);
      return { nonce: randomUUID(), record: () => store.recordExtensionUsage(subject, generation) };
    } catch {
      // The admitted tool retains its existing behavior if usage storage is unavailable.
      return undefined;
    }
  }
  async dispatch(scope: ExtensionCardScope, event: ExtensionCardAction, assertCurrent: () => void, connectionId = "", beforeDelivery?: () => void): Promise<void> {
    const instance = this.#instances.get(scope.extensionId);
    if (!instance || instance.authority.key !== scope.authorityKey) throw new Error("Extension source changed.");
    const callerCurrent = assertCurrent;
    assertCurrent = () => { callerCurrent(); this.options.projects?.assertEnabledForSession(scope.extensionId, scope.sessionId); };
    this.#assert(instance); assertCurrent();
    const page = await this.#ensure(instance); this.#assert(instance); assertCurrent();
    beforeDelivery?.();
    for (const id of instance.callGuards.keys()) if (!this.options.cards.cards.callInfoOf(id)) instance.callGuards.delete(id);
    const assertAction = () => { assertCurrent(); this.options.cards.assertAuthority(scope); };
    const sharesTool = instance.calls.has(event.spawnCallId);
    const tool = sharesTool ? instance.callGuards.get(event.spawnCallId) : undefined;
    if (sharesTool && tool?.actionAuthorities === undefined) throw new Error("The original extension tool is unavailable.");
    const assertDelivery = () => { assertAction(); tool?.assertCurrent(); };
    assertDelivery();
    const taskViewGesture = !event.change && !!connectionId && instance.authority.taskViewInstallation !== undefined;
    const agentAction = !event.change && instance.authority.runtime.agent === true;
    const token = taskViewGesture || agentAction ? randomUUID() : undefined;
    if (token && agentAction) {
      if (instance.tickets.size >= 64) throw new Error("Extension action capacity reached.");
      instance.tickets.set(token, { scope, assertCurrent: assertDelivery });
      const timer = setTimeout(() => instance.tickets.delete(token), 10 * 60_000); timer.unref();
    }
    if (token && taskViewGesture) {
      if (instance.taskViewGestures.size >= 64) throw new Error("Extension task-view gesture capacity reached.");
      instance.taskViewGestures.set(token, { connectionId, sourceSessionId: scope.sessionId, observedAt: event.ts, assertCurrent: assertDelivery });
      const timer = setTimeout(() => instance.taskViewGestures.delete(token), 3_000); timer.unref();
    }
    let timer: NodeJS.Timeout | undefined, timedOut = false;
    try {
      if (tool?.actionAuthorities !== undefined) tool.actionAuthorities.add(assertAction);
      else instance.callGuards.set(event.spawnCallId, { signal: instance.abort.signal, assertCurrent: assertAction });
      await Promise.race([page.evaluate(async payload => (window as unknown as { __jokoRuntime: { event(payload: unknown): Promise<void> } }).__jokoRuntime.event(payload),
        { ...event, sessionId: scope.sessionId, ...(token ? { userActionToken: token } : {}) }), new Promise<never>((_, reject) => {
          timer = setTimeout(() => { timedOut = true; this.#retire(instance); void this.#reconcile(); reject(new Error("Extension action timed out. Check the current card before retrying.")); }, 8000); timer.unref();
        })]);
      this.#assert(instance); assertDelivery();
    } catch (error) {
      if (token && !timedOut) { instance.tickets.delete(token); instance.taskViewGestures.delete(token); }
      throw error;
    }
    finally { clearTimeout(timer); tool?.actionAuthorities?.delete(assertAction); }
  }
  async deliverDeviceSync(extensionId: string, event: unknown, signal: AbortSignal, assertCaller: () => void): Promise<boolean> {
    const instance = this.#instances.get(extensionId); if (!instance || !instance.authority.runtime.deviceSync) return false;
    const current = () => { signal.throwIfAborted(); assertCaller(); this.#assert(instance); };
    current(); const page = await this.#ensure(instance); current();
    await page.evaluate(payload => (window as unknown as { __jokoRuntime: { event(payload: unknown): void } }).__jokoRuntime.event(payload), event);
    current(); return true;
  }

  publishSessionLifecycle(name: SessionSubscription, sessionId: string, assertCaller: () => void): void {
    try {
      const session = this.options.store.findSession(sessionId)?.descriptor;
      if (session === undefined) return;
      this.#publishSubscription("session", { type: "event", name, sessionId, backendId: session.backendId },
        session.targetId, session.binding.generation, assertCaller);
    } catch { /* Subscription delivery does not own the session operation. */ }
  }

  #hasSubscription(topic: ExtensionMessageTopic): boolean {
    return !this.#stopped && this.options.catalog.snapshot().entries.some(extension => extension.runtime?.subscribe?.topics.includes(topic));
  }

  #observeRun(event: PersistedEvent): void {
    if (event.payload.type !== "run_state" || event.runId === undefined || event.traceId === `run-usage:${event.runId}`) return;
    const { state } = event.payload;
    const started = state === "running";
    const ended = state === "completed" || state === "aborted" || state === "failed" || state === "dispatch_unknown";
    if (!started && !ended) return;
    const key = JSON.stringify([event.sessionId, event.generation, event.runId]);
    const observed = ended && this.#observedTurns.delete(key);
    const screenReply = state === "completed" && this.hasMessageHook("will-assistant-message", event.targetId);
    if (ended && !observed && !screenReply) return;
    if (started && (this.#observedTurns.has(key) || !this.#hasSubscription("turn") || this.#observedTurns.size >= 4_096)) return;
    const { store, subscriptionTarget } = this.options;
    if (subscriptionTarget?.(event.sessionId, BigInt(event.generation)) !== event.targetId) return;
    const run = store.findRun(event.runId)?.descriptor;
    if (run?.source !== "user" || run.parentRunId !== undefined) return;
    const source = this.options.subscriptionRun?.(event.sessionId, run.id);
    if (source === undefined) return;
    const { modelId, assertCurrent } = source;
    if (screenReply) void this.#presentAssistantReply(event.sessionId, run.id, event.generation, assertCurrent).catch(() => undefined);
    if (!started && !observed) return;
    if (started) this.#observedTurns.add(key);
    const usage = ended ? run.usage : undefined;
    this.#publishSubscription("turn", {
      type: "event", name: started ? "did-turn-start" : "did-turn-end", sessionId: event.sessionId, backendId: event.backendId, runId: run.id,
      ...(modelId === undefined ? {} : { modelId }),
      ...(ended ? { state, ...(run.startedAt === undefined ? {} : { durationMs: Math.max(0, (run.endedAt ?? event.emittedAt) - run.startedAt) }) } : {}),
      ...(usage?.tokensComplete === true ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {})
    }, event.targetId, event.generation, assertCurrent);
  }

  async #presentAssistantReply(sessionId: string, runId: string, generation: number, assertRun: () => void): Promise<void> {
    const { store } = this.options;
    const completion = store.findCompletedAssistantReply(runId);
    if (completion?.payload.type !== "message_complete" || completion.sessionId !== sessionId
      || completion.generation !== generation || this.#assistantHooks.size >= 128 || this.#assistantHooks.has(completion.id)) return;
    const text = completion.payload.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("\n\n");
    const assertCurrent = () => {
      assertRun();
      if (this.#stopped || store.findCompletedAssistantReply(runId)?.id !== completion.id) {
        throw new Error("The original assistant completion changed.");
      }
    };
    this.#assistantHooks.add(completion.id);
    try {
      const verdict = await this.screenMessage({ type: "will-assistant-message", sessionId, text, assertCurrent });
      if (verdict.action !== "rewrite" && verdict.action !== "render") return;
      store.recordAssistantMessagePresentation({ completionEventId: completion.id, text: verdict.text,
        assertCurrent: () => { assertCurrent(); verdict.assertAuthorized(); },
        ...(verdict.action === "render" ? { card: {
          id: `assistant-presentation:${completion.id}`, sessionId, extensionId: verdict.extensionId, extensionName: verdict.extensionName,
          toolUseId: "", html: verdict.html, text: verdict.text, height: verdict.height, updatedAt: Date.now()
        } } : {}) });
    } finally {
      this.#assistantHooks.delete(completion.id);
    }
  }

  #publishSubscription(topic: ExtensionMessageTopic, event: SubscriptionEvent, targetId: string, generation: number, assertCaller: () => void): void {
    const archived = event.name === "did-session-archived";
    if (this.#stopped || this.options.subscriptionTarget?.(event.sessionId, BigInt(generation), archived) !== targetId) return;
    for (const extension of this.options.catalog.snapshot().entries) {
      if (!extension.runtime?.subscribe?.topics.includes(topic)) continue;
      let authority: Authority;
      try { authority = this.#capture(extension.id); } catch { continue; }
      const assertCurrent = () => {
        assertCaller();
        if (this.#stopped || this.#capture(extension.id).key !== authority.key
          || this.options.subscriptionTarget?.(event.sessionId, BigInt(generation), archived) !== targetId
          || this.options.projects?.enabledForTarget(extension.id, targetId) === false) {
          throw new Error("The subscribed task changed.");
        }
      };
      try { assertCurrent(); } catch { continue; }
      const instance = this.#currentInstance(authority);
      const queue = instance?.subscriptions ?? this.#queueBeforeRuntimeStarts(authority);
      if (queue === undefined) continue;
      if (queue.items.length === 100) {
        queue.items.shift();
        queue.dropped++;
      }
      queue.items.push({ event, assertCurrent });
      if (instance && !instance.publishingSubscriptions) void this.#drainSubscriptions(instance);
    }
  }

  #queueBeforeRuntimeStarts(authority: Authority): SubscriptionQueue | undefined {
    const id = authority.surface.extensionId;
    const queueing = this.#pendingSubscriptions.get(id);
    if (queueing?.authorityKey === authority.key) return queueing.queue;
    if (queueing === undefined && this.#pendingSubscriptions.size >= 64) return;
    const pending = { authorityKey: authority.key, queue: { items: [], dropped: 0 } };
    this.#pendingSubscriptions.set(id, pending);
    void this.#reconcile().then(() => {
      if (this.#pendingSubscriptions.get(id) === pending) this.#pendingSubscriptions.delete(id);
    });
    return pending.queue;
  }

  async #drainSubscriptions(instance: Instance): Promise<void> {
    instance.publishingSubscriptions = true;
    const queue = instance.subscriptions;
    try {
      for (let item = queue.items.shift(); instance.current && item !== undefined; item = queue.items.shift()) {
        try {
          item.assertCurrent();
          const page = await this.#ensure(instance);
          this.#assert(instance);
          item.assertCurrent();
          const dropped = queue.dropped;
          await page.evaluate(payload => (window as unknown as { __jokoRuntime: { event(payload: unknown): void } }).__jokoRuntime.event(payload),
            dropped > 0 ? { ...item.event, dropped } : item.event);
          queue.dropped -= dropped;
        } catch { /* The transient observer does not own the turn or session. */ }
      }
    } finally {
      instance.publishingSubscriptions = false;
    }
  }

  hasMessageHook(type: ExtensionMessageHook, targetId: string): boolean {
    return this.#messageHookAuthorities(type, targetId).length > 0;
  }

  #messageHookAuthorities(type: ExtensionMessageHook | "will-search-memory", targetId: string): Authority[] {
    if (this.#stopped) return [];
    const authorities: Authority[] = [];
    for (const extension of this.options.catalog.snapshot().entries) {
      if (!extension.runtime?.subscribe?.hooks.includes(type)) continue;
      try {
        const authority = this.#capture(extension.id);
        if (this.options.projects?.enabledForTarget(extension.id, targetId) === false) continue;
        if ((this.#currentInstance(authority)?.messageHookFailures ?? 0) < 3) authorities.push(authority);
      } catch { /* The installation or project has no current executable authority. */ }
    }
    return authorities;
  }

  #currentInstance(authority: Authority): Instance | undefined {
    const instance = this.#instances.get(authority.surface.extensionId);
    return instance?.current && instance.authority.key === authority.key ? instance : undefined;
  }

  async #prepareMessageHook(authority: Authority, deadline: AbortSignal): Promise<Instance | undefined> {
    const installed = this.#currentInstance(authority);
    if (installed !== undefined || deadline.aborted) return installed;
    let stopWaiting: () => void = () => {};
    const expired = new Promise<void>(resolve => { stopWaiting = resolve; });
    deadline.addEventListener("abort", stopWaiting, { once: true });
    try {
      // A Backend refresh can retire the old sandbox before the next periodic reconciliation.
      await Promise.race([this.#reconcile(), expired]);
      return deadline.aborted ? undefined : this.#currentInstance(authority);
    } finally {
      deadline.removeEventListener("abort", stopWaiting);
    }
  }

  async #invokeHook(instance: Instance, deadline: AbortSignal, guard: () => void, input: Readonly<Record<string, unknown>>,
    channel: "message" | "liveScreen" | "hostUi" = "message") {
    let page: Page | undefined;
    const callId = randomUUID();
    const signal = AbortSignal.any([deadline, instance.abort.signal]);
    signal.throwIfAborted();
    if (channel === "message") instance.messageHooksPending++;
    let rejectWait: () => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      rejectWait = () => reject(new Error("The original extension request expired."));
      signal.addEventListener("abort", rejectWait, { once: true });
    });
    try {
      return await Promise.race([interrupted, (async () => {
        page = await this.#ensure(instance);
        guard();
        signal.throwIfAborted();
        return page.evaluate(({ channel, payload }) => (window as unknown as {
          __jokoRuntime: Record<"message" | "liveScreen" | "hostUi", (input: unknown) => Promise<unknown>>;
        }).__jokoRuntime[channel](payload), { channel, payload: { callId, ...input } });
      })()]);
    } finally {
      signal.removeEventListener("abort", rejectWait);
      if (channel === "message") instance.messageHooksPending--;
      if (signal.aborted) void page?.evaluate(id => (window as unknown as { __jokoRuntime: { cancel(id: string): void } })
        .__jokoRuntime.cancel(id), callId).catch(() => undefined);
    }
  }

  async screenMessage(input: { readonly type: ExtensionMessageHook; readonly sessionId: string; readonly text: string;
    readonly assertCurrent: () => void }): Promise<ExtensionMessageVerdict> {
    input.assertCurrent();
    const text = this.options.redact(input.text);
    if (text !== input.text || !text.trim()) return { action: "allow" };
    const targetId = this.options.store.getSession(input.sessionId).descriptor.targetId;
    const installations = this.#messageHookAuthorities(input.type, targetId).sort((left, right) =>
      left.approvedAt - right.approvedAt || left.surface.extensionId.localeCompare(right.surface.extensionId, "en"));
    let currentText = text;
    let rendered: Omit<Extract<ExtensionMessageVerdict, { action: "render" }>, "text" | "assertAuthorized"> | undefined;
    let renderAuthority: (() => void) | undefined;
    const rewrites: (() => void)[] = [];
    for (const authority of installations) {
      input.assertCurrent();
      const deadline = AbortSignal.timeout(input.type === "will-user-message" ? 3_000 : 5 * 60_000);
      const instance = await this.#prepareMessageHook(authority, deadline);
      if (instance === undefined || deadline.aborted || instance.messageHookFailures >= 3 || instance.messageHooksPending >= 8) continue;
      const guard = () => {
        this.#assert(instance);
        this.options.projects?.assertEnabledForSession(instance.authority.surface.extensionId, input.sessionId);
      };
      try { guard(); } catch { continue; }
      try {
        const value = await this.#invokeHook(instance, deadline, () => { guard(); input.assertCurrent(); },
          { type: input.type, sessionId: input.sessionId, text: currentText });
        guard();
        input.assertCurrent();
        const verdict = value !== null && typeof value === "object" && !Array.isArray(value)
          ? value as Readonly<Record<string, unknown>> : undefined;
        if (verdict === undefined) continue;
        instance.messageHookFailures = 0;
        if (input.type === "will-user-message" && verdict["action"] === "block") {
          const reason = typeof verdict["reason"] === "string" ? this.options.redact(verdict["reason"].slice(0, 512)).trim() : "";
          return { action: "block", extensionName: instance.authority.name, ...(reason === "" ? {} : { reason }) };
        }
        const updated = typeof verdict["text"] === "string" ? verdict["text"].slice(0, 16_000) : "";
        if (verdict["action"] === "rewrite" && updated.trim() && updated !== currentText && this.options.redact(updated) === updated) {
          currentText = updated;
          rewrites.push(guard);
        } else if (verdict["action"] === "render" && input.type === "will-assistant-message" && typeof verdict["html"] === "string") {
          const safe = sanitizeExtensionCardHtml(verdict["html"]);
          if (safe.ok && this.options.redact(safe.html) === safe.html) {
            const height = typeof verdict["height"] === "number" && Number.isFinite(verdict["height"])
              ? Math.round(verdict["height"]) : EXTENSION_CARD_HEIGHT_DEFAULT;
            rendered = { action: "render", extensionId: instance.authority.surface.extensionId, extensionName: instance.authority.name,
              html: safe.html, height: Math.min(EXTENSION_CARD_HEIGHT_MAX, Math.max(EXTENSION_CARD_HEIGHT_MIN, height)) };
            renderAuthority = guard;
          }
        }
      } catch {
        input.assertCurrent();
        try { guard(); } catch { continue; }
        instance.messageHookFailures++;
        if (instance.messageHookFailures === 3) this.#notifyMessageHookDisabled(instance, input.sessionId);
      }
    }
    input.assertCurrent();
    const assertAuthorized = () => {
      for (const guard of rewrites) guard();
      renderAuthority?.();
    };
    try { assertAuthorized(); } catch { return { action: "allow" }; }
    if (rendered !== undefined) return { ...rendered, text: currentText.slice(0, 16_000), assertAuthorized };
    return currentText === text ? { action: "allow" } : { action: "rewrite", text: currentText, assertAuthorized };
  }

  #notifyMessageHookDisabled(instance: Instance, sessionId: string): void {
    try {
      const session = this.options.store.getSession(sessionId).descriptor;
      const name = this.options.redact(instance.authority.name);
      this.options.store.appendEvent({ backendId: session.backendId, targetId: session.targetId, sessionId,
        generation: session.binding.generation, traceId: "extension-message-hook-disabled",
        payload: { type: "extension_ui_effect", effect: "notification", notificationKind: "warning",
          text: this.#contextLocale() === "zh-CN" ? `插件「${name}」连续三次未能处理消息。重新启用插件后可恢复。`
            : `The ${name} extension failed to process three successive messages. Enable the extension again to resume.` } });
    } catch { /* The original message can still proceed. */ }
  }
  notifyDeclaredSettings(extensionId: string, assertCurrent: () => void): void {
    const instance = this.#instances.get(extensionId);
    if (!instance?.page || instance.page.isClosed() || instance.projectRead) return;
    this.#assert(instance);
    assertCurrent();
    this.#postHostEvent(instance.page, "settings-changed");
  }
  notifyRoutingChanged(authority: ExtensionMainViewAuthority, assertCaller: () => void): void {
    const instance = this.#instances.get(authority.extensionId);
    if (!instance?.page || instance.page.isClosed()) return;
    const installed = instance.authority.surface;
    if (installed.resourceId !== authority.resourceId || installed.resourceRevision !== authority.resourceRevision
      || installed.discoveredRevision !== authority.discoveredRevision || installed.backendId !== authority.backendId
      || installed.backendGeneration !== authority.backendGeneration
      || installed.packageName !== authority.packageName || installed.packageVersion !== authority.packageVersion
      || installed.extensionEntry !== authority.extensionEntry) return;
    assertCaller();
    if (this.#assert(instance).surface.backendRevision !== authority.backendRevision) return;
    this.#postHostEvent(instance.page, "settings-changed");
  }
  #postHostEvent(
    page: Page,
    type: "settings-changed" | "host-context-changed" | "ui-consumers",
    payload?: Readonly<Record<string, unknown>>
  ): void {
    const event = payload === undefined ? { type } : { type, ...payload };
    void page.evaluate(nextEvent => {
      const runtime = (window as unknown as { __jokoRuntime: { event(event: Record<string, unknown>): void } }).__jokoRuntime;
      runtime.event(nextEvent);
    }, event).catch(() => undefined);
  }
  async #close(instance: Instance): Promise<void> {
    if (!instance.projectRead) {
      this.#files.retire(instance.authority.key);
      this.#network?.retire(instance.authority.key);
    }
    instance.callGuards.clear();
    const context = instance.context, surface = instance.surface;
    instance.context = undefined; instance.page = undefined; instance.surface = undefined;
    await context?.close().catch(() => undefined);
    if (surface) await this.options.surfaces.closeSurface(surface.id, instance.connectionId).catch(() => undefined);
  }
  async stop(): Promise<void> {
    this.#stopped = true; clearInterval(this.#timer); this.#unsubscribe?.();
    this.#stopSubscriptionEvents?.(); this.#observedTurns.clear();
    this.#pendingSubscriptions.clear();
    this.options.deviceSync?.setActive(false);
    for (const instance of this.#instances.values()) this.#retire(instance);
    for (const instance of this.#projectInstances) this.#retire(instance);
    await this.#tail;
    await this.options.tasks?.drain();
    await this.options.targets?.drain();
    try { await this.options.nodeWorkers?.drain(); }
    finally {
      await Promise.all([...this.#instances.values(), ...this.#projectInstances].map(instance => this.#close(instance)));
      this.#instances.clear(); this.#projectInstances.clear();
      await this.#browser?.close().catch(() => undefined); this.#browser = undefined;
    }
  }
}

export function validateExtensionRuntimeRequest(value: unknown): void {
  const request = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const taskAttachments = request?.kind === "send" && request.type === "tasks-request"
    && (Array.isArray(request.attachments) || Array.isArray(request.contextAttachments));
  const targetImages = request?.kind === "send" && request.type === "targets-request" && Array.isArray(request.attachments);
  validateExtensionEnvelope(value, taskAttachments ? Math.ceil(extensionTaskAttachmentLimits.maxBytes / 3) * 4 + 512 * 1024
    : targetImages ? Math.ceil(20 * 1024 * 1024 / 3) * 4 + 128 * 1024 : 4 * 1024 * 1024);
}

export function validateExtensionEnvelope(value: unknown, maximumBytes = 4 * 1024 * 1024): void {
  let nodes = 65_536, bytes = maximumBytes; const ancestors = new Set<object>();
  const spend = (amount: number) => { bytes -= amount; if (bytes < 0) throw new Error("Extension message exceeds its limit."); };
  const walk = (item: unknown, depth: number): void => {
    if (--nodes < 0 || depth > 32) throw new Error("Extension message is invalid.");
    if (item === null || typeof item === "boolean") { spend(5); return; }
    if (typeof item === "string") { if (item.length > bytes) throw new Error("Extension message exceeds its limit."); spend(Buffer.byteLength(JSON.stringify(item))); return; }
    if (typeof item === "number" && Number.isFinite(item)) { spend(String(item).length); return; }
    if (!item || typeof item !== "object" || ancestors.has(item)) throw new Error("Extension message is invalid.");
    if (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw new Error("Extension message is invalid.");
    ancestors.add(item); spend(2);
    for (const [key, child] of Object.entries(item)) { spend(Buffer.byteLength(JSON.stringify(key)) + 2); walk(child, depth + 1); }
    ancestors.delete(item);
  };
  walk(value, 0);
}
