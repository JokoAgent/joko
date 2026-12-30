import { networkHash, type OperationalStore, type PendingRuntimeHandoff } from "@joko/store";
import { captureCompanionSource, type CompanionRouting } from "./partner-network-models.js";
import { SessionHelperError } from "./session-helper-error.js";
import { helperProviderDevice, type HelperModelCatalog } from "./session-helper-models.js";
import type { SessionRuntimePatch, SessionRuntimeProfile } from "./session-runtime-control.js";

type Route = Pick<SessionRuntimeProfile, "backendId" | "providerId" | "modelId">;
type SourceProof = NonNullable<PendingRuntimeHandoff["modelSource"]>;
type RuntimeCatalog = (controller: string, device: string) => HelperModelCatalog | undefined;

const unavailable = () => new SessionHelperError("ROUTE_UNAVAILABLE",
  "Refresh the available model computers and select one authorized source for this model.");

/** Only the model supply moves. The original task, project and owner stay
 * together, and the device relation or received grant must survive dispatch. */
export class TaskModelComputers {
  constructor(readonly store: OperationalStore, readonly routing: () => CompanionRouting, readonly catalog: RuntimeCatalog) {}

  location(backendId: string) {
    const backend = this.store.getBackend(backendId).descriptor;
    if (backend.adapterKind !== "hosted") return { device: "local", engine: backend.adapterKind };
    const entry = this.routing().hosted?.groupCatalog().find(row => row.backendId === backendId);
    if (!entry || !entry.catalog.nativeAdapterKind) throw unavailable();
    return { device: helperProviderDevice(entry), engine: entry.catalog.nativeAdapterKind };
  }

  select(controller: string, device: string, patch: SessionRuntimePatch, base?: Pick<Route, "backendId"> & Partial<Route>) {
    const backendId = patch.backendId ?? base?.backendId, modelId = patch.modelId ?? base?.modelId;
    if (!backendId || !modelId) throw unavailable();
    const from = this.location(backendId);
    const catalog = this.catalog(controller, device);
    if (!catalog || (catalog.paired?.deviceId ?? "local") !== device) throw unavailable();
    const providerId = patch.providerId === undefined && (from.engine === "plugin-acp" || from.device === device && !patch.backendId
      && modelId === base?.modelId) ? base?.providerId : patch.providerId;
    const choices = catalog.choices.flatMap(({ select }) => {
      if (!("model" in select) || select.provider_device_id !== device || select.model !== modelId
        || providerId != null && select.provider_id !== providerId
        || from.device === device && select.agent_kind !== backendId
        || this.location(select.agent_kind).engine !== from.engine) return [];
      return [{ backendId: select.agent_kind, providerId: select.provider_id, modelId }];
    });
    const route = choices[0];
    if (!route || choices.length !== 1) throw unavailable();
    const check = catalog.captureDirect(route.backendId, route.providerId, route.modelId);
    return { route, check };
  }

  capture(controllerDeviceId: string, profile: Route) {
    const { backendId, providerId, modelId } = profile;
    try {
      const routing = this.routing(), directory = routing.hosted?.groupCatalog();
      const entry = directory?.find(row => row.backendId === backendId);
      if (!entry) throw unavailable();
      const source = captureCompanionSource(this.store, routing, controllerDeviceId, { backendId, providerId, modelId, fastMode: false }, directory);
      if (!source) throw unavailable();
      source.check();
      const key = networkHash([source.key, entry.catalog.nativeAdapterKind, String(entry.catalog.instanceGeneration), providerId, modelId]);
      return { proof: { controllerDeviceId, key }, check: source.check };
    } catch { throw unavailable(); }
  }

  assertCurrent(proof: SourceProof, profile: Route) {
    if (this.capture(proof.controllerDeviceId, profile).proof.key !== proof.key) throw unavailable();
  }
}
