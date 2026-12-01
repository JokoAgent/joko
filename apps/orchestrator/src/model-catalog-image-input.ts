import { createHash } from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";
import type { BackendDescriptor } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import { z } from "zod";
import type { ModelRouteTarget } from "./model-working-context.js";

const settingKey = "settings.model_catalog_overrides";
const routeId = z.string().min(1).max(512).refine(value => value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value));
const target = z.object({ backendId: routeId, providerId: routeId, modelId: routeId });
const identifiedPatch = z.object({ target });
const patch = z.object({ target: target.strict(), imageInput: z.boolean() }).strict();
const document = z.object({ format: z.literal(1), patches: z.array(z.unknown()).max(4096) }).strict();
type Patch = z.infer<typeof patch>;
export type CatalogImageInputPatch = { readonly target: ModelRouteTarget; readonly imageInput: boolean };
export const catalogTargetKey = (route: ModelRouteTarget) => JSON.stringify([route.backendId, route.providerId, route.modelId]);
const conflict = () => new ConnectError("The model capability changed. Read the current model settings before retrying.", Code.Aborted);
function validateRoutes(routes: readonly ModelRouteTarget[]) {
  if (!routes.length || routes.length > 3 || new Set(routes.map(route => route.backendId)).size !== routes.length || routes.some(route => !target.safeParse(route).success
    || route.providerId !== routes[0]!.providerId)) throw new ConnectError("Choose distinct routes for the same supplier model.", Code.InvalidArgument);
}

/** Supplier capability corrections live above Provider declarations. A missing entry follows the current declaration. */
export class ModelCatalogImageInput {
  readonly #refreshing = new Map<string, { readonly target: ModelRouteTarget; readonly value: boolean | undefined }>();
  constructor(readonly store: OperationalStore, readonly ownerId: string,
    readonly canProject: (backendId: string, providerId: string) => boolean, readonly providerRevision?: (providerId: string) => bigint | undefined) {}

  snapshot() {
    const stored = this.store.findSetting<unknown>("service", this.ownerId, settingKey);
    const patches = new Map<string, Patch>(), quarantined: unknown[] = [], blocked = new Set<string>();
    if (!stored) return { revision: 0n, patches: [] as Patch[], quarantined, blocked };
    const data = document.safeParse(stored.value);
    if (!data.success) throw new ConnectError("The saved model catalog overrides are invalid.", Code.DataLoss);
    for (const raw of data.data.patches) {
      const row = patch.safeParse(raw), identity = row.success ? row : identifiedPatch.safeParse(raw);
      if (!identity.success) { quarantined.push(raw); continue; }
      const key = catalogTargetKey(identity.data.target), previous = patches.get(key);
      if (row.success && !previous && !blocked.has(key)) { patches.set(key, row.data); continue; }
      if (previous) { quarantined.push(previous); patches.delete(key); }
      quarantined.push(raw); blocked.add(key);
    }
    return { revision: stored.revision, patches: [...patches.values()], quarantined, blocked };
  }

  portable(saved = this.snapshot()): CatalogImageInputPatch[] {
    const allowed = new Map<string, boolean>();
    return saved.patches.filter(row => {
      const { backendId, providerId } = row.target, key = JSON.stringify([backendId, providerId]);
      if (!allowed.has(key)) allowed.set(key, this.canProject(backendId, providerId));
      return allowed.get(key);
    });
  }

  choice(route: ModelRouteTarget) {
    const key = catalogTargetKey(route), pending = this.#refreshing.get(key);
    const choice = pending ? pending.value : this.snapshot().patches.find(row => catalogTargetKey(row.target) === key)?.imageInput;
    return choice !== undefined && this.canProject(route.backendId, route.providerId) ? choice : undefined;
  }

  inspect(routes: readonly ModelRouteTarget[]) {
    validateRoutes(routes);
    const stored = this.snapshot(), backends = this.store.listBackends().map(row => row.descriptor);
    const sources = routes.map(route => {
      const backend = backends.find(row => row.id === route.backendId), model = backend?.models.find(row => row.providerId === route.providerId && row.modelId === route.modelId);
      return { route, generation: backend?.instanceGeneration, logicalId: model?.logicalId ?? model?.modelId,
        declared: model?.declaredSupportsImages ?? model?.declaredInputModalities?.includes("image"),
        configurable: !!model && !stored.blocked.has(catalogTargetKey(route)) && backend?.health !== "unavailable"
          && this.canProject(route.backendId, route.providerId) && backend?.capabilities.get("input.image")?.supported === true };
    });
    const logicalIds = new Set(sources.map(row => row.logicalId).filter(id => id !== undefined));
    if (logicalIds.size > 1) throw new ConnectError("The selected routes belong to different models.", Code.InvalidArgument);
    const values = routes.map(route => stored.patches.find(row => catalogTargetKey(row.target) === catalogTargetKey(route))?.imageInput);
    const effective = values.map((value, i) => value ?? sources[i]?.declared);
    const sourceRevision = createHash("sha256").update(JSON.stringify([this.ownerId, this.providerRevision?.(routes[0]!.providerId)?.toString(),
      sources.map(row => [catalogTargetKey(row.route), row.generation, row.logicalId, row.declared, row.configurable])])).digest("hex");
    return { enabled: values[0], mixed: values.some(value => value !== values[0]), defaultEnabled: sources[0]?.declared,
      mixedDefaults: sources.some(row => row.declared !== sources[0]?.declared), effectiveMixed: effective.some(value => value !== effective[0]),
      canConfigure: sources.every(row => row.configurable), revision: stored.revision, sourceRevision };
  }

  capture(backendId: string): ReadonlyMap<string, boolean> {
    const choices = new Map(this.portable().filter(row => row.target.backendId === backendId)
      .map(row => [JSON.stringify([row.target.providerId, row.target.modelId]), row.imageInput]));
    for (const { target, value } of this.#refreshing.values()) {
      if (target.backendId !== backendId || !this.canProject(backendId, target.providerId)) continue;
      const key = JSON.stringify([target.providerId, target.modelId]);
      if (value === undefined) choices.delete(key); else choices.set(key, value);
    }
    return choices;
  }

  project(descriptor: BackendDescriptor) {
    if (!descriptor.capabilities.get("input.image")?.supported) return descriptor;
    const overrides = this.capture(descriptor.id);
    if (!overrides.size) return descriptor;
    return { ...descriptor, models: descriptor.models.map(model => {
      const value = overrides.get(JSON.stringify([model.providerId, model.modelId]));
      return value === undefined ? model : { ...model, supportsImages: value };
    }) };
  }

  importPatches(rows: readonly CatalogImageInputPatch[], customized = rows.length > 0) {
    if (!customized && !rows.length || rows.length > 4096 || rows.some(row => !target.safeParse(row.target).success || typeof row.imageInput !== "boolean")
      || new Set(rows.map(row => catalogTargetKey(row.target))).size !== rows.length) throw new ConnectError("Invalid catalog capability patches.", Code.InvalidArgument);
    const saved = this.snapshot();
    if (saved.revision !== 0n) return { appliedFields: 0, retainedFields: 1 };
    if (rows.some(row => !this.canProject(row.target.backendId, row.target.providerId))) {
      throw new ConnectError("The destination does not own every selected model capability.", Code.PermissionDenied);
    }
    // Cindy's portable patches section is a single explicit field. Dormant targets do not create routes.
    this.write(rows.map(row => ({ target: target.parse(row.target), imageInput: row.imageInput })));
    return { appliedFields: 1, retainedFields: 0 };
  }

  async set(operationId: string, connectionId: string | undefined, routes: readonly ModelRouteTarget[], value: boolean | undefined,
    revision: bigint, sourceRevision: string, assertOwner: () => void,
    refresh: (targets: readonly ModelRouteTarget[], check: () => void, restoring?: boolean) => Promise<void>) {
    validateRoutes(routes);
    if (!routeId.safeParse(operationId).success || !/^[0-9a-f]{64}$/u.test(sourceRevision)) throw new ConnectError("Invalid model capability observation.", Code.InvalidArgument);
    const normalized = routes.map(route => target.parse(route));
    const keys = new Set(normalized.map(catalogTargetKey));
    const operation = { id: operationId, connectionId, kind: "set_model_image_input_override",
      body: { kind: "set_model_image_input_override", ownerId: this.ownerId, routes: normalized, choice: value ?? null, revision: String(revision), sourceRevision } };
    const commit = () => {
      const receipt = this.store.runOperation(operation, () => {
        assertCurrent();
        const patches = this.snapshot().patches.filter(row => !keys.has(catalogTargetKey(row.target)));
        if (value !== undefined) patches.push(...normalized.map(route => ({ target: route, imageInput: value })));
        this.write(patches);
        const observed = this.inspect(routes);
        return { ...observed, revision: String(observed.revision) };
      }).value;
      return { ...receipt, revision: BigInt(receipt.revision) };
    };
    const assertCurrent = (): void => {
      assertOwner();
      const observed = this.inspect(routes);
      if (observed.sourceRevision !== sourceRevision || observed.revision !== revision) throw conflict();
      const blocked = this.snapshot().blocked;
      if (routes.some(route => blocked.has(catalogTargetKey(route)))) throw new ConnectError("The saved model correction needs repair.", Code.FailedPrecondition);
      if (routes.some(route => !this.canProject(route.backendId, route.providerId))) throw new ConnectError("The model catalog belongs to another runtime owner.", Code.PermissionDenied);
      if (value !== undefined && !observed.canConfigure) throw new ConnectError("The model's native image input is unavailable.", Code.FailedPrecondition);
    };
    assertOwner();
    if (this.store.findOperation(operationId)) return commit();
    assertCurrent();
    if ([...keys].some(key => this.#refreshing.has(key))) throw conflict();
    for (const route of normalized) this.#refreshing.set(catalogTargetKey(route), { target: route, value });
    try {
      await refresh(normalized, assertCurrent);
      return commit();
    } catch (error) {
      for (const key of keys) this.#refreshing.delete(key);
      try { await refresh(normalized, () => {}, true); } catch { /* The next admission also rechecks the committed capability. */ }
      throw error;
    } finally {
      // Only remove this request's staged values. A newer request may have started during compensation.
      for (const route of normalized) {
        const key = catalogTargetKey(route);
        if (this.#refreshing.get(key)?.target === route) this.#refreshing.delete(key);
      }
    }
  }

  private write(patches: readonly Patch[]) {
    const rows = [...patches, ...this.snapshot().quarantined];
    if (rows.length > 4096) throw new ConnectError("Too many model capability patches.", Code.ResourceExhausted);
    this.store.setSetting("service", this.ownerId, settingKey, { format: 1, patches: rows });
  }
}
