import { create, equals } from "@bufbuild/protobuf";
import { ExtensionPackageAction, OperationMutationSchema, ResourceKind, ResourceScope, SetupExtensionPackageSchema,
  type SetupExtensionPackage } from "@joko/contracts";
import type { ExtensionCatalogEntryView, ExtensionPackagePreviewView, OperationApi } from "./model.js";
import { createSetupMarketOperations, type SetupMarketJournal, type SetupMarketOperations, type SetupMarketReceipt } from "./setup-market-operation.js";
import { randomUuid } from "./web-crypto.js";

export interface SetupExtensionOperation {
  operationId: string;
  backendId: string;
  name: string;
  enabled: boolean;
  kind: "install" | "toggle";
  extensionId: string;
  extensionRevision: string;
  resourceId: string;
  contentRevision: string;
  expiresAt: number;
}

const label = (value: unknown) => typeof value === "string" && value.trim() !== "" && value.length <= 256 && !/[\\/\u0000-\u001f\u007f]/u.test(value);
const packageName = (value: unknown) => typeof value === "string" && value.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(value);
const contentHash = (value: unknown) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);

export function validSetupExtensionOperation(value: unknown): value is SetupExtensionOperation {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<SetupExtensionOperation>;
  return typeof record.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(record.operationId)
    && label(record.backendId) && packageName(record.name) && typeof record.enabled === "boolean" && (record.kind === "install" || record.kind === "toggle")
    && label(record.extensionId) && label(record.resourceId) && typeof record.extensionRevision === "string" && /^[1-9]\d{0,19}$/u.test(record.extensionRevision)
    && contentHash(record.contentRevision) && Number.isSafeInteger(record.expiresAt);
}

export function validSetupExtensionPackage(item: SetupExtensionPackage, receiving: boolean) {
  if (receiving !== Boolean(item.receiver) || (!receiving || item.receiver?.installed ? !label(item.backendId) : item.backendId !== "")
    || item.packageName !== undefined && !packageName(item.packageName) || item.version !== undefined && !label(item.version)
    || (item.gitMarketName === undefined) !== (item.packageContentRevision === undefined)
    || item.gitMarketName !== undefined && (!label(item.gitMarketName) || !contentHash(item.packageContentRevision))) return false;
  const bindings = new Set<string>();
  return item.bindings.length > 0 && item.bindings.every(binding => {
    const key = JSON.stringify([binding.name, binding.ordinal]);
    if (!label(binding.name) || bindings.has(key)) return false;
    bindings.add(key);
    if (!binding.receiverExtensionId) return !binding.receiverExtensionRevision && (!receiving || item.receiver?.installed && !item.receiver.canToggle);
    return receiving && label(binding.receiverExtensionId) && (binding.receiverExtensionRevision?.value ?? 0n) > 0n;
  });
}

export function setupExtensionMutation(record: SetupExtensionOperation) {
  const expectedRevision = { value: BigInt(record.extensionRevision) };
  return create(OperationMutationSchema, { payload: record.kind === "install"
    ? { case: "adoptExtensionPackage", value: { extensionId: record.extensionId, expectedRevision, backendId: record.backendId,
      expectedAction: ExtensionPackageAction.INSTALL, allowSourceReplacement: false } }
    : { case: "setExtensionEnabled", value: { extensionId: record.extensionId, expectedRevision, enabled: record.enabled } } });
}

export function createSetupExtensionOperations(journal: SetupMarketJournal<SetupExtensionOperation>) {
  return createSetupMarketOperations(journal, setupExtensionMutation, (record, operation) => {
    const result = operation.result?.payload, resource = result?.case === "resource" ? result.value : undefined;
    if (!resource || resource.resourceId !== record.resourceId || resource.backendId !== record.backendId || resource.targetId
      || !resource.source || ![ResourceScope.GLOBAL, ResourceScope.MANAGED, ResourceScope.USER].includes(resource.source.scope)
      || resource.kind !== ResourceKind.PACKAGE || resource.discoveredRevision !== record.contentRevision || !resource.entityVersion?.revision
      || record.kind === "toggle" && resource.enabled !== record.enabled) throw new Error("The node did not confirm the reviewed plugin package.");
    return { operationId: record.operationId, state: resource.enabled === record.enabled ? "configured" : "installed", resourceRevision: resource.entityVersion.revision.value };
  }, record => Date.now() >= record.expiresAt);
}

type Status = "same" | "toggle" | "install" | "manual" | "unavailable" | "ambiguous" | "bindings" | "content";
export interface SetupExtensionItem {
  key: string;
  source: SetupExtensionPackage;
  target?: SetupExtensionPackage;
  status: Status;
  pendingSetup?: readonly SetupExtensionFollowup[];
}
export interface SetupExtensionFollowup {
  id: string;
  name: string;
}

type BindingReview = Pick<ExtensionCatalogEntryView, "id" | "revision" | "owner" | "permissions"> & {
  bindingName: string;
  requirements: ExtensionCatalogEntryView["setup"]["fields"];
};
export interface SetupExtensionReview {
  item: SetupExtensionItem;
  bindings: readonly BindingReview[];
  installation?: ExtensionPackagePreviewView;
  apply(signal: AbortSignal): Promise<readonly SetupMarketReceipt[]>;
  close(): void;
}
export interface SetupExtensionsPreview {
  items: readonly SetupExtensionItem[];
  unavailable: boolean;
  review(key: string, signal: AbortSignal): Promise<SetupExtensionReview>;
  inspectSetup?(key: string, signal: AbortSignal): Promise<readonly SetupExtensionFollowup[]>;
}
type Options = {
  source?: readonly SetupExtensionPackage[];
  destination?: readonly SetupExtensionPackage[];
  activeBackends: ReadonlySet<string>;
  market: Pick<OperationApi, "getExtension" | "getExtensionPackagePreview">;
  operations: SetupMarketOperations<SetupExtensionOperation>;
  readSource(signal: AbortSignal): Promise<readonly SetupExtensionPackage[] | undefined>;
  readDestination(signal: AbortSignal): Promise<readonly SetupExtensionPackage[] | undefined>;
  assertCurrent(): void;
};

const bindingSet = (item: SetupExtensionPackage) => JSON.stringify(item.bindings.map(binding => [binding.name, binding.ordinal]).sort());
const sourceKey = (item: SetupExtensionPackage) => JSON.stringify([item.backendId, item.packageName, item.gitMarketName, item.packageName ? "" : bindingSet(item)]);

function propose(source: readonly SetupExtensionPackage[], destination: readonly SetupExtensionPackage[] | undefined, backends: ReadonlySet<string>) {
  const groups = new Map<string, SetupExtensionPackage[]>();
  for (const item of source) {
    const key = sourceKey(item), rows = groups.get(key);
    if (rows) rows.push(item); else groups.set(key, [item]);
  }
  return [...groups].map(([key, rows]): SetupExtensionItem => {
    const item = rows[0]!, base = { key, source: item };
    if (rows.length !== 1) return { ...base, status: "ambiguous" };
    if (!destination) return { ...base, status: "unavailable" };
    if (!item.packageName) return { ...base, status: "manual" };
    const packages = destination.filter(row => row.packageName === item.packageName);
    const locals = packages.filter(row => row.receiver?.installed && row.backendId === item.backendId);
    const installed = locals.filter(row => !item.gitMarketName || item.gitMarketName === row.gitMarketName);
    if (!installed.length && !item.gitMarketName) return { ...base, status: "manual" };
    const matches = installed.length ? installed : packages.filter(row => row.receiver && !row.receiver.installed && row.gitMarketName === item.gitMarketName);
    if (matches.length > 1) return { ...base, status: "ambiguous" };
    const target = matches[0];
    if (!target || (!installed.length && locals.length)) return { ...base, status: "unavailable" };
    const choice = { ...base, target };
    if (bindingSet(item) !== bindingSet(target) || item.bindings.some(binding => binding.ordinal !== 0)) return { ...choice, status: "bindings" };
    if (item.gitMarketName && item.version === target.version && item.packageContentRevision !== target.packageContentRevision) return { ...choice, status: "content" };
    if (target.receiver?.installed) {
      const pendingSetup = target.bindings.flatMap(binding => binding.setupReady === false && binding.receiverExtensionId
        && item.bindings.some(source => source.name === binding.name && source.ordinal === binding.ordinal && source.setupReady === true)
        ? [{ id: binding.receiverExtensionId, name: binding.name }] : []);
      return { ...choice, pendingSetup, status: item.enabled === target.enabled ? "same" : target.receiver.canToggle ? "toggle" : "unavailable" };
    }
    return { ...choice, status: backends.has(item.backendId) ? "install" : "unavailable" };
  });
}

const fingerprint = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? String(item) : item);
const rights = (bindings: readonly BindingReview[]) => fingerprint(bindings.map(binding => ({
  name: binding.bindingName, permissions: binding.permissions, requirements: binding.requirements
})));

export function createSetupExtensionsPreview(options: Options): SetupExtensionsPreview {
  const items = propose(options.source ?? [], options.destination, options.activeBackends), expiresAt = Date.now() + 30 * 60_000;
  function current(signal: AbortSignal) {
    signal.throwIfAborted(); options.assertCurrent();
    if (Date.now() >= expiresAt) throw new Error("The plugin preview expired. Preview the source again.");
  }
  async function reread(item: SetupExtensionItem, signal: AbortSignal) {
    current(signal);
    const [remote, local] = await Promise.all([options.readSource(signal), options.readDestination(signal)]);
    current(signal);
    const selected = remote && propose(remote, local, options.activeBackends).find(candidate => candidate.key === item.key);
    if (!selected || !equals(SetupExtensionPackageSchema, item.source, selected.source)) throw new Error("The source plugin changed. Preview it again.");
    return selected;
  }
  async function inspect(item: SetupExtensionItem, signal: AbortSignal) {
    const target = item.target;
    if (!target || item.status !== "toggle" && item.status !== "install") throw new Error("Choose an applicable plugin package.");
    const bindings = await Promise.all(target.bindings.map(async handle => {
      const { extensions } = await options.market.getExtension(handle.receiverExtensionId, undefined, signal); current(signal);
      const entry = extensions[0];
      if (!entry || entry.id !== handle.receiverExtensionId || entry.revision !== handle.receiverExtensionRevision?.value
        || entry.installed !== target.receiver?.installed || entry.owner.kind !== (entry.installed ? "resource" : "source")) throw new Error("The receiving plugin changed.");
      return { bindingName: handle.name, id: entry.id, revision: entry.revision, owner: entry.owner, permissions: entry.permissions, requirements: entry.setup.fields };
    }));
    const first = bindings[0]!;
    let installation: ExtensionPackagePreviewView | undefined;
    if (item.status === "install") {
      installation = await options.market.getExtensionPackagePreview(first.id, first.revision, item.source.backendId, signal); current(signal);
      if (installation.extensionId !== first.id || installation.extensionRevision !== first.revision || installation.backendId !== item.source.backendId
        || installation.packageName !== target.packageName || installation.availableVersion !== target.version || installation.currentResource
        || installation.sourceReplacement || installation.action !== "install") throw new Error("Review this package separately in the receiving plugin catalog.");
    } else {
      const owner = first.owner;
      if (owner.kind !== "resource" || !contentHash(owner.discoveredRevision) || target.packageContentRevision && target.packageContentRevision !== owner.discoveredRevision
        || bindings.some(entry => entry.owner.kind !== "resource" || entry.owner.resourceId !== owner.resourceId
          || entry.owner.discoveredRevision !== owner.discoveredRevision || entry.owner.resourceRevision !== owner.resourceRevision)) {
        throw new Error("The receiving package bindings have changed.");
      }
    }
    return { bindings, installation };
  }
  return { items, unavailable: !options.source || !options.destination,
    async inspectSetup(key, signal) {
      const item = items.find(row => row.key === key);
      if (!item) return [];
      const selected = await reread(item, signal);
      return selected.pendingSetup ?? [];
    },
    async review(key, signal) {
    const item = items.find(row => row.key === key);
    if (!item?.target || item.status !== "toggle" && item.status !== "install") throw new Error("Choose an applicable plugin package.");
    async function unchanged(signal: AbortSignal) {
      const selected = await reread(item!, signal);
      if (selected.status !== item!.status || !selected.target || !equals(SetupExtensionPackageSchema, selected.target, item!.target!)) throw new Error("The receiving plugin changed. Preview it again.");
    }
    await unchanged(signal);
    const initial = await inspect(item, signal);
    let used = false;
    return { item, ...initial, close() { used = true; }, async apply(signal) {
      if (used) throw new Error("This plugin review was already used.");
      used = true; await unchanged(signal);
      let facts = await inspect(item, signal);
      if (fingerprint(facts) !== fingerprint(initial)) throw new Error("The receiving plugin permissions or release changed. Review it again.");
      const receipts: SetupMarketReceipt[] = [];
      const submit = (kind: SetupExtensionOperation["kind"], binding: BindingReview, resourceId: string, contentRevision: string) => {
        current(signal);
        return options.operations.submit({ operationId: randomUuid(), backendId: item.source.backendId, name: item.source.packageName!, enabled: item.source.enabled,
          kind, extensionId: binding.id, extensionRevision: String(binding.revision), resourceId, contentRevision, expiresAt }, signal);
      };
      if (facts.installation) {
        const installed = await submit("install", facts.bindings[0]!, facts.installation.resourceId, item.target!.packageContentRevision!);
        receipts.push(installed);
        if (installed.state !== "installed") return receipts;
        const next = await reread(item, signal);
        if (next.status !== "toggle" || next.target?.packageContentRevision !== item.target!.packageContentRevision) return receipts;
        facts = await inspect(next, signal);
        const owner = facts.bindings[0]!.owner;
        if (owner.kind !== "resource" || owner.resourceId !== initial.installation!.resourceId || owner.resourceRevision !== installed.resourceRevision
          || rights(facts.bindings) !== rights(initial.bindings)) return receipts;
      }
      const binding = facts.bindings[0]!;
      if (binding.owner.kind === "resource") receipts.push(await submit("toggle", binding, binding.owner.resourceId, binding.owner.discoveredRevision));
      return receipts;
    } };
  } };
}
