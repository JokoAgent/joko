import { PiBackendAdapter } from "@joko/adapter-pi";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import type { SessionHost } from "./session-host.js";

export interface PiSettingsProjection {
  readonly host: Pick<SessionHost, "applyToActiveSessions">;
  readonly refreshPiGeneration?: () => Promise<void>;
  readonly defaultThreshold: number;
}

export function readPiCompaction(store: OperationalStore, backendId: string, defaultThreshold: number) {
  const setting = store.findSetting<contract.PiSettingsPatch>("service", "orchestrator", "settings.pi." + backendId);
  const pct = setting?.value.autoCompactionThresholdPercent;
  return { value: { piAutoCompactPct: pct ?? defaultThreshold }, overrides: pct === undefined ? {} : { piAutoCompactPct: pct },
    revision: String(setting?.revision ?? store.findSetting("service", "orchestrator", "pi-reset." + backendId)?.revision ?? 0n) };
}

/** The UI and the owner-approved helper share one override record. Merge
 * inside the caller's operation transaction to preserve unrelated fields. */
export function commitPiSettings(store: OperationalStore, patch: contract.PiSettingsPatch): void {
  const settingKey = `settings.pi.${patch.backendId}`;
  const previous = store.findSetting<contract.PiSettingsPatch>("service", "orchestrator", settingKey)?.value;
  const merged = create(contract.PiSettingsPatchSchema, {
    backendId: patch.backendId,
    autoCompaction: patch.autoCompaction ?? previous?.autoCompaction,
    autoCompactionThresholdPercent: patch.resetAutoCompactionThresholdPercent
      ? undefined
      : patch.autoCompactionThresholdPercent ?? previous?.autoCompactionThresholdPercent,
    autoRetry: patch.autoRetry ?? previous?.autoRetry,
    steeringMode: patch.steeringMode ?? previous?.steeringMode,
    followUpMode: patch.followUpMode ?? previous?.followUpMode,
    resetAutoCompactionThresholdPercent: false
  });
  const hasOverrides = merged.autoCompaction !== undefined
    || merged.autoCompactionThresholdPercent !== undefined
    || merged.autoRetry !== undefined
    || merged.steeringMode !== undefined
    || merged.followUpMode !== undefined;
  if (hasOverrides) store.setSetting("service", "orchestrator", settingKey, merged);
  else if (store.deleteSetting("service", "orchestrator", settingKey)) {
    // Deleting the final override must not make an older empty snapshot
    // valid again during owner approval.
    store.setSetting("service", "orchestrator", "pi-reset." + patch.backendId, true);
  }
}

function nativePiQueueMode(value: contract.PiQueueMode): "all" | "one-at-a-time" {
  if (value === contract.PiQueueMode.ONE_AT_A_TIME) return "one-at-a-time";
  if (value === contract.PiQueueMode.ALL) return "all";
  throw new ConnectError("Pi queue mode is required", Code.InvalidArgument);
}

/** Run only after a new durable commit. Never activate idle runtimes. */
export async function reconcilePiSettings(store: OperationalStore, { host, refreshPiGeneration, defaultThreshold }: PiSettingsProjection,
  patch: contract.PiSettingsPatch, assertCurrent?: () => void): Promise<boolean> {
  assertCurrent?.();
  const failures: string[] = [];
  try {
    await refreshPiGeneration?.();
  } catch {
    failures.push("generation");
  }
  const apply = async (label: string, work: () => Promise<void>): Promise<void> => {
    assertCurrent?.();
    try {
      await work();
    } catch {
      failures.push(label);
    }
  };
  assertCurrent?.();
  await host.applyToActiveSessions({ backendId: patch.backendId }, async (sessionId, adapter, adapterContext) => {
    assertCurrent?.();
    if (patch.autoCompaction !== undefined) {
      await apply(`auto_compaction:${sessionId}`, () => adapter.setAutoCompaction(patch.autoCompaction as boolean, adapterContext));
    }
    const effectiveThreshold = patch.resetAutoCompactionThresholdPercent
      ? defaultThreshold
      : patch.autoCompactionThresholdPercent;
    if (effectiveThreshold !== undefined) {
      await apply(`auto_compaction_threshold:${sessionId}`, async () => {
        if (!(adapter instanceof PiBackendAdapter)) throw new Error("The active settings target is not a Pi runtime.");
        await adapter.setAutoCompactionThreshold(effectiveThreshold, adapterContext);
      });
    }
    if (patch.autoRetry !== undefined) {
      await apply(`auto_retry:${sessionId}`, () => adapter.setAutoRetry(patch.autoRetry as boolean, adapterContext));
    }
    if (patch.steeringMode !== undefined) {
      const mode = nativePiQueueMode(patch.steeringMode);
      await apply(`steering:${sessionId}`, async () => {
        if (!(adapter instanceof PiBackendAdapter)) throw new Error("The active settings target is not a Pi runtime.");
        await adapter.setSteeringMode(mode, adapterContext);
      });
    }
    if (patch.followUpMode !== undefined) {
      const mode = nativePiQueueMode(patch.followUpMode);
      await apply(`follow_up:${sessionId}`, async () => {
        if (!(adapter instanceof PiBackendAdapter)) throw new Error("The active settings target is not a Pi runtime.");
        await adapter.setFollowUpMode(mode, adapterContext);
      });
    }
  });
  if (failures.length > 0) {
    store.appendDiagnostic({
      severity: "warning",
      component: "pi",
      code: "PI_SETTINGS_RECONCILIATION_FAILED",
      message: "Durable Pi settings were committed, but one or more live runtime projections could not be refreshed.",
      details: { backendId: patch.backendId, failures }
    });
  }
  return failures.length === 0;
}
