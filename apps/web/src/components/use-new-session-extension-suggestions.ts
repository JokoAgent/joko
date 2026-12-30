import { useEffect, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import type { ExtensionCatalogEntryView } from "../model.js";
import type { HomeTaskHints } from "../extension-home-suggestions.js";

const EMPTY_ENTRIES: readonly ExtensionCatalogEntryView[] = [];
const EMPTY_HINTS: HomeTaskHints = {};

interface ExtensionSuggestions {
  readonly extensions: readonly ExtensionCatalogEntryView[];
  readonly hints: HomeTaskHints;
  readonly refreshUsage?: () => void;
}

/** A failed catalog read does not remove the built-in task suggestions. */
export function useNewSessionExtensionSuggestions(controller: AppController, contextKey: string | undefined, runtimeSessionId?: string, catalogRevision?: bigint, targetId?: string): ExtensionSuggestions {
  const currentKey = useRef(contextKey); currentKey.current = contextKey;
  const controllerRef = useRef(controller); controllerRef.current = controller;
  const [result, setResult] = useState<ExtensionSuggestions & { readonly key: string }>();
  useEffect(() => {
    setResult(undefined);
    const sourceController = controllerRef.current;
    if (contextKey === undefined || typeof sourceController.listExtensions !== "function") return;
    const request = new AbortController();
    const desktop = !!window.jokoDesktop;
    let revision = 0;
    const read = async (browserEntries?: readonly ExtensionCatalogEntryView[]) => {
      if (request.signal.aborted || currentKey.current !== contextKey) return;
      const current = ++revision;
      const [extensions, local] = await Promise.all([
        browserEntries ?? sourceController.listExtensions({ sessionId: runtimeSessionId, targetId, signal: request.signal }).then(catalog => catalog.extensions),
        desktop ? undefined : sourceController.readExtensionSuggestionHistory().catch(() => undefined)
      ]);
      if (request.signal.aborted || currentKey.current !== contextKey || current !== revision) return;
      const recentIds = desktop ? extensions.filter(entry => entry.recentIndex !== undefined)
        .sort((a, b) => a.recentIndex! - b.recentIndex!).map(entry => entry.id) : local?.recentIds ?? [];
      const priority = extensions.filter(entry => entry.installed && entry.pendingRecommendation && entry.addedAt !== undefined
        && local?.usedInstallations[entry.id] !== entry.addedAt).sort((a, b) => b.addedAt! - a.addedAt!)[0];
      // Desktop stores usage in the catalog. Browser usage belongs only to the original local profile.
      const refreshUsage = () => { void read(desktop ? undefined : extensions).catch(() => undefined); };
      setResult({ key: contextKey, extensions, hints: { recentIds, ...(priority && { newlyInstalledId: priority.id }) }, refreshUsage });
    };
    void read().catch(() => { /* Keep the built-in catalog available while offline. */ });
    return () => request.abort();
  }, [contextKey, runtimeSessionId, catalogRevision, targetId]);
  if (result === undefined || result.key !== contextKey) return { extensions: EMPTY_ENTRIES, hints: EMPTY_HINTS };
  return result;
}
