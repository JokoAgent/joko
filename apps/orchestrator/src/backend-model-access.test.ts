import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { BackendModelAccessUpdateSchema } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it } from "vitest";

import {
  backendModelAccessSettingKey,
  modelRoutingEnabled,
  providerRoutingEnabled,
  readBackendModelAccess,
  writeBackendModelAccess
} from "./backend-model-access.js";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => void> = [];

afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

describe("Backend model access", () => {
  it("cannot use an ACP default to bypass a disabled concrete model on the same route", () => {
    const store = createStore();
    const engine = "plugin-acp-" + "a".repeat(32);
    const separate = engine + "-12345678";
    const update = (backendId: string, providerId: string, modelId: string, enabled: boolean) =>
      writeBackendModelAccess(store, backendId, create(BackendModelAccessUpdateSchema, { providerId, modelId, enabled }));
    update(engine, engine, "beta", false);
    expect(modelRoutingEnabled(store, engine, engine, "default")).toBe(false);
    expect(modelRoutingEnabled(store, engine, engine, "alpha")).toBe(true);
    expect(modelRoutingEnabled(store, engine, separate, "default")).toBe(true);
    expect(readBackendModelAccess(store, engine).disabledModels).toMatchObject([{ providerId: engine, modelId: "beta" }]);
    update(engine, engine, "default", true);
    expect(modelRoutingEnabled(store, engine, engine, "default")).toBe(false);
    update(engine, engine, "beta", true);
    expect(modelRoutingEnabled(store, engine, engine, "default")).toBe(true);
    update(engine, separate, "beta", false);
    expect(modelRoutingEnabled(store, engine, separate, "default")).toBe(false);
    for (const backend of ["pi", "plugin-acp-not-an-engine"]) {
      update(backend, engine, "beta", false);
      expect(modelRoutingEnabled(store, backend, engine, "default")).toBe(true);
      expect(modelRoutingEnabled(store, backend, engine, "beta")).toBe(false);
    }
  });

  it("persists Provider and model disables independently and retains the restored access revision", () => {
    const store = createStore();
    writeBackendModelAccess(store, "backend-a", create(BackendModelAccessUpdateSchema, {
      providerId: "provider-a",
      enabled: false
    }));
    writeBackendModelAccess(store, "backend-a", create(BackendModelAccessUpdateSchema, {
      providerId: "provider-b",
      modelId: "model-b",
      enabled: false
    }));

    expect(providerRoutingEnabled(store, "backend-a", "provider-a")).toBe(false);
    expect(modelRoutingEnabled(store, "backend-a", "provider-a", "model-a")).toBe(false);
    expect(modelRoutingEnabled(store, "backend-a", "provider-b", "model-b")).toBe(false);
    expect(readBackendModelAccess(store, "backend-a")).toMatchObject({
      disabledProviderIds: ["provider-a"],
      disabledModels: [{ providerId: "provider-b", modelId: "model-b" }]
    });

    writeBackendModelAccess(store, "backend-a", create(BackendModelAccessUpdateSchema, {
      providerId: "provider-a",
      enabled: true
    }));
    expect(providerRoutingEnabled(store, "backend-a", "provider-a")).toBe(true);
    expect(modelRoutingEnabled(store, "backend-a", "provider-b", "model-b")).toBe(false);

    const restrictedRevision = store.findSetting("service", "orchestrator", backendModelAccessSettingKey("backend-a"))!.revision;
    writeBackendModelAccess(store, "backend-a", create(BackendModelAccessUpdateSchema, {
      providerId: "provider-b",
      modelId: "model-b",
      enabled: true
    }));
    const restored = store.findSetting("service", "orchestrator", backendModelAccessSettingKey("backend-a"))!;
    expect(restored.value).toMatchObject({ disabledProviderIds: [], disabledModels: [] });
    expect(restored.revision).toBeGreaterThan(restrictedRevision);
    expect(modelRoutingEnabled(store, "backend-a", "provider-b", "model-b")).toBe(true);
  });

  it("keeps Backend namespaces isolated", () => {
    const store = createStore();
    writeBackendModelAccess(store, "backend-a", create(BackendModelAccessUpdateSchema, {
      providerId: "provider",
      enabled: false
    }));

    expect(providerRoutingEnabled(store, "backend-a", "provider")).toBe(false);
    expect(providerRoutingEnabled(store, "backend-b", "provider")).toBe(true);
  });
});

function createStore(): OperationalStore {
  const root = mkdtempSync(join(tmpdir(), "joko-model-access-"));
  let now = 1_000;
  const store = new OperationalStore(join(root, "operational.sqlite"), { now: () => ++now });
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return store;
}
