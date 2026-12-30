import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ProviderFastPoliciesSchema, type ProviderFastPolicy } from "@joko/contracts";
import type { BackendDescriptor, BackendProviderDescriptor, ProviderModel } from "@joko/core";
import type { OperationalStore, ProviderGroupStore } from "@joko/store";
import type { ProviderCatalogManager } from "./credential-manager.js";

type Choice = Pick<ProviderFastPolicy, "providerId" | "backendId" | "allowFast">;
type ReadStore = Pick<OperationalStore, "findSetting">;
type GroupPolicies = Pick<ProviderGroupStore, "snapshot" | "binding" | "store">;
type Speed = boolean | "ultrafast";
const key = "settings.provider_fast_policy";
export function providerFastPolicyRevision(store: ReadStore) {
  return store.findSetting("service", "orchestrator", key)?.revision ?? 0n;
}
const limit = 4096;
const identity = (item: Pick<Choice, "providerId" | "backendId">) => JSON.stringify([item.backendId, item.providerId]);

const piSubscriptions = new Set(["openai", "openai-codex", "anthropic"]);

/** Pi's native authentication belongs to the service. Publish only public
 * metadata for active routes from this Backend's current model generation. */
export function withPiSubscriptionAccess(backend: BackendDescriptor, catalog: ProviderCatalogManager): BackendDescriptor {
  if (backend.adapterKind !== "pi" || backend.id !== catalog.nativeAuthenticationBackendId) return backend;
  const extra: BackendProviderDescriptor[] = [];
  for (const account of catalog.list(backend.id)) {
    const providerId = account.provider.id;
    if (!piSubscriptions.has(providerId) || !account.enabled || account.authenticationState !== "authenticated"
      || (account.kind !== "subscription" && account.kind !== "oauth") || catalog.hasManagedProvider(backend.id, providerId)
      || backend.providers?.some(row => row.providerId === providerId)) continue;
    const model = backend.models.find(row => row.providerId === providerId);
    if (!model) continue;
    extra.push({ providerId, displayName: account.displayName, api: model.api,
      accessKind: account.kind, accessProduct: providerId === "anthropic" ? "Claude" : "ChatGPT",
      authenticationState: account.authenticationState, loginMethods: account.loginMethods ?? [],
      supportsLogin: account.supportsLogin, supportsLogout: account.supportsLogout,
      supportsRefresh: account.supportsRefresh, supportsModelRefresh: account.supportsModelRefresh === true });
  }
  return extra.length ? { ...backend, providers: [...(backend.providers ?? []), ...extra] } : backend;
}

export function supportsSubscriptionFastPolicy(backend: BackendDescriptor, providerId: string): boolean {
  const provider = backend.providers?.find(candidate => candidate.providerId === providerId);
  if (!provider || provider.accessKind !== "subscription" && provider.accessKind !== "oauth") return false;
  return provider.accessProduct === "ChatGPT" || provider.accessProduct === "Claude"
    || backend.adapterKind === "codex" && provider.api === "openai-responses"
    || ["claude-code", "claude-agent-sdk-stdio"].includes(backend.adapterKind) && provider.api === "anthropic-messages"
    || backend.adapterKind === "pi" && piSubscriptions.has(providerId);
}

function choices(store: ReadStore) {
  const settings = store.findSetting<unknown>("service", "orchestrator", key);
  const values = new Map<string, Choice>();
  if (!settings) return values;
  const rows = settings.value;
  const invalid = () => new ConnectError("The original subscription Fast preferences are unreadable.", Code.FailedPrecondition);
  if (!Array.isArray(rows) || rows.length > limit) throw invalid();
  for (const row of rows) {
    if (!row || typeof row.backendId !== "string" || !row.backendId || typeof row.providerId !== "string" || !row.providerId
      || typeof row.allowFast !== "boolean" || values.has(identity(row))) throw invalid();
    values.set(identity(row), { backendId: row.backendId, providerId: row.providerId, allowFast: row.allowFast });
  }
  return values;
}

export function subscriptionFastAllowed(store: ReadStore, backend: BackendDescriptor, providerId: string, groups?: GroupPolicies, sessionId?: string): boolean {
  const key = { backendId: backend.id, providerId };
  try {
    // The logical group and its chosen execution account can be on different computers.
    // Only the bound route inherits its owner's switch. Other tasks keep their own policy.
    const binding = sessionId === undefined ? undefined : groups?.binding(sessionId);
    const group = binding?.backendId === backend.id && binding.providerId === providerId ? binding.group : key;
    const snapshot = groups?.snapshot(group);
    if (groups && snapshot?.config?.allowFast === false) {
      // Only the owner can determine eligibility for a remote group. For
      // local groups the original account may have switched to an API key.
      if (snapshot.ownerNodeId) return false;
      const owner = group.backendId === backend.id ? backend : groups.store.getBackend(group.backendId).descriptor;
      if (!owner.providers?.some(row => row.providerId === group.providerId && row.accessKind)
        || supportsSubscriptionFastPolicy(owner, group.providerId)) return false;
    }
    return !supportsSubscriptionFastPolicy(backend, providerId) || choices(store).get(identity(key))?.allowFast !== false;
  }
  catch { return false; }
}

export function subscriptionSpeedCatalog(store: ReadStore, backend: BackendDescriptor, models: readonly ProviderModel[], groups?: GroupPolicies, sessionId?: string) {
  const restricted = new Set([...new Set(models.map(model => model.providerId))]
    .filter(providerId => !subscriptionFastAllowed(store, backend, providerId, groups, sessionId)));
  return !restricted.size ? models : models.map(model => restricted.has(model.providerId)
    ? { ...model, supportsFastMode: false, supportsUltrafastMode: false } : model);
}

/** Keep the caller's choice separate from the speed confirmed by this native session or relay. */
export class HostedFastMode {
  #applied?: Speed;
  #writing = false;
  constructor(private requested: Speed) {}

  open(allowed: () => boolean): Speed {
    return this.#applied = this.requested && allowed() ? this.requested : false;
  }
  async sync(allowed: () => boolean, write: (speed: Speed) => Promise<unknown>, request?: Speed): Promise<void> {
    if (this.#writing) throw new Error("A Fast Mode change is still pending.");
    const choice = request ?? this.requested;
    const next = choice && allowed() ? choice : false;
    // Explicit user actions keep their own native call receipt, even when clamped.
    if (request === undefined && this.#applied === next) return;
    this.#writing = true;
    this.#applied = undefined;
    try {
      await write(next);
      this.#applied = next;
      this.requested = choice;
    } finally { this.#writing = false; }
  }
  assertCurrent(allowed: () => boolean): void {
    if (this.#writing || this.#applied === undefined || this.#applied && !allowed()) {
      throw new Error("The subscription Fast Mode policy changed before dispatch.");
    }
  }
}

export function portableProviderFastPolicies(store: ReadStore, backends: readonly BackendDescriptor[]) {
  const saved = choices(store);
  const entries = backends.flatMap(backend => (backend.providers ?? []).filter(provider => supportsSubscriptionFastPolicy(backend, provider.providerId)).map(provider => {
    const row = { backendId: backend.id, providerId: provider.providerId };
    return { ...row, allowFast: saved.get(identity(row))?.allowFast };
  }));
  return create(ProviderFastPoliciesSchema, { entries });
}

export function writeProviderFastPolicies(store: OperationalStore, rows: readonly Choice[], keepExisting: boolean) {
  const saved = choices(store), seen = new Set<string>();
  if (!rows.length || rows.length > limit) throw new ConnectError("Choose subscription Fast preferences.", Code.InvalidArgument);
  let appliedFields = 0;
  const backends = new Map(store.listBackends().map(row => [row.descriptor.id, row.descriptor]));
  for (const row of rows) {
    const id = identity(row), backend = backends.get(row.backendId);
    if (typeof row.allowFast !== "boolean" || seen.has(id)) throw new ConnectError("Choose one explicit preference per connection.", Code.InvalidArgument);
    seen.add(id);
    if (!backend || !supportsSubscriptionFastPolicy(backend, row.providerId)) throw new ConnectError("The original subscription connection is unavailable.", Code.FailedPrecondition);
    if (keepExisting && saved.has(id)) continue;
    saved.set(id, { backendId: row.backendId, providerId: row.providerId, allowFast: row.allowFast });
    appliedFields++;
  }
  const values = [...saved.values()];
  if (values.length > limit || Buffer.byteLength(JSON.stringify(values)) > 256 * 1024) {
    throw new ConnectError("Too many subscription preferences.", Code.ResourceExhausted);
  }
  if (appliedFields) store.setSetting("service", "orchestrator", key, values);
  return { appliedFields, retainedFields: rows.length - appliedFields };
}
