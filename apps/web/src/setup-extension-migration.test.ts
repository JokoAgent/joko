import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { OperationSchema, OperationState, ResourceKind, ResourceScope, SetupExtensionBindingSchema, SetupExtensionPackageSchema,
  type SetupExtensionPackage } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionCatalogEntryView, ExtensionPackagePreviewView } from "./model.js";
import { createSetupExtensionOperations, createSetupExtensionsPreview, setupExtensionMutation, validSetupExtensionOperation, validSetupExtensionPackage,
  type SetupExtensionOperation } from "./setup-extension-migration.js";
import type { SetupMarketOperations } from "./setup-market-operation.js";

const signal = new AbortController().signal, hash = "sha256:" + "a".repeat(64), other = "sha256:" + "b".repeat(64);
function entry(local?: "installed" | "available", fields: Partial<Omit<SetupExtensionPackage, "$typeName" | "$unknown">> = {}) {
  return create(SetupExtensionPackageSchema, { backendId: local === "available" ? "" : "pi", packageName: "@fixture/widget", version: "1.0",
    enabled: !local, gitMarketName: "approved-market", packageContentRevision: hash,
    bindings: ["a.js", "b.js"].map((name, i) => ({ name, ordinal: 0, ...(local && { receiverExtensionId: "native-" + i, receiverExtensionRevision: { value: 2n } }) })),
    ...(local && { receiver: { installed: local === "installed", canToggle: local === "installed" } }), ...fields });
}
const grant = { id: "extension-form", label: "Host forms", description: "Fill in a local form", required: true, granted: false };
function fixture() {
  const source = entry(), local = entry("available"), installation: ExtensionPackagePreviewView = {
    extensionId: "native-0", extensionRevision: 2n, action: "install", resourceId: "native-resource", backendId: "pi", packageName: "@fixture/widget",
    availableVersion: "1.0", sourceReplacement: false, preservesEnabled: false, compatibilityDetails: [], runtimeRequirements: [], warnings: [],
    disabledLifecycleScripts: [], canToggle: true
  };
  let installed = false, changeRights = false;
  const getExtension = vi.fn(async (id: string) => {
    const owner: ExtensionCatalogEntryView["owner"] = installed
      ? { kind: "resource", resourceId: "native-resource", resourceRevision: 5n, discoveredRevision: hash }
      : { kind: "source", sourceId: "native-source", sourceRevision: 4n, entryId: id, contentRevision: hash };
    const data = { id, revision: 2n, owner, installed, permissions: id === "native-0" ? [{ ...grant, required: !changeRights }] : [], setup: { fields: [] } };
    return { revision: 3n, recoveredFromCorruption: false, extensions: [data as unknown as ExtensionCatalogEntryView] };
  });
  const getExtensionPackagePreview = vi.fn(async () => installation), submit = vi.fn<SetupMarketOperations<SetupExtensionOperation>["submit"]>();
  const options = { source: [source], destination: [local], activeBackends: new Set(["pi"]), market: { getExtension, getExtensionPackagePreview },
    operations: { pending: vi.fn(), check: vi.fn(), retry: vi.fn(), submit },
    readSource: vi.fn(async () => [source]), readDestination: vi.fn(async () => [installed ? entry("installed") : local]), assertCurrent: vi.fn() };
  return { options, source, local, submit, getExtension, preview: () => createSetupExtensionsPreview(options),
    install() { installed = true; }, changeRights() { changeRights = true; } };
}
afterEach(() => vi.useRealTimers());

it("keeps local folders, unverified identities, unexpected sibling bindings and same-release content differences manual", () => {
  const f = fixture();
  function status(source: SetupExtensionPackage, destination: SetupExtensionPackage[]) {
    return createSetupExtensionsPreview({ ...f.options, source: [source], destination }).items[0]!.status;
  }
  expect(validSetupExtensionPackage(f.source, false)).toBe(true);
  expect(validSetupExtensionPackage(f.local, false)).toBe(false);
  expect(validSetupExtensionPackage(entry(undefined, { packageName: "/private/path" }), false)).toBe(false);
  expect(status(entry(undefined, { gitMarketName: undefined, packageContentRevision: undefined }), [f.local])).toBe("manual");
  expect(status(entry(undefined, { packageName: undefined }), [f.local])).toBe("manual");
  expect(status(f.source, [entry("installed", { gitMarketName: "different" }), f.local])).toBe("unavailable");
  expect(status(f.source, [entry("available", { packageContentRevision: other })])).toBe("content");
  expect(status(f.source, [entry("installed", { bindings: f.local.bindings.slice(0, 1) })])).toBe("bindings");
  expect(status(f.source, [entry("installed"), entry("installed")])).toBe("ambiguous");
  expect(status(entry(undefined, { gitMarketName: undefined, packageContentRevision: undefined }), [entry("installed")])).toBe("toggle");
});

it("requires fresh receiving consent if either a sibling permission or the source choice changes", async () => {
  const f = fixture(), plan = f.preview(), review = await plan.review(plan.items[0]!.key, signal);
  expect(review.bindings.map(binding => binding.id)).toEqual(["native-0", "native-1"]);
  expect(review.bindings[0]!.permissions).toEqual([grant]); f.changeRights();
  await expect(review.apply(signal)).rejects.toThrow("permissions");
  await expect(review.apply(signal)).rejects.toThrow("already used"); expect(f.submit).not.toHaveBeenCalled();
  const next = await plan.review(plan.items[0]!.key, signal);
  f.options.readSource.mockResolvedValue([entry(undefined, { enabled: false })]);
  await expect(next.apply(signal)).rejects.toThrow("source plugin changed"); expect(f.submit).not.toHaveBeenCalled();
});

it("offers the exact receiving binding after plugin setup is observed missing and retires it when the receiver finishes", async () => {
  const f = fixture();
  const source = entry(undefined, { bindings: f.source.bindings.map((row, i) =>
    create(SetupExtensionBindingSchema, { ...row, setupReady: i === 0 ? true : undefined })) });
  const installed = () => entry("installed", { bindings: f.local.bindings.map(row =>
    create(SetupExtensionBindingSchema, { ...row, setupReady: false })) });
  f.options.readSource.mockResolvedValue([source]);
  const plan = createSetupExtensionsPreview({ ...f.options, source: [source] });
  const item = plan.items[0]!;
  expect(item.status).toBe("install");
  expect(await plan.inspectSetup!(item.key, signal)).toEqual([]);
  f.options.readDestination.mockResolvedValue([installed()]);
  expect(await plan.inspectSetup!(item.key, signal)).toEqual([{ name: "a.js", id: "native-0" }]);
  f.options.readDestination.mockResolvedValue([entry("installed", { bindings: f.local.bindings.map((row, i) =>
    create(SetupExtensionBindingSchema, { ...row, setupReady: i === 0 })) })]);
  expect(await plan.inspectSetup!(item.key, signal)).toEqual([]);
  expect(f.submit).not.toHaveBeenCalled();
});

it("leaves a newly inspected native API permission for separate confirmation after adoption", async () => {
  const f = fixture(), plan = f.preview(), review = await plan.review(plan.items[0]!.key, signal);
  f.submit.mockImplementation(async op => { f.install(); f.changeRights(); return { state: "installed", resourceRevision: 5n, operationId: op.operationId }; });
  expect((await review.apply(signal)).map(receipt => receipt.state)).toEqual(["installed"]); expect(f.submit).toHaveBeenCalledTimes(1);
  const op = f.submit.mock.calls[0]![0]; expect(validSetupExtensionOperation(op)).toBe(true);
  expect(setupExtensionMutation(op).payload).toMatchObject({ case: "adoptExtensionPackage", value: { expectedAction: 1, allowSourceReplacement: false,
    extensionId: "native-0", expectedRevision: { value: 2n } } });
});

it("checks only the saved operation, original connection, resource bytes and body, and requires fresh review for an expired missing request", async () => {
  const op: SetupExtensionOperation = { operationId: "c743ac6a-c3a7-45bc-9c20-d145ee7ae4dc", backendId: "pi", name: "@fixture/widget",
    enabled: true, kind: "toggle", extensionId: "native-0", extensionRevision: "2", resourceId: "native-resource", contentRevision: hash, expiresAt: Date.now() + 10_000 };
  const receipt = create(OperationSchema, { operationId: op.operationId, connectionId: "receiver", state: OperationState.SUCCEEDED, mutation: setupExtensionMutation(op),
    result: { payload: { case: "resource", value: { resourceId: op.resourceId, backendId: op.backendId, enabled: true, source: { scope: ResourceScope.MANAGED },
      kind: ResourceKind.PACKAGE, discoveredRevision: hash, entityVersion: { revision: { value: 4n } } } } } });
  const read = vi.fn(async () => receipt), submit = vi.fn(async () => receipt), finish = vi.fn();
  const journal = createSetupExtensionOperations({ connectionId: "receiver", current: vi.fn(), pending: async () => [op], claim: vi.fn(), finish, read, submit });
  const forged = { ...op, operationId: op.operationId, resourceId: "other", name: "other" };
  await expect(journal.check(forged, signal)).resolves.toMatchObject({ state: "configured", resourceRevision: 4n });
  read.mockResolvedValueOnce({ ...receipt, mutation: setupExtensionMutation({ ...op, extensionId: "other" }) });
  await expect(journal.check(op, signal)).rejects.toThrow("match");
  read.mockResolvedValueOnce({ ...receipt, connectionId: "changed" }); await expect(journal.check(op, signal)).rejects.toThrow("match");
  read.mockRejectedValueOnce(new ConnectError("missing", Code.NotFound)); await expect(journal.check(op, signal)).resolves.toMatchObject({ state: "missing" });
  expect(submit).not.toHaveBeenCalled(); read.mockRejectedValueOnce(new ConnectError("missing", Code.NotFound));
  await journal.retry(forged, signal); expect(submit).toHaveBeenCalledExactlyOnceWith(op, signal);
  vi.useFakeTimers(); vi.setSystemTime(op.expiresAt); read.mockRejectedValueOnce(new ConnectError("missing", Code.NotFound));
  await expect(journal.retry(forged, signal)).rejects.toThrow("expired"); expect(submit).toHaveBeenCalledTimes(1);
});
