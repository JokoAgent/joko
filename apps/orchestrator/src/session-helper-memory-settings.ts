import { createHash } from "node:crypto";
import { MEMORY_NATIVE_DEFAULT_DISABLED_OPTION, MEMORY_NATIVE_LIVE_LOCAL_OPTION, type BackendDescriptor } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import { backendMemoryRole, type MakerMemoryController } from "./maker-memory.js";
import { SessionHelperError } from "./session-helper-error.js";

const nativeKeys = ["claudeCode", "codex"] as const;
type NativeKey = typeof nativeKeys[number];
type Preferences = { maker: boolean } & Partial<Record<NativeKey, boolean>>;
export interface MemorySettingsProjection {
  memory: MakerMemoryController;
  native: Partial<Record<NativeKey, BackendDescriptor>>;
  hold: (backendId: string) => void;
  refresh: (backendId: string) => Promise<boolean>;
}

function availableNative(target: MemorySettingsProjection) {
  return nativeKeys.flatMap(key => {
    const descriptor = target.native[key];
    if (!descriptor || backendMemoryRole(descriptor) !== "native_auto_memory") return [];
    const { id, instanceGeneration } = descriptor;
    const enabled = !descriptor.capabilities.get("memory.native")?.options?.includes(MEMORY_NATIVE_DEFAULT_DISABLED_OPTION);
    return [{ key, id, instanceGeneration, enabled }];
  });
}

// A Maker toggle also changes suppression of live local native memory. Match
// the Settings operation even for a Backend with no separate assistant field.
function liveLocal(store: OperationalStore) {
  return store.listBackends().map(item => item.descriptor)
    .filter(row => row.capabilities.get("memory.native")?.options?.includes(MEMORY_NATIVE_LIVE_LOCAL_OPTION))
    .map(({ id, instanceGeneration }) => ({ id, instanceGeneration })).sort((a, b) => a.id.localeCompare(b.id));
}

export function readMemoryPreferences(store: OperationalStore, target: MemorySettingsProjection) {
  const { memory } = target, current = memory.settings(), native = availableNative(target);
  const defaults: Preferences = { maker: true };
  const overrides: Partial<Preferences> = current.makerCustomized ? { maker: current.makerEnabled } : {};
  for (const { key, id, enabled } of native) {
    defaults[key] = enabled;
    const saved = current.backendEnabled[id];
    if (saved !== undefined) overrides[key] = saved;
  }
  const revision = createHash("sha256").update(JSON.stringify([String(memory.settingsRevision()), native, liveLocal(store)])).digest("hex");
  return { defaults, overrides, value: { ...defaults, ...overrides }, runtime: { maker: memory.available }, revision };
}

export function checkMemoryPatch(current: Preferences, patch: Partial<Preferences>) {
  if ((patch.maker ?? current.maker) && nativeKeys.some(key => patch[key] !== undefined)) {
    throw new SessionHelperError("INVALID_ARGS", "Set maker to false before changing Claude Code or Codex native memory. No fields changed.");
  }
}

/** Called inside the approved operation. Projection starts only after commit. */
export function commitHelperMemory(store: OperationalStore, target: MemorySettingsProjection, patch?: Partial<Preferences>) {
  const { memory } = target, current = memory.settings(), native = availableNative(target);
  let next = current;
  if (patch) {
    if (patch.maker !== undefined) next = memory.patchedSettings({ makerEnabled: patch.maker }, next);
    for (const { key, id } of native) {
      const backendEnabled = patch[key];
      if (backendEnabled !== undefined) next = memory.patchedSettings({ backendId: id, backendEnabled }, next);
    }
    memory.commitPreferences(next);
  } else {
    // Keep unlisted Backend settings (including Pi digest preferences) and
    // all stored memories. Only reset the fields in the approved snapshot.
    const backendEnabled = { ...current.backendEnabled };
    for (const { id } of native) delete backendEnabled[id];
    memory.commitPreferences(Object.keys(backendEnabled).length ? { format: 1, makerEnabled: true, backendEnabled } : undefined);
  }

  const revision = memory.settingsRevision();
  const ids = liveLocal(store).filter(({ id }) => !patch || patch.maker !== undefined
    || native.some(row => row.id === id && patch[row.key] !== undefined));
  return async (assertCurrent: () => void): Promise<"applied" | "partial" | "deferred"> => {
    const check = () => {
      assertCurrent();
      if (memory.settingsRevision() !== revision) throw new SessionHelperError("PRECONDITION_FAILED", "Memory settings changed. Read them again.");
    };
    check();
    const held: string[] = [];
    for (const { id } of ids) {
      try { target.hold(id); held.push(id); }
      catch { /* Report a partial projection for any failed dispatch hold. */ }
    }
    const refreshed = await memory.reconcileSettingsChange();
    check();
    const results = await Promise.allSettled(held.map(id => target.refresh(id)));
    check();
    if (!refreshed || held.length !== ids.length || results.some(row => row.status === "rejected")) return "partial";
    return results.some(row => row.status === "fulfilled" && row.value) ? "deferred" : "applied";
  };
}
