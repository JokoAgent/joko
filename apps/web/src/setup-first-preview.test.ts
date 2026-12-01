import { create } from "@bufbuild/protobuf";
import { GitSafetyMode, SetupBuiltinCredentialSchema, SetupPluginCredentialSchema, SetupSettingsOverridesSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { firstPortablePreview } from "./setup-first-preview.js";
import { createSetupMigrationPlan } from "./setup-migration.js";
import type { ConnectionProfile } from "./model.js";

const profiles = ["offline", "retired", "configured", "available", "extra"].map((id): ConnectionProfile =>
  ({ id, deviceId: id, serverId: id, name: id, origin: "https://" + id + ".example" }));
const source = create(SetupSettingsOverridesSchema, { gitSafety: { mode: GitSafetyMode.OFF } });
const submit = vi.fn();
const plan = (same = false) => createSetupMigrationPlan({ sourceOwner: "origin", source,
  destination: same ? source : create(SetupSettingsOverridesSchema, { gitSafety: {} }), assertCurrent() {}, readSource: async () => source, submit });

it("reads at most three available sources without applying settings or disclosing a retired owner's preview", async () => {
  const ready = plan(), unchanged = plan(true), signal = new AbortController().signal;
  const preview = vi.fn(async (id: string) => {
    if (id === "retired") throw new Error("The paired source was revoked.");
    return id === "available" ? ready : unchanged;
  });
  const api = { sources: profiles, preview };
  await expect(firstPortablePreview(api, signal, () => {}, id => id === "offline")).resolves.toEqual({ sourceId: "available", plan: ready });
  expect(preview.mock.calls).toEqual(["retired", "configured", "available"].map(id => [id, signal, true]));
  preview.mockClear();
  await expect(firstPortablePreview(api, signal, () => {}, () => false)).resolves.toBeUndefined();
  expect(preview.mock.calls).toHaveLength(3);
  let valid = true;
  await expect(firstPortablePreview({ sources: profiles, preview: async () => { valid = false; return ready; } }, signal,
    () => { if (!valid) throw new Error("Destination changed"); }, () => false)).rejects.toThrow("Destination changed");
  expect(submit).not.toHaveBeenCalled();
});

it("offers a first preview for an approved-transfer candidate and skips unavailable or already saved credentials", async () => {
  const transfer = vi.fn(async () => ({ state: "applied" as const }));
  const builtin = create(SetupBuiltinCredentialSchema, { displayName: "Image key" });
  const plugin = create(SetupPluginCredentialSchema, { displayName: "Plugin key" });
  const unchanged = plan(true), signal = new AbortController().signal;
  for (const candidate of [
    { ...unchanged, builtinCredentials: [{ credential: builtin, status: "ready" as const, transfer }] },
    { ...unchanged, pluginCredentials: [{ credential: plugin, status: "ready" as const, transfer }] }
  ]) {
    const preview = vi.fn(async (id: string) => id === "available" ? candidate : { ...unchanged,
      builtinCredentials: [{ credential: builtin, status: "unavailable" as const }],
      pluginCredentials: [{ credential: plugin, status: "saved" as const }] });
    await expect(firstPortablePreview({ sources: profiles, preview }, signal, () => {}, id => id === "offline"))
      .resolves.toEqual({ sourceId: "available", plan: candidate });
  }
  expect(transfer).not.toHaveBeenCalled();
});
