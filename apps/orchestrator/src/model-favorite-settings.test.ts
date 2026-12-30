import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BackendDescriptor } from "@joko/core";
import { MODEL_FAVORITES_INVALIDATION_SCOPE, SnapshotInvalidationReason } from "@joko/contracts";
import { OperationalStore, RevisionConflictError } from "@joko/store";
import { afterEach, describe, expect, it } from "vitest";

import { ModelFavoriteSettings, retireDeletedGroupFavorites, type ModelFavoriteConfiguration } from "./model-favorite-settings.js";
import { toProtoEvent } from "./proto-mapper.js";

const stores: OperationalStore[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("ModelFavoriteSettings", () => {
  it("shares the favorite revision with exact model groups, persists both and rejects stale or unknown choices", () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-model-group-favorites-"));
    directories.push(directory);
    const path = join(directory, "state.sqlite");
    const { store, settings: withoutGroups } = setup(path);
    const sources = { models: (backend: BackendDescriptor) => backend.models, unavailableReason: () => undefined,
      groupRevision: (id: string) => id === "work" ? 9n : undefined };
    const settings = new ModelFavoriteSettings(store, sources);
    const group = { kind: "modelGroup" as const, groupId: "work", groupRevision: 9n, saved: true };
    for (const change of [{ ...group, groupId: "absent" }, { ...group, groupRevision: 8n }]) {
      expect(() => settings.mutate(change, 0n)).toThrow(/group changed/u);
    }
    expect(() => withoutGroups.mutate(group, 0n)).toThrow(/group changed/u);
    store.transaction(() => settings.mutate(group, 0n));
    const first = settings.snapshot();
    expect(first).toMatchObject({ modelGroupIds: ["work"], favorites: [], seeded: false });
    expect(() => withoutGroups.mutate({ kind: "seed", item: favorite() }, 0n)).toThrow();
    expect(() => settings.mutate(group, first.revision)).toThrow(/saved state/u);
    store.transaction(() => withoutGroups.mutate({ kind: "seed", item: favorite() }, first.revision));
    const both = settings.snapshot();
    expect(both).toMatchObject({ modelGroupIds: ["work"], favorites: [favorite()], seeded: true });
    expect(() => settings.mutate({ ...group, saved: false }, first.revision)).toThrow();
    store.close();
    const reopenedStore = new OperationalStore(path);
    stores.push(reopenedStore);
    const reopened = new ModelFavoriteSettings(reopenedStore, sources);
    expect(reopened.snapshot()).toEqual(both);
    reopenedStore.transaction(() => reopened.mutate({ ...group, saved: false }, both.revision));
    expect(reopened.snapshot()).toMatchObject({ modelGroupIds: [], favorites: [favorite()], seeded: true });
  });

  it("uses one durable revision for models, group stars and deletion without losing the seed decision", () => {
    const { store, settings: withoutGroups } = setup();
    const settings = new ModelFavoriteSettings(store, { models: backend => backend.models, unavailableReason: () => undefined,
      groupRevision: () => 6n });
    store.transaction(() => withoutGroups.mutate({ kind: "seed", item: favorite() }, 0n));
    for (const groupId of ["keep", "remove"]) {
      const expected = settings.snapshot().revision;
      store.transaction(() => settings.mutate({ kind: "modelGroup", groupId, groupRevision: 6n, saved: true }, expected));
    }
    const before = settings.snapshot();
    const changes = () => store.listEvents({}).filter(event => event.payload.type === "model_favorites_changed");
    const initial = changes();
    expect(initial).toHaveLength(3);
    expect(initial.at(-1)).toMatchObject({ revision: before.revision, sessionId: "", targetId: "", backendId: "" });
    expect(initial.map(event => event.payload)).toEqual(Array(3).fill({ type: "model_favorites_changed" }));
    expect(toProtoEvent(initial.at(-1)!).payload?.kind).toMatchObject({
      case: "projectionInvalidated", value: { scope: MODEL_FAVORITES_INVALIDATION_SCOPE,
        reason: SnapshotInvalidationReason.PROJECTION_REBUILT, minimumRevision: { value: before.revision } }
    });
    const stored = () => store.findSetting("service", "orchestrator", "settings.model_favorites");
    expect(stored()).toMatchObject({ revision: before.revision, value: {
      favorites: [favorite()], modelGroupIds: ["keep", "remove"], seeded: true
    } });
    expect(withoutGroups.snapshot()).toEqual({ favorites: [favorite()], seeded: true, revision: before.revision });
    expect(() => store.transaction(() => {
      retireDeletedGroupFavorites(store, new Set(["remove"]));
      throw new Error("cancel deletion");
    })).toThrow("cancel deletion");
    expect(settings.snapshot()).toEqual(before);
    expect(changes()).toEqual(initial);
    store.transaction(() => retireDeletedGroupFavorites(store, new Set(["remove"])));
    const after = settings.snapshot();
    expect(after).toEqual({ ...before, revision: stored()!.revision, modelGroupIds: ["keep"] });
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(() => withoutGroups.mutate({ kind: "remove", favoriteId: "favorite-a" }, before.revision)).toThrow(RevisionConflictError);
    store.transaction(() => retireDeletedGroupFavorites(store, new Set(["absent"])));
    expect(settings.snapshot()).toEqual(after);
    expect(changes()).toHaveLength(4);
    expect(changes().at(-1)?.revision).toBe(after.revision);
  });

  it("rejects malformed or repeated group ids even when the group catalog is unavailable", () => {
    const { store, settings } = setup();
    for (const modelGroupIds of [["work", "work"], [" leading"], ["end\nline"], null, Array.from({ length: 65 }, (_, i) => String(i))]) {
      store.setSetting("service", "orchestrator", "settings.model_favorites", {
        format: 1, seeded: false, favorites: [], modelGroupIds
      });
      expect(() => settings.snapshot()).toThrow("invalid");
      expect(() => retireDeletedGroupFavorites(store, new Set(["work"]))).toThrow("invalid");
    }
  });

  it("persists the one-time seed decision and exact configurations across restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-model-favorites-"));
    directories.push(directory);
    const path = join(directory, "state.sqlite");
    const { store, settings } = setup(path);
    expect(settings.snapshot()).toEqual({ favorites: [], seeded: false, revision: 0n });

    store.transaction(() => settings.mutate({ kind: "seed", item: favorite() }, 0n));
    const seeded = settings.snapshot();
    expect(seeded).toMatchObject({ favorites: [favorite()], seeded: true });
    store.transaction(() => settings.mutate({ kind: "remove", favoriteId: "favorite-a" }, seeded.revision));
    const removed = settings.snapshot();
    expect(removed).toMatchObject({ favorites: [], seeded: true });
    expect(removed.revision).toBeGreaterThan(seeded.revision);

    store.close();
    const reopenedStore = new OperationalStore(path);
    stores.push(reopenedStore);
    const reopened = new ModelFavoriteSettings(reopenedStore);
    expect(reopened.snapshot()).toEqual(removed);
    expect(() => reopenedStore.transaction(() => reopened.mutate({ kind: "seed", item: favorite() }, removed.revision)))
      .toThrow("already considered");
  });

  it("uses whole-setting CAS and rejects duplicate configurations without changing state", () => {
    const { store, settings } = setup();
    store.transaction(() => settings.mutate({ kind: "add", item: favorite() }, 0n));
    const first = settings.snapshot();
    expect(() => store.transaction(() => settings.mutate({
      kind: "add", item: { ...favorite(), favoriteId: "favorite-b" }
    }, first.revision))).toThrow("same model favorite configuration");
    expect(settings.snapshot()).toEqual(first);
    expect(() => store.transaction(() => settings.mutate({
      kind: "replace", item: { ...favorite(), effortId: "high", fastMode: true }
    }, 0n))).toThrow(RevisionConflictError);
    expect(settings.snapshot()).toEqual(first);
    expect(() => store.transaction(() => settings.mutate({
      kind: "replace", item: { ...favorite(), modelId: "model-b", effortId: undefined }
    }, first.revision))).toThrow("route identity cannot change");
    expect(settings.snapshot()).toEqual(first);

    store.transaction(() => settings.mutate({
      kind: "replace", item: { ...favorite(), effortId: "high", fastMode: true }
    }, first.revision));
    expect(settings.snapshot().favorites).toEqual([{ ...favorite(), effortId: "high", fastMode: true }]);
  });

  it("validates current route, effort and Fast support and rolls back atomically", () => {
    const { store, settings } = setup();
    expect(() => store.transaction(() => settings.mutate({
      kind: "add", item: { ...favorite(), effortId: "extreme" }
    }, 0n))).toThrow("effort");
    for (const fastMode of [true, "ultrafast"] as const) {
      expect(() => store.transaction(() => settings.mutate({
        kind: "add", item: { ...favorite(), modelId: "model-b", effortId: undefined, fastMode }
      }, 0n))).toThrow("The selected speed is not supported by this model.");
    }
    expect(settings.snapshot()).toEqual({ favorites: [], seeded: false, revision: 0n });

    expect(() => store.transaction(() => {
      settings.mutate({ kind: "add", item: favorite() }, 0n);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(settings.snapshot()).toEqual({ favorites: [], seeded: false, revision: 0n });

    store.setSetting("service", "orchestrator", "settings.backend.backend-a", { enabled: false });
    expect(() => store.transaction(() => settings.mutate({ kind: "add", item: favorite() }, 0n)))
      .toThrow("disabled");
  });

  it("fails closed on malformed current-v1 durable data", () => {
    const { store, settings } = setup();
    store.setSetting("service", "orchestrator", "settings.model_favorites", {
      format: 1,
      seeded: false,
      modelGroupIds: [],
      favorites: [{ ...favorite(), privateValue: "secret" }]
    });
    expect(() => settings.snapshot()).toThrow("invalid");
    expect(() => settings.mutate({ kind: "add", item: favorite("favorite-b") }, store.health().revision))
      .toThrow("invalid");
  });
});

function setup(path = ":memory:") {
  const store = new OperationalStore(path);
  stores.push(store);
  store.upsertBackend(backend());
  return { store, settings: new ModelFavoriteSettings(store) };
}

function favorite(favoriteId = "favorite-a"): ModelFavoriteConfiguration {
  return {
    favoriteId,
    backendId: "backend-a",
    providerId: "provider-a",
    modelId: "model-a",
    effortId: "low",
    fastMode: false
  };
}

function backend(): BackendDescriptor {
  return {
    id: "backend-a",
    adapterKind: "fixture",
    instanceGeneration: 1,
    displayName: "Backend A",
    version: "test",
    health: "healthy",
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    providers: [{
      providerId: "provider-a",
      displayName: "Provider A",
      api: "openai-responses",
      authenticationState: "authenticated",
      loginMethods: [],
      supportsLogin: false,
      supportsLogout: false,
      supportsRefresh: false,
      supportsModelRefresh: false
    }],
    models: [
      {
        providerId: "provider-a", modelId: "model-a", displayName: "Model A", api: "openai-responses",
        contextWindow: 8192, maxOutputTokens: 1024, supportsImages: false, supportsFastMode: true,
        thinkingLevels: ["low", "high"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      },
      {
        providerId: "provider-a", modelId: "model-b", displayName: "Model B", api: "openai-responses",
        contextWindow: 8192, maxOutputTokens: 1024, supportsImages: false,
        thinkingLevels: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }
    ],
    tools: [],
    diagnostics: []
  };
}
