import { useEffect, useRef, useState } from "react";
import { EXTENSION_COMPOSER_FILE_LIMIT, extensionComposerAccepts } from "@joko/contracts";
import { useExtensionComposerScope } from "./ExtensionHostUi.js";

interface Query { readonly trigger: "/" | "@"; readonly query: string; readonly from: number; readonly to: number }
export interface PluginSuggestion { readonly id: string; readonly label: string; readonly value: string; readonly meta: string }
interface DraftChanges { readonly files: File[]; readonly text: string }
const none: readonly PluginSuggestion[] = [];

export function useExtensionComposer(sessionId: string, enabled: boolean, activation?: Query) {
  const scope = useExtensionComposerScope();
  const providers = enabled && scope?.session.id === sessionId ? scope.entries.flatMap(extension =>
    extension.hostUi.contributions.flatMap(item => item.taskScoped && item.invokesTool && (item.accept || item.trigger)
      ? [{ item, name: extension.name, call: scope.call, owner: { extensionId: extension.id, revision: extension.revision, sessionId,
        generation: scope.session.generation, id: item.contributionId } }] : [])) : [];
  const key = providers.length ? JSON.stringify([scope?.owner,
    providers.map(({ owner, item }) => [owner.extensionId, String(owner.revision), item])]) : "";
  // A reconnect or installation change must not replay text typed for an
  // earlier owner. Only a new edit or a new activation can start another query.
  const source = useRef<{ key: string; activation: string } | undefined>(undefined);
  const marker = activation && activation.query.length <= 32768
    ? JSON.stringify([sessionId, activation.trigger, activation.query, activation.from, activation.to]) : "";
  if (!marker) source.current = undefined;
  else if (source.current?.activation !== marker) source.current = { key, activation: marker };
  const queryKey = key && source.current?.key === key ? JSON.stringify([key, marker]) : "";
  const current = useRef({ key, queryKey, providers });
  current.current = { key, queryKey, providers };
  const [results, setResults] = useState<{ queryKey: string; items: readonly PluginSuggestion[] }>();
  const [busy, setBusy] = useState<string>();
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setResults(undefined);
    if (!queryKey || !activation) return;
    const eligible = current.current.providers.filter(({ item }) => item.trigger === activation.trigger);
    if (!eligible.length) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const { signal } = controller;
      if (current.current.queryKey !== queryKey || signal.aborted) return;
      void Promise.all(eligible.map(async ({ owner, call, name }) => {
        try {
          const output = await call({ ...owner, kind: "completion", trigger: activation.trigger, query: activation.query }, signal);
          return output.items.map(item => ({
            id: "plugin:" + JSON.stringify([owner.extensionId, owner.id, item.id]),
            label: item.label, value: item.insertText, meta: item.description ? name + " · " + item.description : name
          }));
        } catch { return []; }
      })).then(groups => {
        if (current.current.queryKey === queryKey && !signal.aborted) setResults({ queryKey, items: groups.flat() });
      });
    }, 200);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [queryKey]);
  useEffect(() => {
    const cancel = () => {
      flight.current?.abort(); flight.current = undefined;
    };
    setBusy(undefined);
    window.addEventListener("pagehide", cancel);
    return () => { cancel(); window.removeEventListener("pagehide", cancel); };
  }, [key]);
  const matches = (file: File) => providers.filter(({ item }) => item.accept && extensionComposerAccepts(item.accept, file.name, file.type));
  const handleFiles = (files: readonly File[], currentDraft: () => boolean, accept: (draft: DraftChanges) => void, fail: () => void) => {
    if (!files.some(file => matches(file).length)) return false;
    if (flight.current) return true;
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && flight.current === controller && current.current.key === key && currentDraft();
    flight.current = controller;
    setBusy(key);
    void (async () => {
      const next: File[] = [], text: string[] = [];
      for (const file of files) {
        let handled = false;
        for (const { owner, call } of matches(file)) {
          if (!active()) return;
          if (!file.size || file.size > EXTENSION_COMPOSER_FILE_LIMIT) throw new Error("Unsupported input size.");
          const output = await call({ ...owner, kind: "attachment", file }, controller.signal);
          if (!active()) return;
          if (output.handled) {
            next.push(...output.files);
            if (output.text) text.push(output.text);
            handled = true;
            break;
          }
        }
        if (!handled) next.push(file);
      }
      if (active()) accept({ files: next, text: text.join("\n") });
    })().catch(() => { if (active()) fail(); }).finally(() => {
      if (flight.current === controller) { flight.current = undefined; setBusy(undefined); }
    });
    return true;
  };
  return {
    items: queryKey && results?.queryKey === queryKey ? results.items : none,
    matchesFile: (file: File) => matches(file).length > 0,
    handlingFiles: !!key && busy === key, handleFiles,
    cancel: () => { flight.current?.abort(); flight.current = undefined; setBusy(undefined); }
  };
}
