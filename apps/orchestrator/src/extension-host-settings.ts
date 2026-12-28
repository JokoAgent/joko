import { acceptsPluginSetting, EXTENSION_HOST_UI_PERMISSION, type PluginSettingField, type PluginSettingValue } from "@joko/contracts";
import { operationBodyHash, sanitizeForPersistence, type OperationalStore } from "@joko/store";
import { isDeepStrictEqual } from "node:util";
import type { EncryptedCredential, CredentialVault } from "./credential-vault.js";
import type { ExtensionCatalogDescriptor, ExtensionCatalogManager } from "./extension-catalog.js";

export type HostSettingPatch = Readonly<Record<string, PluginSettingValue>>;
export type HostSettingSnapshot = {
  readonly extensionId: string;
  readonly title: string;
  readonly fields: readonly PluginSettingField[];
  readonly revision: string;
  readonly defaults: HostSettingPatch;
  readonly value: HostSettingPatch;
  readonly overrides: HostSettingPatch;
};

export class PluginSettingError extends Error {
  constructor(readonly reason: "invalid" | "changed" | "unavailable") {
    super(reason === "invalid" ? "Use the declared plugin settings and values."
      : reason === "changed" ? "Plugin settings changed. Review them again." : "These plugin settings are unavailable.");
  }
}

function registered(entry: ExtensionCatalogDescriptor) {
  return entry.enabled && entry.installed && entry.owner.kind === "resource" && entry.setup.state === "ready"
    && entry.hostUi?.settings?.length && entry.permissions.some(field => field.id === EXTENSION_HOST_UI_PERMISSION && field.granted);
}

function requirePublic(value: unknown) {
  if (!isDeepStrictEqual(value, sanitizeForPersistence(value))) throw new PluginSettingError("invalid");
}

export class ExtensionHostSettings {
  constructor(private readonly options: {
    store: OperationalStore;
    vault: Pick<CredentialVault, "open" | "seal">;
    catalog: Pick<ExtensionCatalogManager, "get" | "snapshot">;
    validate: (raw: string) => Record<string, unknown>;
    refresh?: () => void;
    notify?: (extensionId: string, assertCurrent: () => void) => void;
  }) {}

  refresh() { this.options.refresh?.(); }

  entries() {
    this.refresh();
    return this.options.catalog.snapshot().entries.flatMap(entry => {
      if (!registered(entry)) return [];
      try {
        requirePublic(this.options.validate(JSON.stringify({ id: entry.id, title: entry.name, fields: entry.hostUi!.settings })));
        return [{ extensionId: entry.id, title: entry.name }];
      } catch { return []; }
    });
  }

  #load(id: string) {
    const { vault, store, validate, catalog } = this.options;
    try {
      const entry = catalog.get(id);
      if (!registered(entry)) throw new PluginSettingError("unavailable");
      const fields = entry.hostUi!.settings!;
      requirePublic(validate(JSON.stringify({ id, title: entry.name, fields })));
      const row = store.findSetting<EncryptedCredential>("service", "extension-runtime-kv", id);
      let data: Record<string, unknown> = {};
      if (row) {
        const saved = JSON.parse(vault.open(row.value, id)) as { version: number; data: unknown };
        if (saved.version !== 1) throw new PluginSettingError("unavailable");
        data = validate(JSON.stringify(saved.data) ?? "");
      }
      const defaults = Object.fromEntries(fields.map(field => [field.id, field.default]));
      requirePublic(defaults);
      const overrides: Record<string, PluginSettingValue> = {};
      for (const field of fields) {
        const value = data[field.id];
        if (Object.hasOwn(data, field.id) && acceptsPluginSetting(field, value)) overrides[field.id] = value;
      }
      requirePublic(overrides);
      const revision = operationBodyHash({ id, installation: entry.owner, catalogRevision: entry.revision,
        entry: entry.hostUi!.extensionEntry, fields, dataRevision: row?.revision ?? 0n });
      const snapshot: HostSettingSnapshot = { extensionId: id, title: entry.name, revision, fields, defaults, overrides,
        value: { ...defaults, ...overrides } };
      return { snapshot, data };
    } catch { throw new PluginSettingError("unavailable"); }
  }

  read(id: string) {
    return this.#load(id).snapshot;
  }

  plan(id: string, revision: string, patch: HostSettingPatch | undefined) {
    const { snapshot, data } = this.#load(id);
    if (snapshot.revision !== revision) throw new PluginSettingError("changed");
    const { fields, defaults } = snapshot;
    if (patch && (!Object.keys(patch).length || Object.entries(patch).some(([key, value]) => {
      const field = fields.find(item => item.id === key);
      return !field || !acceptsPluginSetting(field, value);
    }))) throw new PluginSettingError("invalid");
    // A reset owns exactly this installation's registered fields. Preserve unrelated runtime keys.
    for (const field of fields) {
      if (!patch || !acceptsPluginSetting(field, data[field.id])) delete data[field.id];
    }
    const proposed = patch ? { ...snapshot.value, ...patch } : defaults;
    requirePublic(proposed);
    const raw = JSON.stringify({ ...data, ...patch });
    try { this.options.validate(raw); } catch { throw new PluginSettingError("invalid"); }
    return { snapshot, proposed, commit: () => {
      if (this.read(id).revision !== revision) throw new PluginSettingError("changed");
      const data = this.options.validate(raw);
      this.options.store.setSetting("service", "extension-runtime-kv", id,
        this.options.vault.seal(JSON.stringify({ version: 1, data }), id));
      return this.read(id);
    } };
  }

  committed(snapshot: HostSettingSnapshot, assertCurrent: () => void) {
    this.options.notify?.(snapshot.extensionId, () => {
      assertCurrent();
      if (this.read(snapshot.extensionId).revision !== snapshot.revision) throw new PluginSettingError("changed");
    });
  }
}
