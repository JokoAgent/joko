import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { appDefaultModelRouteId, TaskModelGroupSelectionSchema, type AppDefaultModelRouteValue } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import type { PartnerModelRouteRecord } from "@joko/store";
import { z } from "zod";
import type { AppDefaultModelCoordinator } from "./app-default-model.js";
import type { PartnerManager } from "./partner-manager.js";
import { SessionHelperError } from "./session-helper-error.js";
import { usableModelKey, type HelperModelCatalog } from "./session-helper-models.js";
import type { TaskModelGroups } from "./task-model-groups.js";

export const partnerModelPatch = z.strictObject({
  modelChain: z.array(z.strictObject({ id: z.string().min(1).max(2048), effort: z.string().max(64).optional(),
    fastMode: z.union([z.boolean(), z.literal("ultrafast")]).optional() })).length(1)
});
export interface HelperPartnerModels {
  defaults: AppDefaultModelCoordinator;
  partners: PartnerManager;
  groups?: Pick<TaskModelGroups, "config" | "localFallbackReader" | "captureCardSelection">;
  localModels: () => HelperModelCatalog | undefined;
  providerGeneration: number;
}

const unavailable = () => new SessionHelperError("HOST_NOT_READY", "The current Partner model choices are unavailable.");
const changed = () => new SessionHelperError("PRECONDITION_FAILED", "The application picker, Partner directory or model route changed. Read settings again.");
const invalid = () => new SessionHelperError("INVALID_ARGS", "Choose one enabled local model and supported tuning, or one group without tuning.");
const groupKey = (id: string) => JSON.stringify(["group", id]);
const safeId = (id: string, model = false) => usableModelKey(id, model) && !containsRecognizedCredential(id);
function publicRoute(route: PartnerModelRouteRecord) {
  if (route.taskModelGroupId) return safeId(route.taskModelGroupId) ? { id: groupKey(route.taskModelGroupId) } : { hidden: true };
  return safeId(route.backendId) && safeId(route.providerId) && safeId(route.modelId, true) && (!route.effort || safeId(route.effort))
    ? { id: appDefaultModelRouteId(route), ...(route.effort && { effort: route.effort }), fastMode: route.fastMode } : { hidden: true };
}

function capture(target: HelperPartnerModels | undefined) {
  if (!target) throw unavailable();
  const catalog = target.localModels();
  if (!catalog) throw unavailable();
  const directory = target.partners.directoryModelPolicy();
  const picker = target.defaults.reviewPartnerDefaults();
  const local = new Set(catalog.choices.flatMap(({ select }) => "model" in select && select.provider_device_id === "local"
    ? [appDefaultModelRouteId({ backendId: select.agent_kind, providerId: select.provider_id, modelId: select.model })] : []));
  const models = picker.choices.filter(row => local.has(row.id) && !("hidden" in publicRoute(row)) && row.efforts.every(id => safeId(id)));
  const routes = target.groups?.localFallbackReader();
  const groups = catalog.choices.flatMap(({ select, name }) => {
    if (!("model_group" in select) || !routes || !safeId(select.model_group)) return [];
    const route = routes(select.model_group)?.[0];
    if (!route || "hidden" in publicRoute(route)) return [];
    return [{ id: groupKey(select.model_group), groupId: select.model_group, name, route }];
  });
  const revision = createHash("sha256").update(JSON.stringify([String(directory.revision), picker.generation, picker.current,
    target.providerGeneration, models, groups, String(target.groups?.config.revision)])).digest("hex");
  return { directory, picker, models, groups, revision, catalog };
}

export function readPartnerModel(target: HelperPartnerModels | undefined) {
  const { directory, picker, revision } = capture(target);
  const value = { modelChain: directory.models.map(publicRoute) };
  return { revision, value, overrides: directory.followsAppDefault ? {} : value, followsAppDefault: directory.followsAppDefault,
    followers: directory.followers, defaults: { modelChain: picker.current ? [publicRoute(picker.current)] : [] } };
}

export function partnerModelOptions(target: HelperPartnerModels | undefined, cursor?: string) {
  const { models, groups, revision } = capture(target);
  const [stamp, index] = cursor?.split(".") ?? [];
  if (cursor && stamp !== revision) throw changed();
  const offset = Number(index ?? 0);
  const rows = [...groups.map(({ id, name }) => ({ id, name, group: true })),
    ...models.map(({ instanceGeneration: _instance, defaultVisible: _visible, ...row }) => row)];
  if (offset > rows.length || offset % 32) throw invalid();
  return { options: rows.slice(offset, offset + 32), ...(offset + 32 < rows.length && { nextCursor: revision + "." + (offset + 32) }) };
}

export function planPartnerModel(target: HelperPartnerModels | undefined, patch?: z.infer<typeof partnerModelPatch>) {
  if (!target) throw unavailable();
  const { directory, picker, models, groups, catalog } = capture(target);
  const selection = patch?.modelChain[0];
  const group = groups.find(row => row.id === selection?.id);
  let route: PartnerModelRouteRecord, check: () => void;
  if (group && target.groups && selection) {
    if (selection.effort !== undefined || selection.fastMode !== undefined) throw invalid();
    route = { ...group.route, taskModelGroupId: group.groupId };
    check = target.groups.captureCardSelection(create(TaskModelGroupSelectionSchema, { groupId: group.groupId, expectedRevision: target.groups.config.revision }),
      { ...route, effort: route.effort ?? "" });
  } else {
    if (!selection && !picker.current) throw unavailable();
    const id = selection?.id ?? appDefaultModelRouteId(picker.current!);
    const choice = models.find(row => row.id === id);
    if (!choice) throw invalid();
    const tuning: Pick<AppDefaultModelRouteValue, "effort" | "fastMode"> = selection
      ? { effort: selection.effort ?? choice.effort, fastMode: selection.fastMode ?? choice.fastMode } : picker.current!;
    const { effort, fastMode } = tuning;
    if ((choice.efforts.length ? !choice.efforts.includes(effort) : effort !== "")
      || (fastMode === "ultrafast" ? !choice.supportsUltrafastMode : fastMode && !choice.supportsFastMode)) throw invalid();
    route = { backendId: choice.backendId, providerId: choice.providerId, modelId: choice.modelId, ...(effort && { effort }), fastMode };
    check = catalog.captureDirect(choice.backendId, choice.providerId, choice.modelId);
  }
  try { check(); target.partners.validateDirectoryModel(directory.revision, route); }
  catch { throw invalid(); }
  return {
    proposed: { modelChain: [publicRoute(route)], followsAppDefault: !patch, followers: directory.followers },
    commit: () => {
      try { check(); }
      catch { throw changed(); }
      return target.partners.commitDirectoryModel(directory.revision, route, !patch);
    }
  };
}
