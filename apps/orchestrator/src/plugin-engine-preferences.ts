import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  PluginEnginePreferencesSchema, PluginEngineSettingsSchema, type PluginEngineUpdate
} from "@joko/contracts";
import { operationBodyHash, type OperationalStore } from "@joko/store";
import { z } from "zod";
import type { BackendDescriptor } from "@joko/core";
import type { ApprovedExtensionTaskEngine, ExtensionCatalogManager } from "./extension-catalog.js";

const KEY = "plugin-acp.preferences.v1";
const name = z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/u);
const effort = z.object({
  modelId: z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/u),
  effort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"])
});
const preferences = z.object({
  name: name.optional(), hidden: z.boolean(), modelEfforts: z.array(effort).max(200)
}).refine(value => new Set(value.modelEfforts.map(row => row.modelId)).size === value.modelEfforts.length);

export function engineId(approval: ApprovedExtensionTaskEngine): string {
  return `plugin-acp-${createHash("sha256").update(JSON.stringify([approval.extensionId, approval.engine.id])).digest("hex").slice(0, 32)}`;
}

export function approvedPluginEngines(catalog: ExtensionCatalogManager | undefined) {
  return new Map(catalog?.approvedTaskEngines().map(grant => [engineId(grant), grant]));
}

export function readPluginEnginePreferences(store: OperationalStore, id: string) {
  const saved = store.findSetting("backend", id, KEY);
  const parsed = preferences.safeParse(saved ? saved.value : { hidden: false, modelEfforts: [] });
  if (!parsed.success) throw new ConnectError("The saved plugin engine preferences are invalid.", Code.FailedPrecondition);
  return { revision: saved?.revision ?? 0n, value: parsed.data };
}

export function pluginEngineSettings(store: OperationalStore, backend: BackendDescriptor, grant: ApprovedExtensionTaskEngine,
  extensionRevision: bigint) {
  grant.assertCurrent();
  const current = readPluginEnginePreferences(store, backend.id);
  return create(PluginEngineSettingsSchema, {
    declaredName: grant.engine.name,
    editToken: operationBodyHash({ id: backend.id, generation: backend.instanceGeneration, owner: grant.binding,
      extensionRevision, revision: current.revision }),
    preferences: create(PluginEnginePreferencesSchema, current.value)
  });
}

export function savePluginEnginePreferences(store: OperationalStore, backend: BackendDescriptor, input: unknown,
  redact: (text: string) => string) {
  const parsed = preferences.safeParse(input);
  if (!parsed.success || (parsed.data.name !== undefined && redact(parsed.data.name) !== parsed.data.name)) {
    throw new ConnectError("Choose a valid public engine name and model defaults.", Code.InvalidArgument);
  }
  const current = readPluginEnginePreferences(store, backend.id).value;
  for (const row of parsed.data.modelEfforts) {
    // A native model can temporarily disappear. Keep an existing preference dormant,
    // but never introduce a new effort without a current offer from this engine.
    if (current.modelEfforts.some(previous => previous.modelId === row.modelId && previous.effort === row.effort)) continue;
    if (!backend.models.some(model => model.providerId === backend.id && model.modelId === row.modelId
      && model.thinkingLevels.includes(row.effort))) {
      throw new ConnectError("The engine does not currently offer that model effort.", Code.FailedPrecondition);
    }
  }
  if (JSON.stringify(current) !== JSON.stringify(parsed.data)) {
    // Retain a revision even when the last override is removed.
    const { name, hidden, modelEfforts } = parsed.data;
    store.setSetting("backend", backend.id, KEY, { ...(name && { name }), hidden, modelEfforts });
  }
}

export function updatePluginEngine(store: OperationalStore, catalog: ExtensionCatalogManager | undefined, id: string,
  patch: PluginEngineUpdate, redact: (text: string) => string) {
  const grant = approvedPluginEngines(catalog).get(id);
  const backend = store.getBackend(id).descriptor;
  if (!grant || !catalog || backend.health === "unavailable") {
    throw new ConnectError("The approved task engine is unavailable.", Code.FailedPrecondition);
  }
  const current = pluginEngineSettings(store, backend, grant, catalog.get(grant.extensionId).revision);
  if (!patch.editToken || patch.editToken !== current.editToken) {
    throw new ConnectError("Review the current plugin engine settings.", Code.Aborted);
  }
  const next = current.preferences!;
  const { change } = patch;
  switch (change.case) {
    case "name":
      next.name = change.value === "" ? undefined : change.value;
      break;
    case "hidden":
      next.hidden = change.value;
      break;
    case "modelEffort": {
      const { modelId, effort } = change.value;
      if (!modelId || (!effort && !next.modelEfforts.some(row => row.modelId === modelId))) {
        throw new ConnectError("Choose a saved default to reset.", Code.InvalidArgument);
      }
      next.modelEfforts = next.modelEfforts.filter(row => row.modelId !== modelId);
      if (effort) next.modelEfforts.push(change.value);
      break;
    }
    default: throw new ConnectError("Choose a plugin engine preference.", Code.InvalidArgument);
  }
  savePluginEnginePreferences(store, backend, next, redact);
}
