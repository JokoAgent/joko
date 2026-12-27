import { ModelSourceKind, type ModelSourceDescriptor } from "@joko/contracts";
import type { ModelSourceView, ModelView, SessionView } from "./model.js";

/** Task context receipts belong to the executing model, including its original device. */
export function sessionContextRouteKey(session: SessionView): string {
  const model = session.model, source = model?.source;
  return JSON.stringify([session.targetId, session.backendId, model?.backendId, model?.providerId, model?.modelId,
    source?.kind, source?.nodeId, source?.nativeAdapterKind, source?.grouped, model?.contextWindow, model?.ownerWorkingContextTokens]);
}

export function projectModelSourceView(source: ModelSourceDescriptor | undefined): ModelSourceView | undefined {
  if (!source) return undefined;
  const kind = source.kind === ModelSourceKind.LOCAL ? "local" : source.kind === ModelSourceKind.DEVICE ? "device"
    : source.kind === ModelSourceKind.SHARE ? "share" : source.kind === ModelSourceKind.GROUP ? "group" : undefined;
  if (!kind || !source.displayName || !Number.isSafeInteger(source.groupMemberCount) || source.groupMemberCount < 0) return undefined;
  return { kind, displayName: source.displayName, nodeId: source.nodeId, nodeName: source.nodeName,
    nativeAdapterKind: source.nativeAdapterKind, groupMemberCount: source.groupMemberCount, grouped: source.grouped,
    ...(kind === "device" ? { duplicateSubscriptionSource: source.duplicateSubscriptionSource, coveredSubscriptionSource: source.coveredSubscriptionSource } : {}) };
}

/** Every display row retains its complete route; names and model IDs never
 * establish equivalence between two computers or two grants. */
export function modelSourceLabel(model: Pick<ModelView, "providerName" | "source">): string {
  const source = model.source;
  if (!source) return model.providerName;
  return [source.displayName, source.nodeName, source.nativeAdapterKind,
    source.groupMemberCount > 0 ? `×${source.groupMemberCount}` : undefined].filter(Boolean).join(" · ");
}

export function modelSourceSelectable(model: Pick<ModelView, "source">): boolean {
  return model.source?.grouped !== true;
}
