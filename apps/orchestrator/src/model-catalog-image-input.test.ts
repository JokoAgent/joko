import { join } from "node:path";
import { tmpdir } from "node:os";
import { Code } from "@connectrpc/connect";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { expect, it, vi } from "vitest";
import { mkdtemp } from "./test-paths.js";
import { ModelCatalogImageInput } from "./model-catalog-image-input.js";

const pi = { backendId: "pi", providerId: "supplier", modelId: "primary" };
const codex = { ...pi, backendId: "codex", modelId: "alias" };
const idle = async () => {};
async function open(path: string) {
  const store = new OperationalStore(path);
  let version = 1n, managed = false;
  for (const route of [pi, codex]) {
    if (store.listBackends().some(row => row.descriptor.id === route.backendId)) continue;
    const adapter = new FakeBackendAdapter({ ...PI_LIKE_PROFILE, id: route.backendId,
      capabilities: [...PI_LIKE_PROFILE.capabilities.filter(row => row.key !== "input.image"), { key: "input.image", supported: true }],
      models: [{ ...PI_LIKE_PROFILE.models[0]!, ...route, logicalId: "original", declaredSupportsImages: route === pi, supportsImages: route === pi }]
    });
    store.upsertBackend(await adapter.describe());
  }
  const owner = new ModelCatalogImageInput(store, "node", (_backend, provider) => !managed && provider !== "organization", () => version);
  return { store, owner, revise: () => { version += 1n; }, protect: () => { managed = true; } };
}

it("preserves route-specific declarations and rolls back only the uncommitted native capability change", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "joko-image-catalog-")), "state.sqlite");
  const { owner, store, revise, protect } = await open(path);
  try {
    const routes = [pi, codex], initial = owner.inspect(routes);
    expect(initial).toMatchObject({ mixedDefaults: true, effectiveMixed: true, canConfigure: true }); expect(initial.enabled).toBeUndefined();
    const refresh = vi.fn(async (_routes, check) => {
      expect(owner.portable()).toEqual([]);
      if (owner.choice(codex) === undefined) return;
      expect(owner.project(store.getBackend(codex.backendId).descriptor).models[0]).toMatchObject({ supportsImages: true, declaredSupportsImages: false });
      revise(); check();
    });
    await expect(owner.set("stale", undefined, routes, true, initial.revision, initial.sourceRevision, () => {}, refresh)).rejects.toMatchObject({ code: Code.Aborted });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(owner.choice(codex)).toBeUndefined(); expect(owner.portable()).toEqual([]);
    const current = owner.inspect(routes);
    const saved = await owner.set("save", undefined, routes, false, current.revision, current.sourceRevision, () => {}, idle);
    expect(saved).toMatchObject({ enabled: false, mixed: false, effectiveMixed: false, mixedDefaults: true });
    expect(owner.project(store.getBackend(pi.backendId).descriptor).models[0]).toMatchObject({ supportsImages: false, declaredSupportsImages: true });
    const reset = await owner.set("reset", undefined, [pi], undefined, saved.revision, owner.inspect([pi]).sourceRevision, () => {}, idle);
    expect(reset.enabled).toBeUndefined(); expect(owner.inspect(routes).mixed).toBe(true);
    const replay = await owner.set("save", undefined, routes, false, current.revision, current.sourceRevision, () => {}, idle);
    expect(replay).toEqual(saved); expect(owner.portable()).toEqual([{ target: codex, imageInput: false }]);
    protect();
    expect(owner.portable()).toEqual([]); expect(owner.capture("codex").size).toBe(0);
    expect(owner.project(store.getBackend(codex.backendId).descriptor).models[0]?.supportsImages).toBe(false);
  } finally { store.close(); }
  const reopened = await open(path);
  try { expect(reopened.owner.portable()).toEqual([{ target: codex, imageInput: false }]); }
  finally { reopened.store.close(); }
});

it("admits a sparse dormant patch without creating a route and rejects a protected destination", async () => {
  const { store, owner } = await open(join(await mkdtemp(join(tmpdir(), "joko-image-dormant-")), "state.sqlite"));
  try {
    const dormant = { backendId: "pi", providerId: "later", modelId: "dormant" };
    expect(() => owner.importPatches([{ target: { ...dormant, providerId: "organization" }, imageInput: false }])).toThrow("does not own");
    expect(owner.portable()).toEqual([]);
    expect(owner.importPatches([{ target: dormant, imageInput: true }])).toEqual({ appliedFields: 1, retainedFields: 0 });
    expect(owner.importPatches([{ target: pi, imageInput: false }])).toEqual({ appliedFields: 0, retainedFields: 1 });
    const descriptor = store.getBackend("pi").descriptor;
    expect(owner.project(descriptor).models.map(row => row.modelId)).toEqual([pi.modelId]);
    expect(owner.project({ ...descriptor, models: [{ ...descriptor.models[0]!, providerId: dormant.providerId, modelId: dormant.modelId,
      supportsImages: false, declaredSupportsImages: false }] }).models[0]).toMatchObject({ supportsImages: true, declaredSupportsImages: false });
  } finally { store.close(); }
});

it("retains a deliberately empty section at subsequent setup admissions", async () => {
  const { store, owner } = await open(join(await mkdtemp(join(tmpdir(), "joko-image-empty-")), "state.sqlite"));
  try {
    expect(() => owner.importPatches([])).toThrow("Invalid catalog capability patches");
    expect(owner.importPatches([], true)).toEqual({ appliedFields: 1, retainedFields: 0 });
    expect(owner.portable()).toEqual([]);
    expect(owner.importPatches([{ target: pi, imageInput: true }])).toEqual({ appliedFields: 0, retainedFields: 1 });
    expect(owner.importPatches([], true)).toEqual({ appliedFields: 0, retainedFields: 1 });
  } finally { store.close(); }
});

it("keeps a malformed local row out of projections while preserving its original data on unrelated edits", async () => {
  const { store, owner } = await open(join(await mkdtemp(join(tmpdir(), "joko-image-quarantine-")), "state.sqlite"));
  const invalid = { target: codex, imageInput: "wrong", unknown: "keep me on this node" };
  try {
    store.setSetting("service", "node", "settings.model_catalog_overrides", { format: 1, patches: [{ target: pi, imageInput: false }, invalid] });
    expect(owner.portable()).toEqual([{ target: pi, imageInput: false }]); expect(owner.inspect([codex]).canConfigure).toBe(false);
    const observed = owner.inspect([pi]);
    await owner.set("correct-valid", undefined, [pi], true, observed.revision, observed.sourceRevision, () => {}, idle);
    expect(owner.snapshot().quarantined).toEqual([invalid]); expect(owner.portable()).toEqual([{ target: pi, imageInput: true }]);
    const repair = owner.inspect([codex]);
    await expect(owner.set("dirty", undefined, [codex], undefined, repair.revision, repair.sourceRevision, () => {}, idle))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
  } finally { store.close(); }
});
