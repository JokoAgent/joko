import type { AdapterContext, ApprovedSkillSeed } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import type { PiResourceManager, RuntimeResourceCatalogSource, RuntimeTextResourceSeed } from "./resource-manager.js";

export interface HostedAgentSourceResourceCatalogOptions {
  readonly store: OperationalStore;
  readonly resources: PiResourceManager;
  /** Exact local instances configured by the application, keyed by native Adapter kind. */
  readonly nativeBackends: ReadonlyMap<string, string>;
  readonly allowedSkillIds?: (context: AdapterContext) => ReadonlySet<string> | undefined;
}

/** Native text approval follows the original node's catalog. A model on a
 * paired node supplies neither resource approval nor personal configuration. */
export class HostedAgentSourceResourceCatalog {
  constructor(private readonly options: HostedAgentSourceResourceCatalogOptions) {}

  async text(context: AdapterContext, nativeKind: string): Promise<readonly RuntimeTextResourceSeed[]> {
    return this.options.resources.runtimeTextSnapshot(context.target.backendId, context.target.id, context.signal,
      this.options.allowedSkillIds?.(context), context, this.#source(context, nativeKind));
  }

  async skills(context: AdapterContext, signal: AbortSignal, nativeKind: string): Promise<readonly ApprovedSkillSeed[]> {
    return this.options.resources.runtimeSkillSnapshot(context.target.backendId, context.target.id, signal,
      this.options.allowedSkillIds?.(context), context, this.#source(context, nativeKind));
  }

  #source(context: AdapterContext, nativeKind: string): RuntimeResourceCatalogSource | undefined {
    const direct = this.options.nativeBackends.get(nativeKind);
    const expectedKind = direct !== undefined ? nativeKind : nativeKind === ACP_ENGINE_KIND ? "pi" : undefined;
    const backendId = direct ?? (expectedKind !== undefined ? this.options.nativeBackends.get(expectedKind) : undefined);
    if (backendId === undefined || expectedKind === undefined) return undefined;
    const assertCurrent = () => {
      context.signal.throwIfAborted();
      if (this.options.store.getBackend(backendId).descriptor.adapterKind !== expectedKind) {
        throw new Error("The original native resource catalog owner changed.");
      }
    };
    assertCurrent();
    return { backendId, assertCurrent };
  }
}
