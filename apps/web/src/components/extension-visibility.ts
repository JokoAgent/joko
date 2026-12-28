import { useLayoutEffect, useSyncExternalStore } from "react";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import type { ExtensionCatalogEntryView } from "../model.js";

export const regions = ["workspace", "sidebar", "header", "messages", "composer", "tools", "windowControls"] as const;
type Region = typeof regions[number];
type Request = { readonly visible?: boolean; readonly regions?: Partial<Record<Region, boolean>> };
type NativeControl = (request: { visible?: boolean; windowControls?: boolean }) => Promise<boolean>;
const windows = new WeakMap<Document, PluginVisibility>();
const unavailable = { ok: false, errorCode: "UNAVAILABLE" } as const;

function valid(value: unknown): value is Request {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype
    || Object.keys(value).some(key => key !== "visible" && key !== "regions")
    || "visible" in value && typeof value.visible !== "boolean") return false;
  if (!("regions" in value)) return true;
  const patch = value.regions;
  return !!patch && typeof patch === "object" && Object.getPrototypeOf(patch) === Object.prototype
    && Object.keys(patch).length > 0 && Object.entries(patch).every(([key, shown]) =>
      regions.some(region => region === key) && typeof shown === "boolean");
}

export function visibilityOwner(controller: AppController, entry: ExtensionCatalogEntryView) {
  if (controller.state.sessionAccess?.role === "guest" || entry.owner.kind !== "resource"
    || !entry.installed || !entry.enabled || !entry.hostUi || entry.setup.state !== "ready") return undefined;
  const connection = authenticatedConnectionKey(controller.state);
  return connection && JSON.stringify([connection, controller.state.activeProfile?.endpointPublicKey, entry.id,
    entry.owner.resourceId, entry.owner.resourceRevision.toString(), entry.owner.discoveredRevision, entry.revision.toString()]);
}

function buttons(hidden: ReadonlyMap<Region, string>) {
  return !hidden.has("workspace") && !hidden.has("windowControls");
}

/** These are window-local, revocable masks. The user's layout preferences
 * and other plugins' unrelated masks survive a view being retired. */
export class PluginVisibility {
  #hidden = new Map<Region, string>();
  #windowOwner?: string;
  #generation = 0;
  #pending = false;
  #native?: NativeControl;
  readonly #changed = new Set<() => void>();
  constructor(readonly document: Document) {}
  readonly subscribe = (changed: () => void) => {
    this.#changed.add(changed);
    return () => { this.#changed.delete(changed); };
  };
  readonly snapshot = () => this.#hidden;
  #publish(hidden: Map<Region, string>) {
    this.#hidden = hidden;
    const root = this.document.documentElement;
    if (hidden.size) root.dataset.pluginHidden = [...hidden.keys()].join(" ");
    else delete root.dataset.pluginHidden;
    for (const listener of this.#changed) listener();
  }

  async apply(owner: string, value: unknown, authorize: () => Promise<boolean>, current: () => boolean, native?: NativeControl) {
    if (!valid(value)) return { ok: false, errorCode: "INVALID_REQUEST" };
    if (this.#pending) return { ok: false, errorCode: "BUSY" };
    if (value.visible !== undefined && !native) return unavailable;
    const generation = this.#generation;
    this.#pending = true;
    try {
      if (!await authorize() || generation !== this.#generation || !current()) return unavailable;
      const hidden = new Map(this.#hidden);
      for (const key of regions) {
        const shown = value.regions?.[key];
        if (shown === false) hidden.set(key, owner);
        else if (shown === true) hidden.delete(key);
      }
      const controls = buttons(hidden);
      const syncControls = controls !== buttons(this.#hidden);
      const visible = native ? await native({
        ...(value.visible === undefined ? {} : { visible: value.visible }),
        ...(syncControls && { windowControls: controls })
      }) : this.document.visibilityState === "visible";
      if (generation !== this.#generation || !current()) {
        if (native && (value.visible === false || syncControls))
          await native({ ...(value.visible === false && { visible: true }), windowControls: buttons(this.#hidden) });
        return unavailable;
      }
      if (native) this.#native = native;
      if (value.visible !== undefined) this.#windowOwner = value.visible ? undefined : owner;
      if (value.regions) this.#publish(hidden);
      return { ok: true, result: { visible, regions: Object.fromEntries(regions.map(key => [key, !hidden.has(key)])) } };
    } catch { return unavailable; }
    finally { this.#pending = false; }
  }

  reconcile(valid: ReadonlySet<string>) {
    const hidden = new Map([...this.#hidden].filter(([, owner]) => valid.has(owner)));
    const show = !!this.#windowOwner && !valid.has(this.#windowOwner);
    if (!show && hidden.size === this.#hidden.size) return;
    this.#generation++;
    if (show) this.#windowOwner = undefined;
    if (show || buttons(hidden) !== buttons(this.#hidden))
      void this.#native?.({ ...(show && { visible: true }), windowControls: buttons(hidden) }).catch(() => undefined);
    this.#publish(hidden);
  }
  readonly reset = () => { this.#generation++; this.reconcile(new Set()); };
}

export function windowVisibility(document: Document) {
  let store = windows.get(document);
  if (!store) { store = new PluginVisibility(document); windows.set(document, store); }
  return store;
}

export function usePluginVisibility(controller: AppController) {
  const store = windowVisibility(document);
  const hidden = useSyncExternalStore(store.subscribe, store.snapshot);
  const { activeProfile, connectionGeneration, connectionState, snapshot, sessionAccess } = controller.state;
  useLayoutEffect(() => {
    const owners = new Set<string>();
    for (const entry of snapshot.extensions ?? []) {
      const key = visibilityOwner(controller, entry);
      if (key) owners.add(key);
    }
    store.reconcile(owners);
  }, [store, activeProfile, connectionGeneration, connectionState, sessionAccess?.role, snapshot.extensions, snapshot.generation]);
  useLayoutEffect(() => {
    window.addEventListener("pagehide", store.reset);
    return () => { window.removeEventListener("pagehide", store.reset); store.reset(); };
  }, [store]);
  return { hidden, reset: store.reset };
}
