import { create, equals } from "@bufbuild/protobuf";
import { OperationMutationSchema, SetupExtensionPackageSchema, type SetupExtensionPackage } from "@joko/contracts";
import type { ExtensionSourceDraft, ExtensionSourceGitPreflightView, OperationApi } from "./model.js";
import type { SetupExtensionItem } from "./setup-extension-migration.js";
import { createSetupMarketOperations, type SetupMarketJournal, type SetupMarketOperations, type SetupMarketReceipt } from "./setup-market-operation.js";
import { randomUuid } from "./web-crypto.js";

export type GitDraft = Extract<ExtensionSourceDraft, { kind: "git" }>;
export interface SelectedGitPackage {
  backendId: string; packageName: string; gitMarketName: string; installedContentRevision: string;
}
export interface SetupGitLocation { available: boolean; source?: GitDraft }
export interface SetupGitOperation {
  operationId: string; name: string; source: GitDraft; catalogRevision: string; expiresAt: number;
}
type Registry = Pick<OperationApi, "getExtensionSourceGitPreflight" | "listExtensionSources">;
type SourceReader = (packages: readonly SelectedGitPackage[], locations: boolean, signal: AbortSignal) => Promise<readonly (SetupGitLocation | undefined)[]>;

const controls = /[\s\\\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
export function validSetupGitDraft(value: unknown): value is GitDraft {
  if (!value || typeof value !== "object") return false;
  const { kind, repositoryUrl, ref, sparsePaths } = value as Partial<GitDraft>;
  if (kind !== "git" || typeof repositoryUrl !== "string" || !repositoryUrl || repositoryUrl.length > 2048 || controls.test(repositoryUrl)
    || /[?#]/u.test(repositoryUrl)) return false;
  if (!/^git@[a-z\d.-]+:[^\s]+$/iu.test(repositoryUrl)) {
    let remote: URL;
    try { remote = new URL(repositoryUrl); } catch { return false; }
    if (!remote.hostname || remote.password || remote.protocol !== "ssh:" && (remote.protocol !== "https:" || remote.username)) return false;
  }
  if (ref !== undefined && (typeof ref !== "string" || !/^[a-z\d][a-z\d._/-]{0,127}$/iu.test(ref) || ref.includes("..") || ref.includes("//")
    || ref.endsWith("/") || ref.split("/").some(part => part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock")))) return false;
  return Array.isArray(sparsePaths) && sparsePaths.length <= 64 && new Set(sparsePaths).size === sparsePaths.length
    && sparsePaths.every(path => typeof path === "string" && path.trim() === path && path.length > 0 && path.length <= 256
      && !/[\\\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(path) && !/^[-/]|^[A-Z]:/iu.test(path)
      && !path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git"));
}
const sameGit = (left: GitDraft, right: GitDraft) => left.repositoryUrl === right.repositoryUrl && left.ref === right.ref
  && left.sparsePaths.length === right.sparsePaths.length && left.sparsePaths.every((path, i) => path === right.sparsePaths[i]);
export function validSetupGitOperation(value: unknown): value is SetupGitOperation {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<SetupGitOperation>;
  return typeof row.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(row.operationId)
    && typeof row.name === "string" && row.name.trim() !== "" && row.name.length <= 200 && !/[\\/\u0000-\u001f\u007f]/u.test(row.name)
    && typeof row.catalogRevision === "string" && /^(?:0|[1-9]\d{0,19})$/u.test(row.catalogRevision) && Number.isSafeInteger(row.expiresAt) && validSetupGitDraft(row.source);
}
export function setupGitMutation(row: SetupGitOperation) {
  const { repositoryUrl, ref, sparsePaths } = row.source;
  return create(OperationMutationSchema, { payload: { case: "addExtensionSource", value: { expectedCatalogRevision: { value: BigInt(row.catalogRevision) },
    source: { kind: { case: "git", value: { repositoryUrl, ref, sparsePaths: [...sparsePaths] } } } } } });
}
export function createSetupGitOperations(journal: SetupMarketJournal<SetupGitOperation>) {
  return createSetupMarketOperations(journal, setupGitMutation, (row, op) => {
    const result = op.result?.payload;
    if (result?.case !== "acknowledgement" || !result.value.accepted) throw new Error("The node did not confirm the original Git source operation.");
    return { operationId: row.operationId, state: "configured" };
  }, row => Date.now() >= row.expiresAt);
}
export interface SetupGitItem { market: string; source: SetupExtensionPackage; selection: SelectedGitPackage }
export interface SetupGitReview {
  item: SetupGitItem; source: GitDraft; preflight: ExtensionSourceGitPreflightView;
  close(): void;
  apply(signal: AbortSignal): Promise<{ receipt: SetupMarketReceipt; known?: boolean }>;
}
export interface SetupGitPreview {
  items: readonly SetupGitItem[];
  review(market: string, signal: AbortSignal): Promise<SetupGitReview>;
}
export async function createSetupGitPreview(options: {
  packages: readonly SetupExtensionItem[]; backends: ReadonlySet<string>; registry: Registry; operations: SetupMarketOperations<SetupGitOperation>;
  origins: SourceReader; source(signal: AbortSignal): Promise<readonly SetupExtensionPackage[] | undefined>; current(): void;
}, signal: AbortSignal): Promise<SetupGitPreview> {
  const expiresAt = Date.now() + 30 * 60_000;
  const current = (signal: AbortSignal) => {
    signal.throwIfAborted(); options.current(); if (Date.now() >= expiresAt) throw new Error("The plugin source preview expired.");
  };
  current(signal);
  const missing = new Map<string, SetupGitItem>();
  for (const { source, status, target } of options.packages) {
    const { backendId, packageName, gitMarketName, packageContentRevision } = source;
    if (status !== "unavailable" || target || !packageName || !gitMarketName || !packageContentRevision || !options.backends.has(backendId) || missing.has(gitMarketName)) continue;
    missing.set(gitMarketName, { market: gitMarketName, source, selection: { backendId, packageName, gitMarketName, installedContentRevision: packageContentRevision } });
  }
  let items: SetupGitItem[] = [];
  if (missing.size) {
    const local = await options.registry.listExtensionSources(signal); current(signal);
    for (const entry of local.sources) missing.delete(entry.name);
    if (!local.recoveredFromCorruption && missing.size) {
      const candidates = [...missing.values()].slice(0, 32);
      const origins = await options.origins(candidates.map(item => item.selection), false, signal); current(signal);
      items = candidates.filter((_item, index) => origins[index]?.available);
    }
  }
  async function facts(item: SetupGitItem, signal: AbortSignal) {
    current(signal);
    const [remote, [origin], catalog, preflight] = await Promise.all([
      options.source(signal), options.origins([item.selection], true, signal), options.registry.listExtensionSources(signal), options.registry.getExtensionSourceGitPreflight(signal)
    ]);
    current(signal);
    const same = remote?.filter(row => row.backendId === item.selection.backendId && row.packageName === item.selection.packageName && row.gitMarketName === item.market);
    if (same?.length !== 1 || !equals(SetupExtensionPackageSchema, same[0]!, item.source) || !origin?.available || !validSetupGitDraft(origin.source)) {
      throw new Error("The selected source no longer advertises this Git catalog.");
    }
    const source = origin.source;
    if (catalog.recoveredFromCorruption || catalog.sources.some(entry => entry.name === item.market || entry.location.kind === "git" && sameGit(entry.location, source))) {
      throw new Error("This Git source has changed on the receiving node. Preview it again.");
    }
    return { source, preflight, catalogRevision: catalog.revision };
  }
  return { items, async review(market, signal) {
    const item = items.find(row => row.market === market); if (!item) throw new Error("Select an available Git source.");
    const original = await facts(item, signal); let used = false;
    return { item, source: original.source, preflight: original.preflight, close() { used = true; }, async apply(signal) {
      if (used) throw new Error("This Git source review was already used.");
      used = true;
      const now = await facts(item, signal);
      if (!original.preflight.available || !now.preflight.available || !sameGit(original.source, now.source) || now.catalogRevision !== original.catalogRevision) {
        throw new Error("The Git declaration or receiving catalog changed. Review it again.");
      }
      const row = { operationId: randomUuid(), name: item.market, source: original.source, catalogRevision: String(original.catalogRevision), expiresAt };
      const receipt = await options.operations.submit(row, signal);
      if (receipt.state !== "configured") return { receipt };
      let catalog: Awaited<ReturnType<Registry["listExtensionSources"]>>;
      try { catalog = await options.registry.listExtensionSources(signal); } catch { current(signal); return { receipt }; }
      current(signal);
      const known = catalog.sources.some(entry => entry.state === "ready" && entry.name === row.name && entry.location.kind === "git" && sameGit(entry.location, row.source));
      return { receipt, known };
    } };
  } };
}
