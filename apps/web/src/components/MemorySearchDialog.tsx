import { useLayoutEffect, useState } from "react";
import { BookOpen } from "lucide-react";
import { memorySearchLabels, watchMemorySearchSelection, type MemorySearchSelection, type MemorySearchTask, type SavedMemoryApi } from "@joko/contracts";
import { Button, Modal, SwitchControl } from "./ui.js";
import "./PersonalizationMemorySettings.css";

export function MemorySearchDialog({ api, sessionId, runtimeGeneration, zh, onClose }: MemorySearchTask & {
  api: SavedMemoryApi; zh: boolean; onClose(): void;
}) {
  const [selection, setSelection] = useState<MemorySearchSelection>();
  useLayoutEffect(() => watchMemorySearchSelection(api, { sessionId, runtimeGeneration }, setSelection), [api, sessionId, runtimeGeneration]);
  const labels = memorySearchLabels(zh);
  return <Modal open showClose closeLabel={zh ? "关闭" : "Close"} title={labels.title} onClose={onClose}>
    <section className="memory-settings" aria-busy={selection?.pending}>
      {selection?.failed ? <div role="alert">{labels.failed} <Button onClick={() => selection.request()}>{labels.reload}</Button></div>
        : !selection?.state ? <span role="status">{labels.pending}</span>
        : !selection.state.providers.length ? <p>{labels.empty}</p> : <>
          <p>{labels.description}</p>
          <div className="memory-settings__card">
            {selection.state.providers.map(source => <label className="memory-settings__row" key={source.installationId}>
              <span className="memory-settings__icon"><BookOpen aria-hidden /></span>
              <span className="memory-settings__copy"><strong dir="auto">{source.name}</strong><small>{source.extensionId}</small></span>
              <SwitchControl checked={source.enabled} disabled={selection.pending} aria-label={source.name}
                onChange={() => selection.request(source)} />
            </label>)}
          </div>
        </>}
    </section>
  </Modal>;
}
