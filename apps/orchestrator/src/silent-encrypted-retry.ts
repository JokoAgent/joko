import type { BackendDescriptor } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import type { SessionHost } from "./session-host.js";

export const SILENT_ENCRYPTED_RETRY_SETTING_KEY = "settings.personalization.silent_encrypted_retry";
export const SILENT_ENCRYPTED_RETRY_DEFAULT_ENABLED = true;

export function silentEncryptedRetryOverride(store: OperationalStore): boolean | undefined {
  const enabled = store.findSetting<{ enabled?: boolean }>("service", "orchestrator", SILENT_ENCRYPTED_RETRY_SETTING_KEY)?.value?.enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
}

export function configuredSilentEncryptedRetry(store: OperationalStore): boolean {
  return silentEncryptedRetryOverride(store) ?? SILENT_ENCRYPTED_RETRY_DEFAULT_ENABLED;
}

export function supportsSilentEncryptedRetry(backend: BackendDescriptor): boolean {
  return backend.capabilities.get("context.silent_encrypted_retry")?.supported === true;
}

export async function reconcileSilentEncryptedRetry({ store, sessionHost }: { store: OperationalStore; sessionHost: SessionHost },
  assertCurrent?: () => void): Promise<boolean> {
  const backends = store.listBackends().filter(({ descriptor }) => supportsSilentEncryptedRetry(descriptor));
  const failures: string[] = [];
  for (const { descriptor: { id } } of backends) {
    assertCurrent?.();
    try {
      await sessionHost.invokeBackendAdapter(id, async adapter => {
        assertCurrent?.();
        if (!adapter.configureSilentEncryptedRetry) { failures.push(`future:${id}`); return; }
        await adapter.configureSilentEncryptedRetry(configuredSilentEncryptedRetry(store));
      });
    } catch { failures.push(`future:${id}`); }
  }
  for (const { descriptor: { id } } of backends) {
    assertCurrent?.();
    try {
      await sessionHost.applyToActiveSessions({ backendId: id }, async (sessionId, adapter, context) => {
        assertCurrent?.();
        if (!adapter.setSilentEncryptedRetry) { failures.push(`unsupported:${sessionId}`); return; }
        try { await adapter.setSilentEncryptedRetry(configuredSilentEncryptedRetry(store), context); }
        catch { failures.push(`runtime:${sessionId}`); }
      });
    } catch { failures.push(`backend:${id}`); }
  }
  assertCurrent?.();
  if (failures.length) store.appendDiagnostic({
    severity: "warning", component: "personalization", code: "SILENT_ENCRYPTED_RETRY_RECONCILIATION_FAILED",
    message: "The owner preference was committed, but one or more live Backend projections could not be refreshed.",
    details: { failures }
  });
  return failures.length === 0;
}
