import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { OperationSchema, OperationState, ResourceScope } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { firstPortablePreview } from "./setup-first-preview.js";
import type { SkillDescriptorView, SkillMarketEntryView, SkillMarketInstallPlanView } from "./model.js";
import { createSetupSkillOperations, createSetupSkillsPreview, setupSkillMutation, validSetupSkillOperation,
  type SetupSkillOperation, type SetupSkillOperations } from "./setup-skill-migration.js";

const revision = "sha256:" + "1".repeat(64), changed = "sha256:" + "2".repeat(64);
const signal = new AbortController().signal;
const skill = (id: string, patch: Partial<SkillDescriptorView> = {}): SkillDescriptorView => ({ id, backendId: "pi", scope: "global", name: "writer",
  sourceLabel: "writer", state: "installed", enabled: true, canToggle: true, canEdit: true, canDelete: true, contentAvailable: true,
  revision: 1n, approvedRevision: revision, updatedAt: 1, ...patch });
const incoming = skill("from", { setupMarketOrigin: { sourceName: "registry", slug: "writer", installedVersion: "1.0", installedContentRevision: revision } });
const entry: SkillMarketEntryView = { identity: { sourceId: "receiving-registry", entryId: "receiving-entry", sourceRevision: 3n, entryRevision: 10n,
  contentRevision: changed }, name: "Writer", slug: "writer", version: "1.0", sourceName: "registry", sourceState: "ready", description: "Writer",
  tags: [], createdAt: 1, updatedAt: 2, downloads: 0, trendScore: 0, archiveBytes: 42, installStatuses: [], canManage: false,
  access: { revision: 1n, publisher: { kind: "external", sourceId: "receiving-registry" }, visibility: "public", audienceScopeIds: [] } };
const nativePlan: SkillMarketInstallPlanView = { id: "receiving-plan", entry, target: { backendId: "pi", scope: "global" }, confirmationReasons: [],
  requiresConfirmation: false, expiresAt: Date.now() + 60_000, preview: { action: "install", resourceId: "receiving-resource", target: { backendId: "pi",
    scope: "global" }, name: "writer", availableVersion: "1.0", candidateRevision: revision, files: 2, bytes: 42, unregisteredDestination: false,
    sourceReplacement: false, preservesEnabled: false, diffAvailable: true, changes: [], diffTruncated: false } };

function fixture(source: SkillDescriptorView[] = [incoming], destination: SkillDescriptorView[] = []) {
  const submit = vi.fn<SetupSkillOperations["submit"]>(), closeSkillMarketInstallPlan = vi.fn(async () => true);
  const readSource = vi.fn(async () => source), readDestination = vi.fn(async () => destination);
  const market = { listSkillMarketCatalog: vi.fn(async () => ({ revision: 4n, totalSize: 1, sourceCount: 1, entries: [entry], categories: [] })),
    createSkillMarketInstallPlan: vi.fn(async () => nativePlan), getSkillMarketInstallPlan: vi.fn(async () => nativePlan), closeSkillMarketInstallPlan };
  const options = { source, destination, market, readSource, readDestination, activeBackends: new Set(["pi"]), assertCurrent: vi.fn(),
    operations: { pending: vi.fn(), check: vi.fn(), retry: vi.fn(), submit } };
  return { ...options, submit, preview: () => createSetupSkillsPreview(options, signal) };
}

it("offers the first setup preview for a missing market Skill without opening an install lease or changing the receiver", async () => {
  const f = fixture(), skills = await f.preview(), plan = { groups: [], partial: false, skills, apply: vi.fn() };
  const profile = { id: "from", deviceId: "source", serverId: "from-server", name: "Source", origin: "https://source.example" };
  expect(await firstPortablePreview({ sources: [profile], preview: async () => plan }, signal, () => {}, () => false))
    .toEqual({ sourceId: "from", plan });
  expect(f.market.createSkillMarketInstallPlan).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("keeps local-only Skills manual and only toggles the unique installed receiving Skill with its own revision", async () => {
  const input = skill("from", { enabled: false }), target = skill("another-resource", { revision: 9n, approvedRevision: changed });
  const f = fixture([input, skill("other", { name: "manual" })], [target]);
  const p = await f.preview(); expect(p.items.map(item => item.status)).toEqual(["toggle", "manual"]);
  expect(f.market.listSkillMarketCatalog).not.toHaveBeenCalled();
  const review = await p.review(p.items[0]!.key, signal);
  f.submit.mockImplementation(async op => ({ state: "configured", operationId: op.operationId }));
  await review.apply(signal);
  expect(f.submit).toHaveBeenCalledWith(expect.objectContaining({ mutation: { kind: "toggle", resourceId: target.id, revision: "9", enabled: false } }), signal);
  await expect(review.apply(signal)).rejects.toThrow();
  expect(f.market.createSkillMarketInstallPlan).not.toHaveBeenCalled();
  const duplicates = await fixture([input], [target, skill("other")]).preview();
  expect(duplicates.items[0]!.status).toBe("ambiguous");
});

it("uses the receiving archive plan, compares original tree bytes for the same version and closes a changed or conflicting lease", async () => {
  const f = fixture(); const p = await f.preview(), key = p.items[0]!.key;
  expect(f.market.createSkillMarketInstallPlan).not.toHaveBeenCalled();
  f.market.createSkillMarketInstallPlan.mockResolvedValueOnce({ ...nativePlan, preview: { ...nativePlan.preview, candidateRevision: changed } });
  await expect(p.review(key, signal)).rejects.toThrow("same Skill version");
  f.market.createSkillMarketInstallPlan.mockResolvedValueOnce({ ...nativePlan, requiresConfirmation: true });
  await expect(p.review(key, signal)).rejects.toThrow("separate review");
  expect(f.market.closeSkillMarketInstallPlan).toHaveBeenCalledTimes(2);
  const review = await p.review(key, signal);
  expect(f.market.createSkillMarketInstallPlan).toHaveBeenLastCalledWith(entry.identity, { backendId: "pi", scope: "global" }, signal);
  f.readSource.mockResolvedValueOnce([skill("another-source")]);
  await expect(review.apply(signal)).rejects.toThrow("changed");
  expect(f.submit).not.toHaveBeenCalled();
});

it("rechecks the original install receipt before toggling and retains a receiving revision changed after installation", async () => {
  const f = fixture(), p = await f.preview(), key = p.items[0]!.key;
  f.submit.mockImplementation(async op => {
    f.readDestination.mockResolvedValue([skill("receiving-resource", { enabled: false, revision: 4n })]);
    return { state: "installed", operationId: op.operationId, resourceRevision: 3n };
  });
  const review = await p.review(key, signal);
  expect((await review.apply(signal)).map(row => row.state)).toEqual(["installed"]);
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.submit.mock.calls[0]![0].mutation).toEqual({ kind: "install", planId: nativePlan.id, resourceId: "receiving-resource", candidateRevision: revision });
});

it("checks a saved Skill operation by original connection and exact mutation before retrying an undelivered original", async () => {
  const original: SetupSkillOperation = { operationId: "113225f1-aa95-4f4b-9e45-257efaaae178", backendId: "pi", name: "writer", enabled: true,
    mutation: { kind: "toggle", resourceId: "target", enabled: true, revision: "3" } };
  const op = create(OperationSchema, { connectionId: "receiving", operationId: original.operationId, mutation: setupSkillMutation(original.mutation),
    state: OperationState.SUCCEEDED, result: { payload: { case: "skill", value: { skill: { skillId: "target", backendId: "pi", scope: ResourceScope.GLOBAL,
      enabled: true, entityVersion: { revision: { value: 4n } } } } } } });
  const read = vi.fn(async () => op), send = vi.fn(async () => op), finish = vi.fn();
  const ops = createSetupSkillOperations({ connectionId: "receiving", current() {}, claim: vi.fn(), pending: async () => [original], finish, read, submit: send });
  expect(validSetupSkillOperation(original)).toBe(true);
  read.mockResolvedValueOnce({ ...op, connectionId: "other" });
  await expect(ops.check(original, signal)).rejects.toThrow("match");
  read.mockResolvedValueOnce({ ...op, mutation: setupSkillMutation({ kind: "toggle", resourceId: "other", revision: "3", enabled: true }) });
  await expect(ops.check(original, signal)).rejects.toThrow("match");
  expect(finish).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  read.mockRejectedValueOnce(new ConnectError("missing", Code.NotFound));
  expect((await ops.check(original, signal)).state).toBe("missing"); expect(send).not.toHaveBeenCalled();
  read.mockRejectedValueOnce(new ConnectError("missing", Code.NotFound));
  expect((await ops.retry(original, signal)).state).toBe("configured");
  expect(send).toHaveBeenCalledExactlyOnceWith(original, signal); expect(finish).toHaveBeenCalledWith(original);
});
