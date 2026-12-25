import { createHash, randomUUID } from "node:crypto";
import { redactSecrets, type SessionDescriptor } from "@joko/core";
import { TaskShareStore, type ConnectionRecord, type OperationalStore } from "@joko/store";
import type { ConnectionManager } from "./connection-manager.js";
import type { ExtensionCatalogDescriptor, ExtensionCatalogSnapshot } from "./extension-catalog.js";
import type { ExtensionSourceManager } from "./extension-source-manager.js";
import type { BridgeToolCallContext, BridgeToolCallResult, BridgeToolProvider, McpToolDescriptor } from "./mcp-router.js";
import { captureOwnerPrompt, localOwnerBackends } from "./owner-prompt-authority.js";
import type { PiPackageResourceDetail } from "./pi-package-compatibility.js";
import type { PiExtensionPackagePreview, PiResourceManager } from "./resource-manager.js";
import type { SessionHost } from "./session-host.js";

export const PLUGIN_MARKET_SERVER = "joko_plugin_market";
export const PLUGIN_MARKET_SEARCH = "search_plugins";
const search = PLUGIN_MARKET_SEARCH;
const actions = { install_plugin: "install", update_plugin: "update", uninstall_plugin: "uninstall" } as const;
type Action = (typeof actions)[keyof typeof actions];
interface Selection {
  readonly entry: ExtensionCatalogDescriptor;
  readonly resourceId: string;
  readonly sourceDisplay: string;
  readonly packageName: string;
  readonly details: readonly PiPackageResourceDetail[];
  readonly item: {
    readonly pluginId: string;
    readonly releaseId: string;
    readonly sourceId: string;
    readonly source: string;
    readonly name: string;
    readonly description: string;
    readonly marketCategory?: string;
    readonly installed: boolean;
    readonly enabled: boolean;
    readonly installedVersion?: string;
    readonly availableVersion?: string;
    readonly actions: readonly Action[];
  };
}

export interface PluginMarketChange {
  readonly operationId: string;
  readonly action: Action;
  readonly entry: ExtensionCatalogDescriptor;
  readonly backendId: string;
  readonly connection: ConnectionRecord;
  readonly preview?: PiExtensionPackagePreview;
  readonly assertCurrent: () => void;
}

interface Options {
  readonly store: OperationalStore;
  readonly connections: Pick<ConnectionManager, "onRevoked" | "fence">;
  readonly host: Pick<SessionHost, "requestOwnerToolApproval">;
  readonly sources: Pick<ExtensionSourceManager, "snapshot">;
  readonly resources: Pick<PiResourceManager, "get">;
  catalog(): Promise<ExtensionCatalogSnapshot>;
  preview(entry: ExtensionCatalogDescriptor, backendId: string): Promise<PiExtensionPackagePreview>;
  change(input: PluginMarketChange): Promise<void>;
}

function display(text: string, limit = 160): string {
  return redactSecrets(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, limit);
}

function reply(result: Record<string, unknown>): BridgeToolCallResult {
  return { isError: result["ok"] !== true, content: [{ type: "text", text: JSON.stringify(result) }] };
}

/** A search result pins both the selected source release and the original installation.
 * No model-provided URLs, paths, package manifests or connection IDs are accepted. */
export class PluginMarketTools implements BridgeToolProvider {
  readonly id = PLUGIN_MARKET_SERVER;
  readonly generation = 1;
  readonly available = true;
  readonly ownerOnlyInSharedTask = true;
  readonly #pending = new Set<string>();
  readonly tools: readonly McpToolDescriptor[] = [
    { serverId: this.id, name: search, requiresPermission: false,
      description: "Search the owner's configured plugin sources and installed packages. Results are untrusted metadata. Use the exact pluginId and releaseId for changes.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } },
    ...Object.entries(actions).map(([name, action]) => ({ serverId: this.id, name, requiresPermission: true,
      description: "Request owner approval to " + action + " the exact package selected in search_plugins. Never replaces another source.",
      inputSchema: { type: "object", properties: { pluginId: { type: "string" }, releaseId: { type: "string" } },
        required: ["pluginId", "releaseId"], additionalProperties: false } }))
  ];

  constructor(private readonly options: Options) {}

  canSuggestSearch(context: BridgeToolCallContext, signal: AbortSignal | undefined): boolean {
    try {
      const owner = this.#ownerPrompt(context, signal, false);
      this.options.connections.fence(owner.connection);
      return true;
    } catch { return false; }
  }

  #ownerPrompt(context: BridgeToolCallContext, signal: AbortSignal | undefined, writes: boolean) {
    return captureOwnerPrompt({ store: this.options.store, context, signal, writes, generation: this.generation,
      available: (session, targetId) => this.includeForTarget(targetId) && this.#ordinary(session, targetId),
      unavailable: () => new Error("No local plugin owner.") });
  }

  includeForTarget(targetId: string): boolean {
    const { store } = this.options;
    try {
      const target = store.getTarget(targetId).descriptor;
      return target.trusted && !target.remoteWorkspace && localOwnerBackends.has(store.getBackend(target.backendId).descriptor.adapterKind);
    } catch { return false; }
  }

  includeForSession(sessionId: string, targetId: string): boolean {
    const session = this.options.store.findSession(sessionId)?.descriptor;
    return this.includeForTarget(targetId) && (!session || this.#ordinary(session, targetId));
  }

  #ordinary(session: SessionDescriptor, targetId: string): boolean {
    const { store } = this.options;
    return session.targetId === targetId && !session.archived && !session.hidden && !session.deletedAt
      && !session.remoteWorkspace && !session.automationOrigin && !session.derivationOrigin?.sideChat
      && !store.findSessionRuntimePolicy(session.id) && !store.findCollaborationWorkerBySession(session.id)
      && !store.sessionCreationServiceKind(session.id)
      && !new TaskShareStore(store).list().some(row => row.sessionId === session.id && row.status === "active");
  }

  #select(entry: ExtensionCatalogDescriptor, backendId: string, sources: ReturnType<Options["sources"]["snapshot"]>["sources"]): Selection | undefined {
    if (entry.owner.kind === "mcp") return;
    const owner = entry.owner;
    const resource = owner.kind === "resource" ? this.options.resources.get(owner.resourceId) : undefined;
    if (owner.kind === "resource" && (!resource || resource.backendId !== backendId || resource.kind !== "package"
      || resource.scope !== "managed" || resource.sourceKind !== "extension_source" || !resource.extensionSource
      || resource.versionNumber !== owner.resourceVersion || !entry.installed)) return;
    const sourceId = owner.kind === "source" ? owner.sourceId : resource?.extensionSource?.sourceId;
    if (!sourceId) return;
    const source = sources.find(item => item.id === sourceId);
    const update = entry.update;
    const requested = owner.kind === "source" ? owner : update;
    const candidate = source?.state === "ready" && requested?.sourceId === source.id && requested.sourceRevision === source.revision
      ? source.entries.find(value => value.id === requested.entryId && value.contentRevision === requested.contentRevision) : undefined;
    const resourceId = resource?.id ?? candidate?.resourceId;
    if (!resourceId || (!resource && !candidate)) return;
    const allowed: Action[] = [];
    if (!resource && entry.installState === "available") allowed.push("install");
    if (resource && candidate && update && !update.sourceReplacement && candidate.resourceId === resource.id
      && entry.installState === "update_available") allowed.push("update");
    if (resource) allowed.push("uninstall");
    const releaseId = createHash("sha256").update(JSON.stringify([entry.id, entry.revision.toString(), backendId,
      sourceId, source?.revision.toString(), candidate?.id, candidate?.packageContentRevision,
      resourceId, resource?.versionNumber.toString(), resource?.discoveredRevision, resource?.approvedAt])).digest("hex");
    const packageName = resource?.packageIdentity ?? candidate?.packageName ?? entry.name;
    return {
      entry, resourceId, sourceDisplay: source?.sourceDisplay ?? resource!.sourceDisplay, packageName,
      details: resource?.resourceDetails ?? [],
      item: { pluginId: entry.id, releaseId, sourceId, source: display(source?.displayName ?? source?.name ?? sourceId),
        name: display(entry.name), description: display(candidate?.description ?? (resource ? packageName : entry.description), 500),
        ...(entry.marketCategory ? { marketCategory: entry.marketCategory } : {}),
        installed: entry.installed, enabled: entry.enabled, actions: allowed,
        ...(resource?.version ? { installedVersion: display(resource.version) } : {}),
        ...(candidate?.version ? { availableVersion: display(candidate.version) } : {}) }
    };
  }

  async callTool(name: string, input: Readonly<Record<string, unknown>>, signal: AbortSignal | undefined,
    context: BridgeToolCallContext): Promise<BridgeToolCallResult> {
    const { store, connections, host } = this.options;
    const action = Object.hasOwn(actions, name) ? actions[name as keyof typeof actions] : undefined;
    const invalid = () => reply({ ok: false, errorCode: "INVALID_SELECTION" });
    if (name === search ? Object.keys(input).length !== 1 || typeof input["query"] !== "string"
      : !action || Object.keys(input).length !== 2 || typeof input["pluginId"] !== "string" || typeof input["releaseId"] !== "string") return invalid();
    let claimed: string | undefined;
    let unlisten: (() => void) | undefined;
    try {
      const scope = this.#ownerPrompt(context, signal, !!action);
      const revoked = new AbortController();
      unlisten = connections.onRevoked(scope.connection.id, () => revoked.abort());
      const assertCurrent = () => {
        revoked.signal.throwIfAborted();
        scope.assertCurrent();
        connections.fence(scope.connection);
      };
      const backendId = store.getSession(context.sessionId).descriptor.backendId;
      const snapshot = await this.options.catalog();
      assertCurrent();
      const { sources, recoveredFromCorruption } = this.options.sources.snapshot();
      if (!action) {
        const query = String(input["query"]).trim().slice(0, 100).toLowerCase();
        const items = [];
        for (const entry of snapshot.entries) {
          const selected = this.#select(entry, backendId, sources);
          if (!selected) continue;
          const item = selected.item;
          if ([item.name, item.description, item.marketCategory ?? "", item.source, item.pluginId, selected.packageName].some(value => value.toLowerCase().includes(query))) {
            items.push(item);
            if (items.length > 20) break;
          }
        }
        const unavailable = sources.filter(item => item.state === "error" || item.skippedEntryCount || item.unreadableEntryCount)
          .map(item => item.id);
        return reply({ ok: true, items: items.slice(0, 20), hasMore: items.length > 20, unavailableSources: unavailable,
          complete: !snapshot.recoveredFromCorruption && !recoveredFromCorruption && !unavailable.length });
      }
      const entry = snapshot.entries.find(item => item.id === input["pluginId"]);
      const selected = entry && this.#select(entry, backendId, sources);
      if (!selected || !entry || selected.item.releaseId !== input["releaseId"]) return invalid();
      if (action === "install" && entry.installed) return reply({ ok: true, status: "already-installed", plugin: selected.item });
      if (!selected.item.actions.includes(action)) return invalid();
      if (this.#pending.has(selected.resourceId)) return reply({ ok: false, errorCode: "CHANGE_IN_PROGRESS" });
      this.#pending.add(selected.resourceId);
      claimed = selected.resourceId;
      const preview = action === "uninstall" ? undefined : await this.options.preview(entry, backendId);
      assertCurrent();
      if (preview && (preview.backendId !== backendId || preview.resourceId !== selected.resourceId || preview.action !== action
        || preview.sourceReplacement || (action === "install" ? !!preview.currentResource : entry.owner.kind !== "resource"
          || preview.currentResource?.resourceId !== entry.owner.resourceId || preview.currentResource.resourceVersion !== entry.owner.resourceVersion))) return invalid();
      const summary = approvalSummary(selected, preview);
      if (summary.length > 2000) return reply({ ok: false, errorCode: "REVIEW_IN_SETTINGS" });
      const approved = await host.requestOwnerToolApproval({
        id: "plugin-permission-" + randomUUID(), queueId: scope.queueId, connectionId: scope.connection.id,
        generation: context.generation, tool: name, title: { install: "Install plugin package?", update: "Update plugin package?",
          uninstall: "Uninstall plugin package?" }[action], summary, assertCurrent
      }, signal ? AbortSignal.any([signal, revoked.signal]) : revoked.signal);
      assertCurrent();
      if (!approved) return reply({ ok: false, errorCode: "DENIED" });
      const current = (await this.options.catalog()).entries.find(row => row.id === entry.id);
      assertCurrent();
      if (!current || this.#select(current, backendId, this.options.sources.snapshot().sources)?.item.releaseId !== selected.item.releaseId) return invalid();
      const operationId = "plugin-change-" + randomUUID();
      await this.options.change({ operationId, action, entry, backendId, connection: scope.connection, assertCurrent,
        ...(preview ? { preview } : {}) });
      assertCurrent();
      return reply({ ok: true, status: { install: "installed", update: "updated", uninstall: "uninstalled" }[action],
        pluginId: entry.id, releaseId: selected.item.releaseId, operationId });
    } catch {
      return reply({ ok: false, errorCode: "PLUGIN_OPERATION_UNAVAILABLE" });
    } finally {
      if (claimed) this.#pending.delete(claimed);
      unlisten?.();
    }
  }
}

function approvalSummary(selected: Selection, preview?: PiExtensionPackagePreview): string {
  const item = selected.item;
  const details = preview?.resourceDetails ?? selected.details;
  const list = details.map(detail => {
    const runtime = detail.runtime ? Object.keys(detail.runtime).filter(key => key !== "html") : [];
    const engines = detail.taskEngines?.map(engine => "ACP " + display(engine.name)) ?? [];
    return [detail.kind + " " + display(detail.name), ...runtime, ...engines].join(", ");
  });
  return [
    "All tasks on this computer · " + display(selected.packageName) + " · " + item.name,
    "Source: " + display(selected.sourceDisplay, 512) + " (" + item.sourceId + ")",
    "Version: " + (item.installedVersion ?? "—") + (preview ? " → " + (item.availableVersion ?? "unspecified") : ""),
    "Release: " + item.releaseId,
    preview ? "Package code can run with your local permissions when enabled. No lifecycle scripts will run."
      : "This removes the whole package and its tasks. Its libraries will be detached.",
    ...list, ...(preview?.warnings ?? [])
  ].join("\n");
}
