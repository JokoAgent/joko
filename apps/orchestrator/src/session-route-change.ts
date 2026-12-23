import type { SessionDescriptor } from "@joko/core";
import { RUNTIME_ROUTE_ACTORS, type OperationalStore, type RuntimeRouteActor } from "@joko/store";
import type { SessionRuntimeProfile } from "./session-runtime-control.js";

const scope = "session.last-applied-route";
type Route = Pick<SessionRuntimeProfile, "backendId" | "modelId" | "providerId">;
type Endpoint = { harness: string; model: string; provider_id: string };

function endpoint(profile: Route): Endpoint {
  return { harness: profile.backendId, model: profile.modelId, provider_id: profile.providerId };
}

function same(left: Endpoint, right: Endpoint): boolean {
  return left.harness === right.harness && left.model === right.model && left.provider_id === right.provider_id;
}

function readEndpoint(value: unknown): Endpoint | undefined {
  if (!value || typeof value !== "object") return;
  const { harness, model, provider_id } = value as Endpoint;
  if (![harness, model, provider_id].every(id => typeof id === "string" && id.trim() && id.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(id))) return;
  return { harness, model, provider_id };
}

function boundary(store: OperationalStore, id: string) {
  return store.findSessionResetBoundary(id)?.revision.toString() ?? null;
}

/** Record only the effective selection. Pending suggestions and failed candidates never reach this writer. */
export function recordAppliedRoute(store: OperationalStore, session: SessionDescriptor, by: RuntimeRouteActor,
  previous: Route | undefined, current: Route | undefined, at: number): void {
  if (!previous || !current) return;
  const from = endpoint(previous), to = endpoint(current);
  if (same(from, to)) return;
  store.setSetting("service", scope, session.id, { format: 1, createdAt: session.createdAt,
    reset: boundary(store, session.id), at: new Date(at).toISOString(), by, from, to });
}

/** A temporary override may have retired since the last durable observation. */
export function lastAppliedRoute(store: OperationalStore, session: SessionDescriptor, current: Route) {
  const value = store.findSetting<Record<string, unknown>>("service", scope, session.id)?.value;
  if (!value || value["format"] !== 1 || value["createdAt"] !== session.createdAt
    || value["reset"] !== boundary(store, session.id)) return;
  const at = value["at"], by = RUNTIME_ROUTE_ACTORS.find(actor => actor === value["by"]);
  const from = readEndpoint(value["from"]), to = readEndpoint(value["to"]);
  if (!from || !to || !by || !same(to, endpoint(current)) || same(from, to)
    || typeof at !== "string" || at.length !== 24 || !Number.isFinite(Date.parse(at))) return;
  return { at, by, reason: null, from, to };
}
