import { create } from "@bufbuild/protobuf";
import { CodexCompactionPreferenceSchema, LanguageToolSettingsPatchSchema, MessageSearchSettingsPatchSchema } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import { LANGUAGE_TOOL_SETTING_KEY } from "./lsp-tool-bridge.js";
import type { MessageSearchEmbeddingCoordinator } from "./message-search-embedding.js";
import type { PromptPredictionService } from "./personalization-inference.js";
import type { SessionHost } from "./session-host.js";
import { reconcileSilentEncryptedRetry, SILENT_ENCRYPTED_RETRY_DEFAULT_ENABLED, SILENT_ENCRYPTED_RETRY_SETTING_KEY,
  supportsSilentEncryptedRetry } from "./silent-encrypted-retry.js";

const keys = {
  "codex-compaction": "settings.codex.server_compaction",
  lsp: LANGUAGE_TOOL_SETTING_KEY,
  chatEmbedding: "settings.message_search",
  promptRecommendations: "settings.prompt_recommendation",
  silentEncryptedRetry: SILENT_ENCRYPTED_RETRY_SETTING_KEY
};
export const NODE_TOGGLE_DEFAULTS = {
  "codex-compaction": { enabled: true },
  lsp: { enabled: false },
  chatEmbedding: { enabled: true },
  promptRecommendations: { enabled: true },
  silentEncryptedRetry: { enabled: SILENT_ENCRYPTED_RETRY_DEFAULT_ENABLED }
};
type Toggle = keyof typeof keys;
export const isNodeToggle = (id: string): id is Toggle => Object.hasOwn(keys, id);
const resetKey = (id: Toggle) => "preference-reset." + keys[id];

export function readNodeToggle(store: OperationalStore, id: Toggle) {
  const current = store.findSetting<{ enabled?: boolean; semanticIndexEnabled?: boolean }>("service", "orchestrator", keys[id]);
  const revision = current?.revision ?? store.findSetting("service", "orchestrator", resetKey(id))?.revision ?? 0n;
  const enabled = id === "chatEmbedding" ? current?.value?.semanticIndexEnabled : current?.value?.enabled;
  const overrides = typeof enabled === "boolean" ? { enabled } : {};
  return { value: { ...NODE_TOGGLE_DEFAULTS[id], ...overrides }, overrides, revision: String(revision) };
}

/** A reset removes the override but must invalidate a review of a previous empty setting. */
export function commitNodeToggle(store: OperationalStore, id: Toggle, enabled: boolean | undefined) {
  const key = keys[id];
  if (id === "promptRecommendations") {
    // Prediction fences in-flight work and its cache on this setting's revision,
    // including the explicit empty record written by an ordinary reset.
    store.setSetting("service", "orchestrator", key, enabled === undefined ? {} : { enabled });
    return;
  }
  if (enabled === undefined) {
    if (store.deleteSetting("service", "orchestrator", key)) store.setSetting("service", "orchestrator", resetKey(id), true);
    return;
  }
  const value = id === "chatEmbedding" ? create(MessageSearchSettingsPatchSchema, { semanticIndexEnabled: enabled, resetSemanticIndexEnabled: false })
    : id === "lsp" ? create(LanguageToolSettingsPatchSchema, { enabled }) : { enabled };
  store.setSetting("service", "orchestrator", key, value);
}

export interface NodeToggleServices {
  store: OperationalStore;
  codex?: () => { isCurrent: () => boolean } | undefined;
  host?: () => SessionHost | undefined;
  messageSearch?: () => MessageSearchEmbeddingCoordinator | undefined;
  promptPrediction?: () => Pick<PromptPredictionService, "state"> | undefined;
}
export interface CodexCompactionOwner {
  backendId: string;
  backendInstanceGeneration: number;
  isCurrent: () => boolean;
}

export function codexCompactionPreference(store: OperationalStore, owner?: CodexCompactionOwner) {
  if (!owner?.isCurrent()) return;
  const { overrides, revision, value } = readNodeToggle(store, "codex-compaction");
  return create(CodexCompactionPreferenceSchema, { enabled: value.enabled, customized: overrides.enabled !== undefined, revision: BigInt(revision),
    backendId: owner.backendId, backendInstanceGeneration: BigInt(owner.backendInstanceGeneration) });
}

function retryBackends(store: OperationalStore) {
  return store.listBackends().filter(({ descriptor }) => supportsSilentEncryptedRetry(descriptor))
    .map(({ descriptor }) => [descriptor.id, descriptor.instanceGeneration] as const)
    .sort(([a], [b]) => a.localeCompare(b));
}

export function captureNodeToggle(services: NodeToggleServices, id: Toggle): {
  isCurrent: () => boolean;
  apply?: (assertCurrent: () => void) => Promise<boolean>;
} | undefined {
  const { store } = services;
  if (id === "codex-compaction") return services.codex?.();
  if (id === "lsp") return { isCurrent: () => true };
  if (id === "promptRecommendations") {
    const prediction = services.promptPrediction?.();
    return prediction && { isCurrent: () => prediction === services.promptPrediction?.() };
  }
  if (id === "chatEmbedding") {
    const search = services.messageSearch?.(), generation = search?.settingsRouteGeneration();
    if (!search || !generation) return;
    return {
      isCurrent: () => search === services.messageSearch?.() && search.settingsRouteGeneration() === generation,
      apply: async assertCurrent => {
        assertCurrent();
        search.setEnabled(readNodeToggle(store, id).value.enabled);
        return true;
      }
    };
  }
  const sessionHost = services.host?.(), backends = retryBackends(store);
  if (!sessionHost || !backends.length) return;
  return {
    isCurrent: () => sessionHost === services.host?.() && JSON.stringify(backends) === JSON.stringify(retryBackends(store)),
    apply: assertCurrent => reconcileSilentEncryptedRetry({ store, sessionHost }, assertCurrent)
  };
}
