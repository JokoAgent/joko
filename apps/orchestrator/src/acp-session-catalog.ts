import type { NativeSessionBinding, ProviderModel } from "@joko/core";
import type { OperationalStore, StoredSession } from "@joko/store";
import { nativeBindingFingerprint } from "./native-state-observation.js";

export const ACP_SESSION_CATALOG_KEY = "plugin-acp.session-catalog.v1";

interface AcpSessionCatalog {
  readonly binding: string;
  readonly models: readonly ProviderModel[];
  readonly manualCompaction: boolean;
}

export function acpSessionCatalog(binding: NativeSessionBinding, models: readonly ProviderModel[], manualCompaction: boolean): AcpSessionCatalog {
  return { binding: nativeBindingFingerprint(binding.opaqueRef), models, manualCompaction };
}

export function savedAcpSessionCatalog(store: OperationalStore, session: StoredSession): AcpSessionCatalog | undefined {
  const descriptor = session.descriptor;
  const catalog = store.findSetting<AcpSessionCatalog>("session", descriptor.id, ACP_SESSION_CATALOG_KEY)?.value;
  return catalog?.binding === nativeBindingFingerprint(descriptor.binding.opaqueRef) ? catalog : undefined;
}
