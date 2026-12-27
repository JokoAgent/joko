import { createHash } from "node:crypto";
import { containsRecognizedCredential } from "@joko/core";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import { z } from "zod";
import type { AuxiliaryTextRouting } from "./auxiliary-text-routing.js";
import { auxiliaryTextRouteKey, type AuxiliaryTextReference as ModelRouteRef } from "@joko/contracts";
import { SessionHelperError } from "./session-helper-error.js";
import { helperModelLabel, usableModelKey } from "./session-helper-models.js";

export const auxiliaryPatch = z.strictObject({ models: z.array(z.string().regex(/^aux-[a-f0-9]{64}$/u)).max(3) });
const limit = 32;
const changed = () => new SessionHelperError("PRECONDITION_FAILED", "The selected auxiliary route or settings changed. Read the section again.");
const invalid = () => new SessionHelperError("INVALID_ARGS", "Choose up to three distinct available option IDs from the current auxiliary settings.");

function id(model: ModelRouteRef) {
  return "aux-" + createHash("sha256").update(auxiliaryTextRouteKey(model)).digest("hex");
}

function safe({ backendId, providerId, modelId, taskModelGroupId }: ModelRouteRef) {
  if (taskModelGroupId) return usableModelKey(taskModelGroupId) && !containsRecognizedCredential(taskModelGroupId);
  return usableModelKey(backendId) && usableModelKey(providerId) && usableModelKey(modelId, true)
    && ![backendId, providerId, modelId].some(value => containsRecognizedCredential(value));
}

function visible(model: ModelRouteRef) {
  return { id: id(model), ...(safe(model)
    ? model.taskModelGroupId ? { taskModelGroupId: model.taskModelGroupId }
      : { backendId: model.backendId, providerId: model.providerId, modelId: model.modelId, ...(model.nativeAccount && { nativeAccount: true }) }
    : { hidden: true }) };
}

export function readAuxiliaryPreferences(routing?: AuxiliaryTextRouting) {
  if (!routing) throw new SessionHelperError("HOST_NOT_READY", "Auxiliary model settings are unavailable.");
  const state = routing.review();
  const value = { models: state.models.map(id) };
  return { revision: state.reviewRevision, value, overrides: value.models.length ? value : {}, defaults: { models: [] },
    selected: state.models.map(visible), automatic: state.automaticModels.map(visible) };
}

export function auxiliaryOptions(routing: AuxiliaryTextRouting, cursor?: string) {
  const { options, reviewRevision, expansions } = routing.review();
  const [revision, index] = cursor?.split(".") ?? [];
  if (cursor && revision !== reviewRevision) throw changed();
  const offset = Number(index ?? 0);
  const rows = options.filter(row => safe(row.route) && (!row.route.taskModelGroupId || expansions.get(row.route.taskModelGroupId)?.every(safe) !== false));
  if (offset > rows.length || offset % limit) throw invalid();
  return { options: rows.slice(offset, offset + limit).map(row => ({ ...visible(row.route), available: row.available,
    ...(row.sourceName && !containsRecognizedCredential(row.sourceName) && !/[\r\n\u0000-\u001f]/u.test(row.sourceName)
      && { groupName: helperModelLabel(row.sourceName) }) })),
    ...(offset + limit < rows.length && { nextCursor: reviewRevision + "." + (offset + limit) }) };
}

export function planAuxiliaryChange(routing: AuxiliaryTextRouting | undefined, patch?: z.infer<typeof auxiliaryPatch>) {
  if (!routing) throw changed();
  const state = routing.review(), selection = patch?.models ?? [];
  if (new Set(selection).size !== selection.length) throw invalid();
  const models = selection.map(key => {
    const row = state.options.find(item => id(item.route) === key);
    if (!row?.available || !safe(row.route)) throw invalid();
    if (row.route.taskModelGroupId && !state.expansions.get(row.route.taskModelGroupId)?.every(safe)) throw invalid();
    return row.route;
  });
  const assertCurrent = () => {
    if (routing.review().reviewRevision !== state.reviewRevision) throw changed();
  };
  return {
    current: state.models.map(visible),
    proposed: models.map(model => model.taskModelGroupId
      ? { ...visible(model), testModel: visible(state.expansions.get(model.taskModelGroupId)![0]!) } : visible(model)),
    async test(check: () => void, signal?: AbortSignal) {
      check();
      assertCurrent();
      const plan = routing.capture();
      const stillCurrent = () => {
        try { check(); return true; }
        catch { return false; }
      };
      for (const [index, model] of models.entries()) {
        check();
        assertCurrent();
        const status = await routing.testConnection(plan, model, stillCurrent, signal);
        check();
        assertCurrent();
        if (status === "outcome_unknown") {
          throw new SessionHelperError("DELIVERY_UNKNOWN", "The connection test outcome is unknown. Settings were not saved. Do not retry automatically.");
        }
        if (status !== "ok") {
          throw new SessionHelperError("PRECONDITION_FAILED", "Auxiliary connection test " + (index + 1) + " failed. Settings were not saved.");
        }
      }
    },
    commit() {
      assertCurrent();
      routing.replace(models, state.revision);
    },
    invalidate: () => routing.invalidate()
  };
}

/** A connection test can incur provider charges. Claim the original request
 * before dispatch, and never redispatch an interrupted or failed claim. */
export async function testAndCommitAuxiliary<T>(
  store: OperationalStore, connection: ConnectionRecord, operation: { id: string; kind: string; body: object },
  test: () => Promise<void>, commit: () => T
) {
  const claim = store.claimAuthorizedDeferredEffectOperation<T>(connection.id, connection.authKeyDigest, operation);
  if (!claim.claimed) return claim;
  try {
    await test();
    return store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest,
      operation.id, claim.operation.bodyHash, commit);
  } catch (error) {
    store.failEffectOperation(operation.id, claim.operation.bodyHash, new Error("Auxiliary preferences were not saved after a connection test."));
    throw error;
  }
}
