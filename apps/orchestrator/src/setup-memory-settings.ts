import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { BackendMemoryKind, SetupBackendMemorySettingSchema, SetupMemorySettingsSchema, type SetupMemorySettings } from "@joko/contracts";
import type { BackendDescriptor } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import { backendMemoryRole, MAKER_MEMORY_SETTING_KEY, type MakerMemoryController, type StoredMemorySettings } from "./maker-memory.js";

const families = [
  ["pi", "pi"], ["codex", "codex"], ["claudeCode", "claude-agent-sdk-stdio"]
] as const;

export function setupMemoryOverrides(settings: StoredMemorySettings, backends: readonly BackendDescriptor[]): SetupMemorySettings {
  const result = create(SetupMemorySettingsSchema, { makerEnabled: settings.makerCustomized ? settings.makerEnabled : undefined });
  for (const [field, adapterKind] of families) {
    const matches = backends.filter(backend => backend.adapterKind === adapterKind && backendMemoryRole(backend));
    if (matches.length !== 1) continue;
    const backend = matches[0]!;
    result[field] = create(SetupBackendMemorySettingSchema, { backendId: backend.id,
      kind: backendMemoryRole(backend) === "native_auto_memory" ? BackendMemoryKind.NATIVE_AUTO_MEMORY : BackendMemoryKind.COMPACTION_DIGEST,
      enabled: settings.backendEnabled[backend.id] });
  }
  return result;
}

/** Called under the receiving connection's operation transaction. */
export function applySetupMemorySettings(store: OperationalStore, memory: MakerMemoryController, group: SetupMemorySettings) {
  let next = memory.settings();
  const local = setupMemoryOverrides(next, store.listBackends().map(({ descriptor }) => descriptor));
  let appliedFields = 0, retainedFields = 0;
  const nativeBackendIds: string[] = [];
  const makerChanged = group.makerEnabled !== undefined && local.makerEnabled === undefined;
  if (group.makerEnabled !== undefined) {
    if (local.makerEnabled !== undefined) retainedFields++;
    else {
      next = memory.patchedSettings({ makerEnabled: group.makerEnabled }, next);
      appliedFields++;
    }
  }
  for (const [field] of families) {
    const incoming = group[field];
    if (!incoming) continue;
    const target = local[field];
    if (incoming.enabled === undefined) throw new ConnectError("Choose an explicit memory preference.", Code.InvalidArgument);
    if (!target || incoming.backendId !== target.backendId || incoming.kind !== target.kind) {
      throw new ConnectError("The destination memory Backend changed. Preview its settings again.", Code.FailedPrecondition);
    }
    if (target.enabled !== undefined) { retainedFields++; continue; }
    if (target.kind === BackendMemoryKind.NATIVE_AUTO_MEMORY && next.makerEnabled) {
      throw new ConnectError("Disable Maker Memory before changing Backend-native auto-memory.", Code.FailedPrecondition);
    }
    next = memory.patchedSettings({ backendId: target.backendId, backendEnabled: incoming.enabled }, next);
    if (target.kind === BackendMemoryKind.NATIVE_AUTO_MEMORY) nativeBackendIds.push(target.backendId);
    appliedFields++;
  }
  if (appliedFields + retainedFields === 0) throw new ConnectError("Choose an explicit memory preference.", Code.InvalidArgument);
  if (appliedFields) store.setSetting("service", "orchestrator", MAKER_MEMORY_SETTING_KEY, next);
  return { appliedFields, retainedFields, nativeMemoryChanges: makerChanged ? "all" as const : nativeBackendIds };
}
