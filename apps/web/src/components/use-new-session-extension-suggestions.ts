import { useEffect, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import type { ExtensionCatalogEntryView } from "../model.js";
import type { HomeTaskHints } from "../extension-home-suggestions.js";

const EMPTY_ENTRIES: readonly ExtensionCatalogEntryView[] = [];
const EMPTY_HINTS: HomeTaskHints = {};

/** A failed catalog read does not remove the built-in task suggestions. */
export function useNewSessionExtensionSuggestions(controller: AppController, contextKey: string | undefined, runtimeSessionId?: string, catalogRevision?: bigint, targetId?: string): {
  readonly extensions: readonly ExtensionCatalogEntryView[];
  readonly hints: HomeTaskHints;
} {
  const currentKey = useRef(contextKey); currentKey.current = contextKey;
  const controllerRef = useRef(controller); controllerRef.current = controller;
  const [result, setResult] = useState<{ readonly key: string; readonly entries: readonly ExtensionCatalogEntryView[]; readonly hints: HomeTaskHints }>();
  useEffect(() => {
    setResult(undefined);
    const sourceController = controllerRef.current;
    if (contextKey === undefined || typeof sourceController.listExtensions !== "function") return;
    const request = new AbortController();
    const desktop = !!window.jokoDesktop;
    void Promise.all([
      sourceController.listExtensions({ ...(runtimeSessionId === undefined ? {} : { sessionId: runtimeSessionId }), ...(targetId === undefined ? {} : { targetId }), signal: request.signal }),
      desktop ? undefined : sourceController.readExtensionSuggestionHistory().catch(() => undefined)
    ]).then(([catalog, local]) => {
      const recentIds = desktop ? catalog.extensions.filter(entry => entry.recentIndex !== undefined)
        .sort((a, b) => a.recentIndex! - b.recentIndex!).map(entry => entry.id) : local?.recentIds ?? [];
      const priority = catalog.extensions.filter(entry => entry.installed && entry.pendingRecommendation && entry.addedAt !== undefined
        && local?.usedInstallations[entry.id] !== entry.addedAt).sort((a, b) => b.addedAt! - a.addedAt!)[0];
      if (!request.signal.aborted && currentKey.current === contextKey) {
        setResult({ key: contextKey, entries: catalog.extensions, hints: { recentIds, ...(priority && { newlyInstalledId: priority.id }) } });
      }
    }).catch(() => { /* Keep the built-in catalog available while offline. */ });
    return () => request.abort();
  }, [contextKey, runtimeSessionId, catalogRevision, targetId]);
  if (result === undefined || result.key !== contextKey) return { extensions: EMPTY_ENTRIES, hints: EMPTY_HINTS };
  return { extensions: result.entries, hints: result.hints };
}
