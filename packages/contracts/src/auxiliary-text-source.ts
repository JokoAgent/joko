import { create } from "@bufbuild/protobuf";
import { ModelRouteRefSchema, type ModelRouteRef } from "./gen/joko/v1/settings_pb.js";

export interface AuxiliaryTextReference {
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly nativeAccount?: true;
  readonly taskModelGroupId?: string;
  /** A client must return the revision of the catalog it actually displayed. */
  readonly sourceRuntimeRevision?: string;
}

export function auxiliaryTextRouteKey(route: AuxiliaryTextReference): string {
  return JSON.stringify(route.taskModelGroupId !== undefined ? ["group", route.taskModelGroupId]
    : [route.backendId, route.providerId, route.modelId, ...(route.nativeAccount ? ["native"] : [])]);
}

const invalid = () => new RangeError("Invalid or stale auxiliary text source.");

export function assertAuxiliaryTextReference(route: AuxiliaryTextReference) {
  const valid = (value: string, maximum: number) => typeof value === "string" && value.length > 0
    && value.length <= maximum && !/[\s\u0000-\u001f\u007f]/u.test(value);
  if (route.taskModelGroupId !== undefined) {
    if (route.nativeAccount !== undefined || typeof route.taskModelGroupId !== "string" || !route.taskModelGroupId
      || route.taskModelGroupId.length > 96 || route.taskModelGroupId.trim() !== route.taskModelGroupId
      || /[\p{Cc}\u2028\u2029]/u.test(route.taskModelGroupId)
      || route.backendId !== "" || route.providerId !== "" || route.modelId !== "") throw invalid();
  } else if (route.nativeAccount !== undefined && route.nativeAccount !== true
    || !valid(route.backendId, 128) || !valid(route.providerId, 128) || !valid(route.modelId, 256)) throw invalid();
}

export function toAuxiliaryTextRef(route: AuxiliaryTextReference, runtimeRevision = route.sourceRuntimeRevision): ModelRouteRef {
  assertAuxiliaryTextReference(route);
  const direct = { backendId: route.backendId, providerId: route.providerId, modelId: route.modelId };
  if (!route.nativeAccount && route.taskModelGroupId === undefined) return create(ModelRouteRefSchema, direct);
  if (!runtimeRevision) throw invalid();
  // Never leave an alternative API-key route for a pre-source reader.
  return create(ModelRouteRefSchema, { auxiliarySource: { runtimeRevision, source: route.taskModelGroupId !== undefined
    ? { case: "taskModelGroupId", value: route.taskModelGroupId }
    : { case: "nativeAccount", value: direct } } });
}

export function fromAuxiliaryTextRef(route: ModelRouteRef, expectedRuntimeRevision: string): AuxiliaryTextReference {
  const { backendId, providerId, modelId, auxiliarySource } = route;
  if (!auxiliarySource) {
    assertAuxiliaryTextReference(route);
    return { backendId, providerId, modelId };
  }
  const { source, runtimeRevision } = auxiliarySource;
  if (backendId || providerId || modelId || !runtimeRevision || expectedRuntimeRevision !== runtimeRevision) throw invalid();
  if (source.case === "taskModelGroupId") {
    const group = { backendId, providerId, modelId, taskModelGroupId: source.value, sourceRuntimeRevision: runtimeRevision };
    assertAuxiliaryTextReference(group);
    return group;
  }
  if (source.case !== "nativeAccount") throw invalid();
  assertAuxiliaryTextReference(source.value);
  return { backendId: source.value.backendId, providerId: source.value.providerId, modelId: source.value.modelId,
    nativeAccount: true, sourceRuntimeRevision: runtimeRevision };
}
